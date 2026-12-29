//! Two owner approvals. A proposal conveys no filesystem privileges. Only
//! the approved list is read, and a distinct single-use review token binds
//! the exact checked sources to the original branch tip and request ID.
mod checks;
mod review;

use super::super::{Prepared, Reason, Send, telemetry};
use super::{
    Artifact, Error, Failure, Host, Input, Runner, Scope, Snapshot, Task,
    draft::{Driver, Usage},
    project, workspace,
};
use crate::store::{
    native::{requests::Identity, uuid},
    prompt,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use unicode_normalization::UnicodeNormalization;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Plan {
        request: Value,
        names: Option<Vec<String>>,
    },
    Prepare {
        token: String,
        names: Vec<String>,
        confirm: bool,
    },
    Progress {
        token: String,
    },
    Publish {
        token: String,
        confirm: bool,
    },
    Discard {
        token: String,
    },
}

pub(in crate::store::native::generation) struct Member {
    pub(super) prior: Snapshot,
    pub(super) after: String,
}
pub(super) fn preflight(host: &Host, scope: &Scope, rows: &[Member]) -> Result<(), Error> {
    for row in rows {
        let prior = &row.prior;
        let current = host.snapshot_file(
            scope,
            workspace::Selection {
                name: prior.name.clone(),
                version: prior.version.clone(),
            },
        )?;
        if current.identity != prior.identity {
            return Err(Error::Stale);
        }
    }
    Ok(())
}

