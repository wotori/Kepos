//! Local owner control plane. Graphs are inert data until explicitly selected
//! on a durable /send. Consent and the transition it unlocks share one commit.
use super::{
    Error, Failure, Host, Reader, agent_memory as memory, generation::assistant, now, uuid,
};
use crate::graph::{self, Cursor, Graph};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

mod companion;
pub(in crate::store) use companion::autonomy::LifeWorker;
mod tested;
mod trace;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

pub(in crate::store) struct LiveReply {
    id: String,
    text: String,
    stopped: Arc<AtomicBool>,
}

pub(super) use trace::{Trace, complete};
pub(super) const PERSONAL: &str = "personal";

pub(super) fn initialize(host: &Host) -> Result<(), Error> {
    let guard = host.writer.begin()?;
    let db = guard.journal();
    memory::initialize(db)?;
    trace::initialize(db)?;
    tested::initialize(db)?;
    companion::autonomy::initialize(db)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS studio_harnesses(
        id INTEGER PRIMARY KEY AUTOINCREMENT, policy TEXT NOT NULL UNIQUE
    )",
    )?;
    db.execute(
        "INSERT OR IGNORE INTO studio_versions VALUES(1,?,?)",
        params![serde_json::to_string(&graph::personal())?, now()?],
    )?;
    db.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS studio_retire_pending
        AFTER UPDATE OF status ON agent_memory WHEN new.status='retired' BEGIN
          UPDATE studio_runs SET status='cancelled',cursor=NULL
          WHERE status='waiting' AND proposal=new.id;
        END;",
    )?;
    guard.finish()
}
pub(super) fn recover(host: &Host) -> Result<(), Error> {
    let guard = host.writer.begin()?;
    companion::autonomy::recover(guard.journal())?;
    guard.journal().execute("UPDATE studio_runs SET status=CASE WHEN kind='assistant' AND cursor IS NOT NULL THEN 'paused' ELSE 'failed' END WHERE status='running'",[])?;
    guard.finish()
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Companion {
        command: companion::Command,
    },
    SaveHarness {
        harness: Value,
    },
    RemoveHarness {
        id: i64,
    },
    Overview,
    Pending,
    Validate {
        graph: Graph,
    },
    Publish {
        graph: Graph,
        base_revision: u32,
    },
    Trace {
        run_id: String,
        after: Option<u32>,
    },
    Cancel {
        run_id: String,
    },
    Resume {
        run_id: String,
    },
    Trial {
        graph: Graph,
        question: String,
        model: String,
        parent_run_id: Option<String>,
        from_seq: Option<u32>,
    },
    Approve {
        id: i64,
        revision: i64,
    },
    Reject {
        id: i64,
        revision: i64,
    },
    Forget {
        id: i64,
        revision: i64,
    },
    Edit {
        id: i64,
        revision: i64,
        key: String,
        value: String,
        project: Option<String>,
    },
}

pub(super) fn version(db: &Connection, revision: u32) -> Result<Graph, Error> {
    let data: String = db.query_row(
        "SELECT graph FROM studio_versions WHERE revision=?",
        [revision],
        |r| r.get(0),
    )?;
    let graph: Graph = serde_json::from_str(&data)?;
    if graph.revision != revision || graph.on != graph::OWNER {
        return Err(Error::Incompatible);
    }
    Ok(graph)
}
fn latest(db: &Connection) -> Result<u32, Error> {
    Ok(
        db.query_row("SELECT max(revision) FROM studio_versions", [], |r| {
            r.get(0)
        })?,
    )
}
pub(super) fn active(db: &Connection) -> Result<Graph, Error> {
    version(db, latest(db)?)
}

