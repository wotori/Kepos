//! An append-only projection of real node visits. No prompts, provider
//! previews, credentials, outputs or grants go into the event log.
use super::*;
use std::time::Instant;

pub(in crate::store::native) struct Trace {
    pub id: String,
    profile: Reader,
    current: Option<(String, u16, Instant)>,
    armed: bool,
}

pub(super) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS studio_versions(
      revision INTEGER PRIMARY KEY, graph TEXT NOT NULL, stamp INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS studio_runs(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, revision INTEGER NOT NULL,
      status TEXT NOT NULL, stamp INTEGER NOT NULL, model TEXT NOT NULL,
      chat TEXT, branch TEXT, turn TEXT, dialogue TEXT, parent TEXT, from_seq INTEGER,
      fingerprint BLOB, cursor TEXT, proposal INTEGER, trial TEXT, attempts INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS studio_recent ON studio_runs(stamp DESC);
    CREATE INDEX IF NOT EXISTS studio_source ON studio_runs(chat,turn);
    CREATE TABLE IF NOT EXISTS studio_events(
      run TEXT NOT NULL REFERENCES studio_runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run,seq)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS studio_drop_chat AFTER DELETE ON chats BEGIN
      DELETE FROM studio_runs WHERE chat=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS studio_drop_turn AFTER DELETE ON turns BEGIN
      DELETE FROM studio_runs WHERE chat=old.chat AND turn=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS studio_edit_turn AFTER UPDATE ON turns
    WHEN old.question IS NOT new.question OR old.id IS NOT new.id OR old.branch IS NOT new.branch BEGIN
      DELETE FROM studio_runs WHERE chat=old.chat AND turn=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS studio_drop_scene AFTER DELETE ON art_dialogues BEGIN
      DELETE FROM studio_runs WHERE dialogue=old.id;
    END;")?;
    Ok(())
}

pub(super) fn append(db: &Connection, id: &str, mut event: Value) -> Result<(), Error> {
    let seq: i64 = db.query_row(
        "SELECT COALESCE(MAX(seq),0)+1 FROM studio_events WHERE run=?1",
        [id],
        |r| r.get(0),
    )?;
    event["seq"] = json!(seq);
    if db.execute("INSERT INTO studio_events SELECT id,?2,?3 FROM studio_runs WHERE id=?1 AND status IN ('running','waiting')",params![id,seq,event.to_string()])?!=1{return Err(Error::Stale)}
    Ok(())
}

impl Trace {
    pub fn start(
        host: &Host,
        kind: &str,
        revision: u32,
        model: &str,
        source: Option<(&str, &str, &str)>,
        dialogue: Option<&str>,
        trial: Option<(&Graph, Option<&str>, Option<u32>)>,
    ) -> Result<Self, Error> {
        let id = uuid()?;
        let guard = host.writer.begin()?;
        let db = guard.journal();
        let (chat, branch, turn) =
            source.map_or((None, None, None), |(a, b, c)| (Some(a), Some(b), Some(c)));
        db.execute("DELETE FROM studio_runs WHERE id IN (SELECT id FROM studio_runs WHERE status IN ('completed','cancelled','failed') ORDER BY stamp DESC LIMIT -1 OFFSET 199)",[])?;
        // The studio only needs the shape of an unpublished draft for
        // replay. Do not retain free-form instructions or match strings.
        let shape = trial.map(|(graph, _, _)| {
            let mut view = graph.clone();
            for node in &mut view.nodes {
                node.prompt = None;
                node.text = None;
            }
            json!(view).to_string()
        });
        db.execute("INSERT INTO studio_runs(id,kind,revision,status,stamp,model,chat,branch,turn,dialogue,trial,parent,from_seq)
          VALUES(?1,?2,?3,'running',?4,?5,?6,?7,?8,?9,?10,?11,?12)",
          params![id,kind,revision,now()?,model,chat,branch,turn,dialogue,shape,trial.and_then(|t|t.1),trial.and_then(|t|t.2)])?;
        guard.finish()?;
        Ok(Self::existing(id, host))
    }
    pub fn existing(id: String, host: &Host) -> Self {
        Self {
            id,
            profile: host.profile(),
            current: None,
            armed: true,
        }
    }
    pub fn open_stream(&self) -> Result<Arc<AtomicBool>, Error> {
        let stopped = Arc::new(AtomicBool::new(false));
        *self
            .profile
            .live_reply
            .lock()
            .map_err(|_| Error::Unavailable)? = Some(LiveReply {
            id: self.id.clone(),
            text: String::new(),
            stopped: stopped.clone(),
        });
        Ok(stopped)
    }
    pub fn delta(&self, event: &Value) -> bool {
        if let Ok(mut lock) = self.profile.live_reply.lock()
            && let Some(live) = lock.as_mut().filter(|v| v.id == self.id)
        {
            if live.stopped.load(Ordering::Acquire) {
                return false;
            }
            // Forward normal answer deltas only. No auxiliary provider data.
            if let Some(text) = event["text"].as_str() {
                live.text.push_str(text);
            }
        }
        true
    }
    pub fn close_stream(&self) {
        if let Ok(mut lock) = self.profile.live_reply.lock()
            && lock.as_ref().is_some_and(|v| v.id == self.id)
        {
            *lock = None;
        }
    }
    pub fn active(&self) -> bool {
        self.profile
            .connect(false)
            .and_then(|db| {
                self.profile.verify(&db)?;
                Ok(db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM studio_runs WHERE id=? AND status='running')",
                    [&self.id],
                    |r| r.get(0),
                )?)
            })
            .unwrap_or(false)
    }
    pub fn start_node(&mut self, host: &Host, node: &str, visit: u16) -> Result<(), Error> {
        let guard = host.writer.begin()?;
        append(
            guard.journal(),
            &self.id,
            json!({"nodeId":node,"visit":visit,"type":"started"}),
        )?;
        guard.finish()?;
        self.current = Some((node.into(), visit, Instant::now()));
        Ok(())
    }
    pub fn elapsed(&self) -> u64 {
        self.current
            .as_ref()
            .map_or(0, |t| t.2.elapsed().as_millis() as u64)
    }
    fn event(&self, kind: &str) -> Result<Value, Error> {
        let (node, visit, _) = self.current.as_ref().ok_or(Error::Invalid)?;
        Ok(json!({"nodeId":node,"visit":visit,"type":kind,"elapsedMs":self.elapsed()}))
    }
    pub fn finish_in(
        &mut self,
        db: &Connection,
        outcome: &str,
        next: Option<&str>,
        tokens: Option<u64>,
        memory: &[i64],
    ) -> Result<(), Error> {
        let mut event = self.event("finished")?;
        event["outcome"] = json!(outcome);
        if let Some(next) = next {
            event["next"] = json!(next);
        }
        if let Some(tokens) = tokens {
            event["tokens"] = json!(tokens);
        }
        if !memory.is_empty() {
            event["memoryIds"] = json!(memory);
            let mut versions = Vec::new();
            for id in memory {
                versions.push(db.query_row(
                    "SELECT revision FROM agent_memory WHERE id=?",
                    [id],
                    |r| r.get::<_, i64>(0),
                )?);
            }
            event["memoryRevisions"] = json!(versions);
        }
        append(db, &self.id, event)?;
        self.current = None;
        Ok(())
    }
    pub fn finish_node(
        &mut self,
        host: &Host,
        outcome: &str,
        next: Option<&str>,
        tokens: Option<u64>,
        memory: &[i64],
    ) -> Result<(), Error> {
        let guard = host.writer.begin()?;
        self.finish_in(guard.journal(), outcome, next, tokens, memory)?;
        guard.finish()
    }
    pub fn checkpoint(
        &self,
        db: &Connection,
        cursor: &Cursor,
        status: &str,
        id: Option<i64>,
    ) -> Result<(), Error> {
        if status == "waiting" {
            append(
                db,
                &self.id,
                json!({"nodeId":cursor.node_id,"visit":cursor.visit,"type":"waiting"}),
            )?;
        }
        if db.execute("UPDATE studio_runs SET status=?2,cursor=?3,proposal=?4 WHERE id=?1 AND status='running'",
          params![self.id,status,serde_json::to_string(cursor)?,id])?!=1{return Err(Error::Stale);}
        Ok(())
    }
    pub fn disarm(&mut self) {
        self.armed = false;
    }
    pub fn complete(&mut self, host: &Host) -> Result<(), Error> {
        let guard = host.writer.begin()?;
        complete(guard.journal(), &self.id)?;
        guard.finish()?;
        self.disarm();
        Ok(())
    }
    fn interrupt(&self, status: &str) -> Result<(), Error> {
        let writer = crate::store::writer::Writer::open(
            &self.profile.directory,
            self.profile.expected.clone(),
        )?;
        let guard = writer.begin()?;
        let db = guard.journal();
        if let Ok(event) = self.event("failed") {
            append(db, &self.id, event)?;
        }
        db.execute(
            "UPDATE studio_runs SET status=?2 WHERE id=?1 AND status='running'",
            params![self.id, status],
        )?;
        guard.finish()
    }
    pub fn pause(mut self) -> Result<(), Error> {
        self.interrupt("paused")?;
        self.disarm();
        Ok(())
    }
}
impl Drop for Trace {
    fn drop(&mut self) {
        self.close_stream();
        if self.armed {
            let _ = self.interrupt("failed");
        }
    }
}

