//! Durable chat and agent queue for the shared native owner. Only a fresh admission
//! or confirmed resume can schedule work. A worker never holds a database
//! transaction while waiting for the model. The same transaction commits
//! answer, receipt, completed state and all dependent branch cursors.
pub(super) mod monitor;
mod record;
mod revise;
mod worker;

use super::{
    Error, Failure, Host,
    generation::{self, Send},
    now, uuid,
};
use crate::{
    jobs::{self, State},
    queue::{self, Action, Command},
    store::{
        journal::{self, Job},
        prompt,
    },
};
pub(super) use record::uuid_key;
use record::{Record, read};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, mpsc};
pub(super) use worker::Ticket;
const LIFETIME: i64 = 7 * 86400000;

#[derive(Clone)]
pub(super) struct Queue {
    epoch: String,
    wake: mpsc::SyncSender<()>,
    live: Arc<Mutex<worker::Live>>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Inspect {},
    Checked {
        request_id: String,
        confirm: bool,
    },
    Submit {
        request: Value,
        group: Option<String>,
        path: Vec<String>,
    },
    List {},
    Events {
        request_id: String,
        after: u64,
    },
    Resume {
        request_id: String,
        confirm: bool,
    },
    Remove {
        request_id: String,
    },
    Cancel {
        request_id: String,
    },
    Revise {
        request_id: String,
        seq: u64,
        change: revise::Change,
    },
}

fn terminal_request(mut data: Value) -> Result<Request, Error> {
    let obj = data.as_object_mut().ok_or(Error::Invalid)?;
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "requestId"
                | "id"
                | "branch"
                | "question"
                | "model"
                | "replyLength"
                | "thinking"
                | "path"
        )
    }) {
        return Err(Error::Invalid);
    }
    let path = serde_json::from_value(obj.remove("path").ok_or(Error::Invalid)?)
        .map_err(|_| Error::Invalid)?;
    data["selection"] = json!({"mode":"chat"});
    data["protocol"] = json!(1);
    Ok(Request::Submit {
        request: data,
        group: None,
        path,
    })
}

fn submitted(row: &Record, terminal: bool) -> Value {
    if terminal {
        json!({"requestId":row.request_id,"state":row.state})
    } else {
        json!({"job":row.summary(false)})
    }
}