fn overview(db: &Connection) -> Result<Value, Error> {
    let mut policies = db.prepare("SELECT id,policy FROM studio_harnesses ORDER BY id DESC")?;
    let library = policies
        .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
        .map(|pair| {
            let (id, policy) = pair?;
            let harness: kepos_companion::Harness = serde_json::from_str(&policy)?;
            let tested = tested::list(db, &harness).unwrap_or_default();
            Ok(json!({"id":id, "harness":harness, "tested":tested}))
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let mut stmt = db.prepare("SELECT graph FROM studio_versions ORDER BY revision DESC")?;
    let versions = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .map(|s| Ok(serde_json::from_str::<Graph>(&s?)?))
        .collect::<Result<Vec<_>, Error>>()?;
    Ok(
        json!({"catalog":graph::catalog(),"personal":graph::personal(),"npc":graph::npc(),"versions":versions,
        "harnesses":library,"runs":trace::list(db)?,"memory":memory::list(db,PERSONAL)?}),
    )
}
fn pending(db: &Connection) -> Result<Value, Error> {
    let count: i64 = db.query_row(
        "SELECT count(*) FROM agent_memory WHERE assistant=? AND status='pending'",
        [PERSONAL],
        |r| r.get(0),
    )?;
    let mut stmt=db.prepare("SELECT chat,turn,id FROM studio_runs WHERE chat IS NOT NULL AND kind IN ('assistant','file') ORDER BY stamp DESC LIMIT 200")?;
    let turns=stmt.query_map([],|r|Ok(json!({"chat":r.get::<_,String>(0)?,"turn":r.get::<_,String>(1)?,"id":r.get::<_,String>(2)?})))?.collect::<Result<Vec<_>,_>>()?;
    Ok(json!({"pending":count,"turns":turns}))
}

fn decide(db: &Connection, id: i64, revision: i64, approve: bool) -> Result<(), Error> {
    let waiting = db
        .query_row(
            "SELECT id,revision,cursor FROM studio_runs WHERE status='waiting' AND proposal=?",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, u32>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;

    // An owner can also edit a previously approved item outside a live run.
    if let Some((run, rev, data)) = waiting {
        let graph = version(db, rev)?;
        let mut cursor: Cursor = serde_json::from_str(&data)?;
        cursor.verify(&graph).map_err(|_| Error::Stale)?;
        for (kind, outcome) in [
            (
                "owner.approval",
                if approve { "approved" } else { "declined" },
            ),
            ("memory.write", "saved"),
        ] {
            let node = cursor.current(&graph).map_err(|_| Error::Stale)?;
            if node.kind != kind {
                return Err(Error::Stale);
            }
            let visit = cursor.visit;
            trace::append(
                db,
                &run,
                json!({"nodeId":node.id,"visit":visit,"type":"started"}),
            )?;
            cursor.advance(&graph, outcome).map_err(|_| Error::Stale)?;
            trace::append(
                db,
                &run,
                json!({"nodeId":node.id,"visit":visit,"type":"finished","outcome":outcome,"next":cursor.node_id,"memoryIds":[id]}),
            )?;
            if !approve {
                break;
            }
        }
        finish_end(db, &run, &graph, &cursor)?;
    }
    if approve {
        memory::approve(db, PERSONAL, id, revision)?;
    } else {
        memory::reject(db, PERSONAL, id, revision)?;
    }
    Ok(())
}
pub(super) fn finish_end(
    db: &Connection,
    id: &str,
    graph: &Graph,
    cursor: &Cursor,
) -> Result<(), Error> {
    if cursor.current(graph).map_err(|_| Error::Stale)?.kind != "end" {
        return Err(Error::Stale);
    }
    trace::append(
        db,
        id,
        json!({"nodeId":cursor.node_id,"visit":cursor.visit,"type":"finished","outcome":"end"}),
    )?;
    complete(db, id)
}

impl Host {
    pub(super) fn studio_allowed(&self) -> bool {
        !self.terminal && self.projects.is_some() && self.relay.is_none()
    }

    pub(super) fn studio_request(
        &self,
        data: Value,
        connected: &dyn Fn() -> bool,
    ) -> Result<Value, Failure> {
        let Ok(req) = serde_json::from_value::<Request>(data) else {
            return Ok(json!({"issue":"graph"}));
        };
        if let Request::Validate { graph }
        | Request::Publish { graph, .. }
        | Request::Trial { graph, .. } = &req
        {
            if let Err(e) = graph.validate() {
                return Ok(json!({"issue":"graph","error":e}));
            }
            if graph.on != graph::OWNER && !matches!(req, Request::Validate { .. }) {
                return Ok(json!({"issue":"graph"}));
            }
        }
        match self.studio_action(req, connected) {
            Ok(v) => Ok(v),
            Err(Failure::Disconnected) => Err(Failure::Disconnected),
            Err(e) => Ok(json!({"issue":match e{
                Failure::Busy=>"busy",
                Failure::Store(Error::Limit)|Failure::EmptyBudget=>"limit",
                Failure::Store(Error::Stale)=>"revision",
                Failure::Store(Error::Missing)=>"source",
                Failure::Store(_)=>"memory",
                _=>"model"
            }})),
        }
    }

    fn studio_action(&self, req: Request, connected: &dyn Fn() -> bool) -> Result<Value, Failure> {
        if let Request::Companion { command } = req {
            let mut response = companion::run(self, command, connected)?;
            tested::attach(self, &mut response);
            return Ok(response);
        }
        if matches!(req, Request::Trace { .. } | Request::Pending) {
            let db = self.reader.connect(false)?;
            let tx = db.unchecked_transaction().map_err(Error::from)?;
            self.reader.verify(&tx)?;
            match req {
                Request::Trace { run_id, after } => {
                    let mut detail = trace::detail(&tx, &run_id, after.unwrap_or_default().into())?;
                    if detail["run"]["status"] == "running"
                        && detail["run"]["reply"].is_null()
                        && let Ok(lock) = self.reader.live_reply.lock()
                        && let Some(live) = lock.as_ref().filter(|v| v.id == run_id)
                    {
                        detail["run"]["reply"] = json!(live.text);
                    }
                    Ok(detail)
                }
                Request::Pending => Ok(pending(&tx)?),
                _ => unreachable!(),
            }
        } else {
            let mut trial = None;
            match req {
                Request::Overview
                | Request::Validate { .. }
                | Request::Pending
                | Request::Trace { .. } => {}
                Request::Trial {
                    graph,
                    question,
                    model,
                    parent_run_id,
                    from_seq,
                } => {
                    trial = Some(assistant::trial(
                        self,
                        graph,
                        question,
                        model,
                        parent_run_id,
                        from_seq,
                        connected,
                    )?);
                }
                Request::Resume { run_id } => assistant::resume(self, &run_id)?,
                mutation => self.studio_write(mutation)?,
            }
            let db = self.reader.connect(false)?;
            let tx = db.unchecked_transaction().map_err(Error::from)?;
            self.reader.verify(&tx)?;
            let mut result = overview(&tx)?;
            if let Some(value) = trial {
                result["trial"] = value;
            }
            Ok(result)
        }
    }

    fn studio_write(&self, req: Request) -> Result<(), Error> {
        let guard = self.writer.begin()?;
        let db = guard.journal();
        match req {
            Request::Publish {
                mut graph,
                base_revision,
            } => {
                if latest(db)? != base_revision {
                    return Err(Error::Stale);
                }
                graph.revision = base_revision.checked_add(1).ok_or(Error::Limit)?;
                db.execute(
                    "INSERT INTO studio_versions VALUES(?,?,?)",
                    params![graph.revision, serde_json::to_string(&graph)?, now()?],
                )?;
            }
            Request::SaveHarness { harness } => {
                let policy =
                    kepos_companion::Harness::parse(harness).map_err(|_| Error::Invalid)?;
                let encoded = serde_json::to_string(&policy)?;
                if db.query_row(
                    "SELECT count(*) FROM studio_harnesses WHERE policy<>?",
                    [&encoded],
                    |r| r.get::<_, i64>(0),
                )? >= 64
                {
                    return Err(Error::Limit);
                }
                db.execute(
                    "INSERT OR IGNORE INTO studio_harnesses(policy) VALUES (?)",
                    [encoded],
                )?;
            }
            Request::RemoveHarness { id } => {
                if db.execute("DELETE FROM studio_harnesses WHERE id=?", [id])? != 1 {
                    return Err(Error::Stale);
                }
            }
            Request::Approve { id, revision } => decide(db, id, revision, true)?,
            Request::Reject { id, revision } => decide(db, id, revision, false)?,
            Request::Forget { id, revision } => memory::forget(db, PERSONAL, id, revision)?,
            Request::Edit {
                id,
                revision,
                key,
                value,
                project,
            } => {
                memory::edit(db, PERSONAL, id, revision, &key, &value, project.as_deref())?;
            }
            Request::Cancel { run_id } => {
                if db.execute("UPDATE studio_runs SET status='cancelled',cursor=NULL WHERE id=? AND status IN ('paused','running') AND kind IN ('assistant','trial')",[&run_id])?!=1{return Err(Error::Stale);}
                guard.finish()?;
                if let Ok(lock) = self.reader.live_reply.lock()
                    && let Some(live) = lock.as_ref().filter(|v| v.id == run_id)
                {
                    live.stopped.store(true, Ordering::Release);
                }
                return Ok(());
            }
            _ => return Err(Error::Invalid),
        }
        guard.finish()
    }
}