pub(in crate::store::native) fn complete(db: &Connection, id: &str) -> Result<(), Error> {
    if db.execute("UPDATE studio_runs SET status='completed',cursor=NULL WHERE id=? AND status IN ('running','waiting')",[id])?!=1{return Err(Error::Stale);}
    Ok(())
}

fn summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let mut value = json!({"id":row.get::<_,String>(0)?,"kind":row.get::<_,String>(1)?,"revision":row.get::<_,u32>(2)?,
        "status":row.get::<_,String>(3)?,"at":row.get::<_,i64>(4)?,"model":row.get::<_,String>(5)?});
    for (index, key) in ["chat", "branch", "turn", "parentRunId"].iter().enumerate() {
        if let Some(s) = row.get::<_, Option<String>>(6 + index)? {
            value[*key] = json!(s);
        }
    }
    if let Some(seq) = row.get::<_, Option<u32>>(10)? {
        value["fromSeq"] = json!(seq);
    }
    Ok(value)
}
const RUN_COLUMNS: &str =
    "SELECT id,kind,revision,status,stamp,model,chat,branch,turn,parent,from_seq FROM studio_runs";
pub(super) fn list(db: &Connection) -> Result<Vec<Value>, Error> {
    let mut query = db.prepare(&format!(
        "{RUN_COLUMNS} ORDER BY stamp DESC,rowid DESC LIMIT 200"
    ))?;
    Ok(query
        .query_map([], summary)?
        .collect::<Result<Vec<_>, _>>()?)
}