fn enqueue(
    host: &Host,
    db: &Connection,
    rows: &[Record],
    mut job: Record,
    terminal: bool,
) -> Result<Value, Failure> {
    job.input()?;
    if db
        .prepare_cached("SELECT 1 FROM owner_runs WHERE request=?")?
        .exists([&job.request_id])?
    {
        return Err(Error::Stale.into());
    }
    if let Some(old) = rows.iter().find(|r| r.request_id == job.request_id) {
        if old.request != job.request || old.group != job.group {
            return Err(Error::Stale.into());
        }
        return Ok(submitted(old, terminal));
    }
    let (size, order): (usize, u64) = db.query_row(
        "SELECT count(*),coalesce(max(json_extract(data,'$.order')),0) FROM owner_jobs",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if size >= jobs::CAPACITY {
        return Err(Failure::Full);
    }
    if order >= (1u64 << 53) - 1 {
        return Err(Error::Limit.into());
    }
    job.order = order + 1;
    if let Some(group) = job.group.as_ref() {
        let mut foreign = db.prepare_cached(
            "SELECT 1 FROM owner_jobs WHERE json_extract(data,'$.group')=?
             AND json_extract(data,'$.request.selection.mode') IS NOT 'chat'
             AND length(json_extract(data,'$.nativeRun')) IS NOT 36",
        )?;
        if foreign.exists([group])? {
            return Err(Error::Stale.into());
        }
        // A series submitted from a blank composer only inherits receipts
        // from that series, never intervening turns from a different client.
        for prior in rows.iter().filter(|r| r.group.as_ref() == Some(group)) {
            if prior.branch != job.branch
                || prior.request["project"] != job.request["project"]
                || prior.request["id"] != ""
            {
                return Err(Error::Invalid.into());
            }
            if !prior.id.is_empty() {
                if !job.id.is_empty() && job.id != prior.id {
                    return Err(Error::Stale.into());
                }
                job.id = prior.id.clone();
            }
            if prior.turn.is_some()
                && matches!(
                    prior.state,
                    State::Completed | State::Failed | State::NeedsInput
                )
            {
                if prior.path != job.path {
                    return Err(Error::Stale.into());
                }
                job.path.push(prior.turn.clone().ok_or(Error::Stale)?);
            }
        }
    }
    let (operation, name) = job.operation();
    let related: Vec<_> = rows.iter().filter(|row| row.same(&job)).collect();
    let mut names = std::collections::HashMap::new();
    let previous = related
        .iter()
        .map(|r| {
            let (operation, mut prior) = r.operation();
            if prior.is_empty()
                && let Some(dep) = r.depends_on.as_ref().and_then(|k| names.get(k))
            {
                prior = String::clone(dep)
            }
            let matches = name.is_empty() || name == prior;
            names.insert(r.request_id.clone(), prior);
            queue::Prior {
                state: r.state,
                operation,
                matches,
            }
        })
        .collect();
    let decision = queue::decide(Command::Submit {
        rows: previous,
        operation,
        attached: job.request["selection"].get("target").is_some(),
        explicit: None,
    })
    .ok_or(Error::Invalid)?;
    job.depends_on = decision.previous.map(|i| related[i].request_id.clone());
    if job.depends_on.is_none()
        && !name.is_empty()
        && job.request["selection"].get("target").is_none()
        && matches!(operation, queue::Operation::Edit | queue::Operation::Run)
    {
        let scope = super::workspace::Scope::new(&job.id, &job.branch)?;
        let file = host.read_file(&scope, &name).map_err(|_| Error::Stale)?;
        job.pinned = Some(json!({"name":name,"version":file.version}));
    }
    match decision.action {
        Action::Enqueue => job.status(db, State::Queued, None, true)?,
        Action::Hold => job.status(db, State::Paused, Some(AFTER), true)?,
        _ => return Err(Error::Invalid.into()),
    }
    Ok(submitted(&job, terminal))
}

const AFTER: &str = "Предыдущее задание остановлено. Проверьте результат перед продолжением.";

fn settle(
    db: &Connection,
    rows: &mut [Record],
    i: usize,
    state: State,
    message: &str,
) -> Result<(), Error> {
    let (row, following) = rows[i..].split_first_mut().ok_or(Error::Invalid)?;
    row.status(db, state, Some(message), false)?;
    for next in following
        .iter_mut()
        .filter(|r| r.same(row) && r.state == State::Queued)
    {
        next.status(db, State::Paused, Some(AFTER), false)?;
    }
    Ok(())
}

impl Queue {
    pub(super) fn handle(
        &self,
        host: &Host,
        route: &str,
        data: Value,
        terminal: bool,
    ) -> Result<Value, Failure> {
        let action = match (route, terminal) {
            ("/queue-chat", true) => terminal_request(data)?,
            ("/jobs", false) => serde_json::from_value(data).map_err(|_| Error::Invalid)?,
            _ => return Err(Error::Invalid.into()),
        };
        match &action {
            Request::Inspect {} => return host.inspect_files(),
            Request::Checked {
                request_id,
                confirm: true,
            } if uuid_key(request_id) => return host.checked_files(request_id),
            Request::Checked { .. } => return Err(Error::Invalid.into()),
            _ => (),
        }
        let wake = matches!(action, Request::Submit { .. } | Request::Resume { .. });
        let pending = host.writer.begin()?;
        let db = pending.journal();
        let mut rows = read(db)?;
        let result = match action {
            Request::List {} => {
                json!({"jobs":rows.iter().map(|r|r.summary(false)).collect::<Vec<_>>(), "canRevise":true})
            }
            Request::Revise {
                request_id,
                seq,
                change,
            } => revise::apply(db, &mut rows, &request_id, seq, change)?,
            Request::Submit {
                request,
                group,
                path,
            } => enqueue(
                host,
                db,
                &rows,
                Record::new(request, group, path, &self.epoch)?,
                terminal,
            )?,
            Request::Events { request_id, after } => {
                let row = rows
                    .iter_mut()
                    .find(|r| r.request_id == request_id)
                    .ok_or(Error::Missing)?;
                self.live
                    .lock()
                    .map_err(|_| Error::Unavailable)?
                    .events(db, row, after)?
            }
            action => self.control(db, &mut rows, action)?,
        };
        pending.finish()?;
        if wake
            && matches!(
                self.wake.try_send(()),
                Err(mpsc::TrySendError::Disconnected(_))
            )
        {
            return Err(Error::Unavailable.into());
        }
        Ok(result)
    }

    fn control(
        &self,
        db: &Connection,
        rows: &mut [Record],
        action: Request,
    ) -> Result<Value, Error> {
        let id = match &action {
            Request::Resume { request_id, .. }
            | Request::Cancel { request_id }
            | Request::Remove { request_id } => request_id,
            _ => return Err(Error::Invalid),
        };
        let i = rows
            .iter()
            .position(|r| &r.request_id == id)
            .ok_or(Error::Missing)?;
        let row = &rows[i];
        let entries = || {
            rows.iter()
                .filter(|r| r.same(row))
                .map(|r| queue::Entry {
                    state: r.state,
                    dependent: r.depends_on.as_ref() == Some(id),
                })
                .collect()
        };
        let index = rows[..i].iter().filter(|r| r.same(row)).count();
        let command = match action {
            Request::Cancel { .. } => Command::Cancel { state: row.state },
            Request::Remove { .. } => Command::Remove {
                rows: entries(),
                index,
            },
            Request::Resume { confirm, .. } => Command::Resume {
                rows: entries(),
                index,
                confirmed: confirm,
                available: row.native_run == self.epoch
                    || !row.agent()
                    || row.depends_on.is_some()
                    || (row.request["selection"].get("target").is_none()
                        && !matches!(
                            row.operation().0,
                            queue::Operation::Edit | queue::Operation::Run
                        )),
            },
            _ => return Err(Error::Invalid),
        };
        match queue::decide(command).ok_or(Error::Invalid)?.action {
            Action::Abort | Action::Cancel => {
                settle(db, rows, i, State::Cancelled, "Задание отменено.")?;
                let mut live = self.live.lock().map_err(|_| Error::Unavailable)?;
                if live.id == *id {
                    live.cancelled = true;
                }
            }
            Action::Remove => {
                journal::apply(
                    db,
                    Job::Remove {
                        request: id.clone(),
                    },
                )?;
                return Ok(json!({}));
            }
            Action::Resume => {
                let row = &mut rows[i];
                row.input().map_err(|_| Error::Invalid)?;
                row.path = prompt::current_path(db, &row.id, &row.branch)?;
                row.native_run = self.epoch.clone();
                row.status(db, State::Queued, None, false)?;
            }
            Action::Keep => {}
            Action::Reject => return Err(Error::Invalid),
            _ => return Err(Error::Stale),
        }
        Ok(submitted(&rows[i], false))
    }
}
