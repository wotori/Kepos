//! An explicit lease to run a scene on the local owner. No web tab is required
//! after admission. Each decision goes through the *same* field adapter as a
//! manual step. Never replay a reserved decision, even if the host restarted
//! between changing a companion and recording the corresponding frame.
//!
//! Credentials are deliberately absent from the serializable types. Pausing,
//! stopping, losing the owner or reaching a budget drops the volatile lease.
//! Already dispatched provider calls may be charged even on cancellation.
use super::{EDIT, Failure, Host, Roster, external::Access, field, uuid};
use crate::store::{Error as DbError, native::now};
use kepos_companion::{Error as PetError, world::World};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

mod journal;
#[cfg(test)]
mod tests;
mod worker;
pub(in super::super) use journal::{initialize, recover};
pub(in crate::store) use worker::LifeWorker;

type Models = BTreeMap<String, String>;
type Credentials = BTreeMap<String, Access>;
type Result<T> = std::result::Result<T, Problem>;

#[derive(Debug)]
struct Problem(&'static str);
impl From<DbError> for Problem {
    fn from(_: DbError) -> Self {
        Self("storage")
    }
}
impl From<rusqlite::Error> for Problem {
    fn from(_: rusqlite::Error) -> Self {
        Self("storage")
    }
}
impl From<serde_json::Error> for Problem {
    fn from(_: serde_json::Error) -> Self {
        Self("storage")
    }
}
impl From<PetError> for Problem {
    fn from(e: PetError) -> Self {
        Self(match e {
            PetError::Invalid => "invalid",
            PetError::Stale => "revision",
            PetError::Limit => "limit",
            PetError::Storage => "storage",
            PetError::Decision => "model",
        })
    }
}

// Request does not implement Serialize or Debug. Never persist the input frame.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(in super::super) enum Request {
    List {},
    Status {
        id: Option<String>,
        #[serde(default)]
        after: u32,
    },
    Start {
        world: World,
        #[serde(default)]
        models: Models,
        interval: u32,
        turns: u32,
        calls: u32,
        minutes: u32,
        confirm: bool,
        opening: Option<String>,
        #[serde(default)]
        paid: bool,
        #[serde(default)]
        external: Credentials,
    },
    Say {
        id: String,
        text: String,
    },
    Pause {
        id: String,
    },
    Resume {
        id: String,
        #[serde(default)]
        paid: bool,
        #[serde(default)]
        external: Credentials,
    },
    Stop {
        id: String,
    },
    Remove {
        id: String,
    },
    Fork {
        id: String,
        seq: u32,
        models: Option<Models>,
        calls: Option<u32>,
        interval: Option<u32>,
        turns: Option<u32>,
        minutes: Option<u32>,
    },
}

#[derive(Clone, Copy, Serialize, Deserialize, Eq, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
enum Status {
    Running,
    Paused,
    Done,
    Failed,
    Stopped,
}
use Status::*;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Summary {
    id: String,
    title: String,
    names: BTreeMap<String, String>,
    models: Models,
    status: Status,
    reason: Option<String>,
    started_at: i64,
    expires_at: i64,
    next_at: Option<i64>,
    earliest_at: i64,
    rotation: u32,
    completed: u32,
    used_calls: u32,
    turns: u32,
    calls: u32,
    interval: u32,
    minutes: u32,
    acting: Option<String>,
    seq: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent: Option<Parent>,
}

#[derive(Serialize, Deserialize)]
struct Parent {
    id: String,
    seq: u32,
}

impl Summary {
    fn active(&self) -> bool {
        matches!(self.status, Running | Paused) || self.acting.is_some()
    }
    fn transition(&mut self, status: Status, reason: Option<&str>) {
        self.status = status;
        self.reason = reason.map(str::to_owned);
        if status != Running {
            self.next_at = None
        }
    }
    fn authorize(&self, paid: bool, access: &Credentials) -> Result<()> {
        let mut cloud = 0;
        for (actor, model) in &self.models {
            if actor == "human"
                || !self.names.contains_key(actor)
                || model.len() > 512
                || model.contains("://")
                || model.contains("sk-or-")
                || model.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(Problem("invalid"));
            }
            if model.starts_with("openrouter:") {
                if !paid || !access.get(actor).is_some_and(|a| a.valid_for(model)) {
                    return Err(Problem("credential"));
                }
                cloud += 1;
            } else if model != "llama"
                && !["ollama:", "llama:"]
                    .iter()
                    .any(|p| model.strip_prefix(p).is_some_and(|s| !s.is_empty()))
            {
                return Err(Problem("invalid"));
            }
        }
        if cloud != access.len() || paid != (cloud > 0) {
            return Err(Problem("credential"));
        }
        if !(2..=3600).contains(&self.interval)
            || !(1..=1000).contains(&self.turns)
            || self.calls > 1000
            || !(1..=1440).contains(&self.minutes)
            || (!self.models.is_empty() && self.calls == 0)
        {
            return Err(Problem("limit"));
        }
        Ok(())
    }
}

// World permits an empty playground containing only the human. A rotating
// session additionally needs at least one other participant.
fn validate(world: &World) -> Result<()> {
    world.validate()?;
    if world.actors.len() < 2 {
        return Err(Problem("invalid"));
    }
    Ok(())
}