pub(super) fn detail(db: &Connection, id: &str, after: i64) -> Result<Value, Error> {
    let mut run = db
        .query_row(&format!("{RUN_COLUMNS} WHERE id=?"), [id], summary)
        .optional()?
        .ok_or(Error::Missing)?;
    if let (Some(chat), Some(turn)) = (run["chat"].as_str(), run["turn"].as_str())
        && let Some((question, reply)) = db
            .query_row(
                "SELECT question,answer FROM turns WHERE chat=? AND id=?",
                [chat, turn],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
    {
        run["question"] = json!(question);
        run["reply"] = json!(reply);
    }
    let mut stmt =
        db.prepare("SELECT data FROM studio_events WHERE run=?1 AND seq>?2 ORDER BY seq")?;
    let events = stmt
        .query_map(params![id, after], |r| r.get::<_, String>(0))?
        .map(|s| Ok(serde_json::from_str::<Value>(&s?)?))
        .collect::<Result<Vec<_>, Error>>()?;
    let graph = match run["kind"].as_str() {
        Some("file") => fixed(false),
        Some("npc") => fixed(true),
        Some("trial") => serde_json::from_str(&db.query_row::<String, _, _>(
            "SELECT trial FROM studio_runs WHERE id=?",
            [id],
            |r| r.get(0),
        )?)?,
        _ => json!(version(
            db,
            run["revision"].as_u64().ok_or(Error::Invalid)? as u32
        )?),
    };
    Ok(json!({"run":run,"events":events,"graph":graph}))
}

// Topologies of host-owned workflows. Only typed observations highlight an edge.
fn fixed(npc: bool) -> Value {
    let spec = if npc {
        json!([
            ["prepare",{"prepared":"decide"}],["decide",{"chosen":"validate","retry":"decide"}],
            ["validate",{"valid":"commit"}],["commit",{}]
        ])
    } else {
        json!([
            ["bind",{"bound":"draft","probe":"probe"}],["probe",{"failed":"draft","checked":"receipt","output":"compare"}],
            ["draft",{"valid":"verify","repair":"draft","done":"receipt"}],
            ["verify",{"repair":"draft","done":"receipt","output":"compare"}],
            ["compare",{"repair":"draft","done":"receipt"}],["receipt",{}]
        ])
    };
    let id = if npc { "npc" } else { "file" };
    let nodes: Vec<_> = spec
        .as_array()
        .unwrap()
        .iter()
        .map(|n| json!({"id":n[0],"kind":format!("{}.{}",id,n[0].as_str().unwrap()),"next":n[1]}))
        .collect();
    json!({"id":id,"format":"kepos.trace/1","revision":1,"on":id,"entry":nodes[0]["id"],"nodes":nodes,"budget":{"steps":64,"modelCalls":8}})
}
