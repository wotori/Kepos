//! Optional line-oriented bridge for a trusted game server. One child per
//! encounter. No shell, networking, credentials, or model-specific logic.
#![forbid(unsafe_code)]
use kepos_npc::{Action, Error, Scene, Session, Ticket};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Open {
        scene: Scene,
    },
    Restore {
        snapshot: String,
    },
    Prepare {
        actor: usize,
        #[serde(default)]
        stimulus: String,
    },
    Commit {
        ticket: u64,
        raw: String,
    },
    Observe {
        actor: usize,
        target: usize,
        action: Action,
        reply: String,
    },
    Save,
}

#[derive(Default)]
struct Room {
    session: Option<Session>,
    generation: u64,
    pending: Option<Ticket>,
}

impl Room {
    fn handle(&mut self, req: Request) -> Result<Value, Error> {
        if self.session.is_none() {
            let session = match req {
                Request::Open { scene } => Session::new(scene)?,
                Request::Restore { snapshot } => Session::restore(&snapshot)?,
                _ => return Err(Error::Scene),
            };
            let revision = session.revision();
            self.session = Some(session);
            return Ok(json!({"revision":revision}));
        }
        let session = self.session.as_mut().unwrap();
        let event = match req {
            Request::Open { .. } | Request::Restore { .. } => return Err(Error::Scene),
            Request::Save => return Ok(json!({"snapshot":session.save()})),
            Request::Prepare { actor, stimulus } => {
                let ticket = session.prepare(actor, &stimulus)?;
                self.generation = self.generation.checked_add(1).ok_or(Error::Stale)?;
                self.pending = Some(ticket);
                return Ok(
                    json!({"ticket":self.generation,"prompt":self.pending.as_ref().map(|t|&t.prompt)}),
                );
            }
            Request::Commit { ticket, raw } => {
                if ticket != self.generation {
                    return Err(Error::Stale);
                }
                session.commit(self.pending.as_ref().ok_or(Error::Stale)?, &raw)?
            }
            Request::Observe {
                actor,
                target,
                action,
                reply,
            } => session.observe(actor, target, action, &reply)?,
        };
        self.pending = None;
        Ok(json!({"revision":session.revision(),"event":event}))
    }
}

fn main() -> io::Result<()> {
    let mut room = Room::default();
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    loop {
        let mut line = Vec::new();
        let n = input.by_ref().take(1 << 20).read_until(b'\n', &mut line)?;
        if n == 0 || n >= 1 << 20 {
            return Ok(());
        }
        let result = match serde_json::from_slice(&line) {
            Ok(req) => room
                .handle(req)
                .unwrap_or_else(|err| json!({"error":format!("{err:?}")})),
            Err(_) => json!({"error":"Request"}),
        };
        writeln!(out, "{result}")?;
        out.flush()?;
    }
}