fn human(text: String) -> Result<String> {
    let line = text.trim();
    if line.is_empty()
        || line.chars().count() > 560
        || text.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err(Problem("invalid"));
    }
    Ok(line.to_owned())
}

pub(super) fn run(host: &Host, request: Request) -> std::result::Result<Value, Failure> {
    if !host.studio_allowed() {
        return Err(Failure::Forbidden);
    }
    host.reader.check()?;
    Ok(dispatch(host, request).unwrap_or_else(|e| json!({"issue":e.0})))
}

fn dispatch(host: &Host, request: Request) -> Result<Value> {
    use Request::*;
    match request {
        List {} => return journal::report(host, None, None),
        Status { id, after } => return journal::report(host, id.as_deref(), Some(after)),
        _ => {}
    }
    // Serialize short controller transitions only. No worker holds this mutex
    // or an open SQLite transaction through field::run.
    let mut slot = host
        .reader
        .life_worker
        .lock()
        .map_err(|_| Problem("busy"))?;
    let tx = host.writer.begin()?;
    let db = tx.journal();
    let at = now()?;
    let mut spawn = None;
    let mut cancel = false;
    let _edit;
    let mut files = journal::NewFiles::default();
    let id = match request {
        Start {
            world,
            models,
            interval,
            turns,
            calls,
            minutes,
            confirm,
            opening,
            paid,
            external,
        } => {
            if !confirm {
                return Err(Problem("invalid"));
            }
            journal::room(db)?;
            validate(&world)?;
            let text = opening.map(human).transpose()?.unwrap_or_default();
            _edit = EDIT.lock().map_err(|_| Problem("busy"))?;
            let roster = Roster::read(&host.reader.directory)?;
            let mut s = Summary {
                id: uuid()?,
                title: world.title.clone(),
                names: journal::names(&roster, &world)?,
                status: Running,
                reason: None,
                started_at: at,
                expires_at: at + 60_000 * i64::from(minutes),
                next_at: Some(at),
                earliest_at: at,
                rotation: 0,
                completed: 0,
                used_calls: 0,
                turns,
                calls,
                interval,
                minutes,
                models,
                acting: None,
                seq: 0,
                parent: None,
            };
            s.authorize(paid, &external)?;
            journal::append(db, &mut s, &world, "human", text, json!({}), &roster)?;
            spawn = Some(external);
            Some(s.id)
        }
        Fork {
            id,
            seq,
            models,
            calls,
            interval,
            turns,
            minutes,
        } => {
            journal::room(db)?;
            _edit = EDIT.lock().map_err(|_| Problem("busy"))?;
            let roster = Roster::read(&host.reader.directory)?;
            let mut s = journal::load(db, &id)?;
            if let Some(models) = models {
                s.models = models;
            }
            s.calls = calls.unwrap_or(s.calls);
            s.interval = interval.unwrap_or(s.interval);
            s.turns = turns.unwrap_or(s.turns);
            s.minutes = minutes.unwrap_or(s.minutes);
            Some(journal::fork(db, &roster, s, seq, &mut files)?)
        }
        Remove { id } => {
            if journal::load(db, &id)?.active() {
                return Err(Problem("busy"));
            }
            journal::remove(db, &id)?;
            None
        }
        Say { id, text } => {
            let text = human(text)?;
            _edit = EDIT.lock().map_err(|_| Problem("busy"))?;
            let roster = Roster::read(&host.reader.directory)?;
            let mut s = journal::load(db, &id)?;
            if !matches!(s.status, Running | Paused) || at >= s.expires_at {
                return Err(Problem("revision"));
            }
            if s.seq >= s.completed + 201 {
                return Err(Problem("limit"));
            }
            let world = journal::world(db, &id, s.seq)?;
            journal::append(db, &mut s, &world, "human", text, json!({}), &roster)?;
            Some(id)
        }
        Pause { ref id } | Stop { ref id } | Resume { ref id, .. } => {
            let mut s = journal::load(db, id)?;
            match request {
                Pause { .. } if s.status == Running => {
                    s.transition(Paused, None);
                    cancel = true;
                }
                Stop { .. } if matches!(s.status, Running | Paused) => {
                    s.transition(Stopped, None);
                    cancel = true;
                }
                Resume { paid, external, .. } if s.status == Paused && s.acting.is_none() => {
                    if at >= s.expires_at {
                        s.transition(Done, Some("deadline"));
                    } else {
                        s.authorize(paid, &external)?;
                        s.transition(Running, None);
                        s.next_at = Some(at.max(s.earliest_at));
                        spawn = Some(external);
                    }
                }
                _ => return Err(Problem("revision")),
            }
            journal::save(db, &s)?;
            Some(s.id)
        }
        _ => unreachable!(),
    };
    tx.finish()?;
    files.commit();
    if cancel {
        slot.take();
    }
    if let Some(keys) = spawn {
        let run = id.as_deref().ok_or(Problem("storage"))?;
        match worker::start(host, run, keys) {
            Ok(worker) => *slot = Some(worker),
            Err(e) => {
                journal::fail(host, run, e.0)?;
                return Err(e);
            }
        }
    }
    drop(slot);
    journal::report(host, id.as_deref(), Some(0))
}