fn validate(names: &[String]) -> Result<(), Error> {
    let mut keys = HashSet::new();
    if !(2..=6).contains(&names.len())
        || names.iter().any(|name| {
            name.len() > 240
                || !crate::instruction::supported_leaf(name)
                || !keys.insert(name.nfc().collect::<String>().to_lowercase())
        })
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

enum Phase {
    Plan(Value, Usage, Duration, super::super::Pin, Option<Value>),
    Preparing(Value),
    Ready(Value, Vec<Member>, Usage, Value),
}
struct Entry {
    expires: Instant,
    chat: String,
    phase: Phase,
}

#[derive(Default, Clone)]
pub(in crate::store::native) struct Sets(Arc<Mutex<HashMap<String, Entry>>>);
impl Sets {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, HashMap<String, Entry>>, Error> {
        let mut map = self.0.lock().map_err(|_| Error::Unavailable)?;
        map.retain(|_, entry| entry.expires > Instant::now());
        Ok(map)
    }
    pub(in crate::store::native) fn forget(&self, id: &str) {
        if let Ok(mut map) = self.lock() {
            map.retain(|_, e| e.chat != id)
        }
    }
    fn keep(&self, chat: String, phase: Phase, ttl: u64) -> Result<String, Failure> {
        let mut map = self.lock()?;
        if map.len() >= 8 {
            return Err(Failure::Full);
        }
        let token = uuid()?;
        map.insert(
            token.clone(),
            Entry {
                chat,
                phase,
                expires: Instant::now() + Duration::from_secs(ttl),
            },
        );
        Ok(token)
    }
    fn report(&self, token: &str, event: Value) -> bool {
        let Ok(mut map) = self.lock() else {
            return false;
        };
        let Some(Entry {
            phase: Phase::Preparing(status),
            ..
        }) = map.get_mut(token)
        else {
            return false;
        };
        for key in ["stage", "usage"] {
            if let Some(value) = event.get(key) {
                status[key] = value.clone()
            }
        }
        true
    }
}

fn context(host: &Host, data: Value) -> Result<(Send, project::Selection, Input), Failure> {
    let identity = Identity::new("/file-set", &data)?;
    let (request, selection, _) = project::decode(data)?;
    let plan = request.plan()?;
    Scope::new(&request.id, &request.branch)?;
    if selection.target.is_some() || request.allow_multiple {
        return Err(Error::Invalid.into());
    }
    if identity.replay(host, &mut |_| true)?.is_some() {
        return Err(Error::Stale.into());
    }
    if request.id.is_empty() {
        if !request.path.is_empty() {
            return Err(Error::Stale.into());
        }
    } else {
        let db = host.reader.connect(false)?;
        host.reader.verify(&db)?;
        if !prompt::matches_path(&db, &request.id, &request.branch, &request.path)? {
            return Err(Error::Stale.into());
        }
    }
    let input = Input {
        pin: Default::default(),
        multiple: false,
        model: request.model.clone(),
        plan,
        context: Prepared {
            messages: vec![],
            memory: None,
        },
        checkpoint: None,
        budget: request.budget,
        history: None,
        schema: None,
        auto_continue: false,
        start: 0,
    };
    Ok((request, selection, input))
}

impl Host {
    pub(in crate::store::native) fn file_set(
        &self,
        data: Value,
        connected: impl Fn() -> bool,
        run: Runner,
    ) -> Result<Value, Failure> {
        let action: Action = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        match action {
            Action::Discard { token } => {
                self.sets.lock()?.remove(&token);
                Ok(json!({}))
            }
            Action::Progress { token } => {
                Ok(match self.sets.lock()?.get(&token).map(|e| &e.phase) {
                    Some(Phase::Preparing(status)) => status.clone(),
                    _ => json!({}),
                })
            }
            Action::Plan {
                request: data,
                names,
            } => {
                let _slot = self.acquire_slot()?;
                let (request, selection, input) = context(self, data.clone())?;
                let meter = names.is_none().then(telemetry::Meter::start);
                let task = Task {
                    host: self,
                    question: &request.question,
                    branch: &request.branch,
                    selection,
                    run,
                };
                let mut driver = Driver {
                    task: &task,
                    input: &input,
                    usage: Usage::new(),
                };
                let names = if let Some(names) = names {
                    names
                } else {
                    let schema = json!({"type":"object","properties":{"names":{"type":"array","minItems":2,"maxItems":6,"items":{"type":"string"}}},"required":["names"],"additionalProperties":false});
                    let out=driver.call("Предложи минимальный набор из 2–6 файлов для задачи. Только имена с расширениями в одной папке, без путей и подпапок. Верни JSON с полем names.",
                        json!(request.question),schema,&mut |_|connected())?.ok_or(Error::Limit)?;
                    if out.reason == Some(Reason::Length) {
                        return Err(Error::Limit.into());
                    }
                    #[derive(Deserialize)]
                    #[serde(deny_unknown_fields)]
                    struct Names {
                        names: Vec<String>,
                    }
                    serde_json::from_str::<Names>(&out.text)
                        .map_err(|_| Error::Invalid)?
                        .names
                };
                validate(&names)?;
                if !connected() {
                    return Err(Failure::Disconnected);
                }
                let usage = driver.usage.snapshot();
                let elapsed = driver.usage.started.elapsed();
                let token = self.sets.keep(
                    request.id,
                    Phase::Plan(
                        data,
                        driver.usage,
                        elapsed,
                        input.pin,
                        meter.map(telemetry::Meter::finish),
                    ),
                    300,
                )?;
                Ok(json!({"names":names,"token":token,"usage":usage}))
            }
            Action::Prepare {
                token,
                names,
                confirm: true,
            } => {
                validate(&names)?;
                let _slot = self.acquire_slot()?;
                let (data, mut usage, pin, previous, elapsed) = {
                    let mut map = self.sets.lock()?;
                    let entry = map.get_mut(&token).ok_or(Error::Stale)?;
                    if !matches!(entry.phase, Phase::Plan(..)) {
                        return Err(Error::Stale.into());
                    }
                    entry.expires = Instant::now() + Duration::from_secs(310);
                    let Phase::Plan(data, usage, elapsed, pin, previous) =
                        std::mem::replace(&mut entry.phase, Phase::Preparing(json!({})))
                    else {
                        unreachable!()
                    };
                    (data, usage, pin, previous, elapsed)
                };
                let meter = telemetry::Meter::start();
                usage.started = Instant::now() - elapsed;
                let result = (|| {
                    let (req, selection, mut input) = context(self, data.clone())?;
                    input.pin = pin;
                    let task = Task {
                        host: self,
                        question: &req.question,
                        branch: &req.branch,
                        selection,
                        run,
                    };
                    let scope = Scope::new(&req.id, &req.branch)?;
                    let mut driver = Driver {
                        task: &task,
                        input: &input,
                        usage,
                    };
                    let result = review::prepare(&mut driver, &scope, names, &mut |event| {
                        connected() && self.sets.report(&token, event)
                    })?;
                    Ok::<_, Failure>((req.id, driver.usage, result))
                })();
                let active = self.sets.lock()?.remove(&token).is_some();
                let (chat, usage, review) = result?;
                if !active || !connected() {
                    return Err(Failure::Disconnected);
                }
                let stats = usage.snapshot();
                let (rows, checks) = match review {
                    review::Review::Ready(rows, checks) => (rows, checks),
                    review::Review::Rejected(error) => {
                        return Ok(json!({"error":error,"usage":stats}));
                    }
                };
                let preview = json!({"files":rows.iter().map(|r|json!({"name":r.prior.name,"before":r.prior.source,"after":r.after})).collect::<Vec<_>>(),"checks":checks});
                let current = meter.finish();
                let measured = if let Some(mut stats) = previous {
                    telemetry::accumulate(&mut stats, &current);
                    stats
                } else {
                    current
                };
                let token = self
                    .sets
                    .keep(chat, Phase::Ready(data, rows, usage, measured), 600)?;
                Ok(json!({"token":token,"preview":preview,"usage":stats}))
            }
            Action::Publish {
                token,
                confirm: true,
            } => {
                let _slot = self.acquire_slot()?;
                let Phase::Ready(data, rows, usage, measured) =
                    self.sets.lock()?.remove(&token).ok_or(Error::Stale)?.phase
                else {
                    return Err(Error::Stale.into());
                };
                let mut payload = data.clone();
                payload["changes"] = json!(
                    rows.iter()
                        .map(|r| workspace::publication::change(&r.prior, &r.after))
                        .collect::<Vec<_>>()
                );
                let (mut req, _, input) = context(self, data)?;
                preflight(self, &Scope::new(&req.id, &req.branch)?, &rows)?;
                req.identity = Some(Identity::new("/file-set", &payload)?);
                req.prepared_meter = Some(measured);
                let branch = req.branch.clone();
                let names = rows
                    .iter()
                    .map(|r| format!("`{}`", r.prior.name))
                    .collect::<Vec<_>>()
                    .join(", ");
                let mut saved = self.generate(req, input.plan, None, &mut |_|true, |_, out, _| {
                    if !connected() {
                        return Err(Failure::Disconnected);
                    }
                    let scope = Scope::new(&out.chat_id,&branch)?;
                    out.text = format!("Сохранил в папке ветки {names}. Статические проверки пройдены. Код не запускался.");
                    out.artifact = Some(Artifact::Batch(scope,rows));
                    out.execution = Some(json!({
                        "mode":"agent","operation":"files","outcome":"completed","check":"skipped"
                    }));
                    out.tokens = usage.tokens;
                    out.complete = true;
                    Ok(())
                })?;
                saved["branch"] = json!(branch);
                Ok(saved)
            }
            _ => Err(Error::Invalid.into()),
        }
    }
}
