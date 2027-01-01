//! Personal dialogue archive. The ledger contains validated cards and their
//! provenance, never provider frames, prompts, previews or queued interventions.
//! Capture up to 24 preceding replies in a read snapshot, release it before
//! inference, then recheck the immutable scene and append position under the
//! owner's normal SQLite writer. A deleted session cannot be resurrected.
use super::{Error, Failure, Host, background::uuid_key, now};
use crate::actors::{Participant, Scene};
use crate::art::{
    Card,
    dialogue::{ContextSources, Delivery, Dialogue, MemoryLine, POLICY, ParticipantExt, SceneExt},
    live,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub(super) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS art_characters(
             id INTEGER PRIMARY KEY AUTOINCREMENT, revision INTEGER NOT NULL, data TEXT NOT NULL
         ) STRICT;
         CREATE TABLE IF NOT EXISTS art_dialogues(
            id TEXT PRIMARY KEY, topic TEXT NOT NULL, scene TEXT NOT NULL,
            seed INTEGER NOT NULL, created INTEGER NOT NULL, count INTEGER NOT NULL,
            latest INTEGER UNIQUE, search TEXT NOT NULL
         ) STRICT;
         CREATE TABLE IF NOT EXISTS art_dialogue_turns(
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            dialogue TEXT NOT NULL REFERENCES art_dialogues(id) ON DELETE CASCADE,
            number INTEGER NOT NULL, data TEXT NOT NULL, search TEXT NOT NULL,
            UNIQUE(dialogue,number)
         ) STRICT;
         CREATE TABLE IF NOT EXISTS art_npc_states(
            dialogue TEXT PRIMARY KEY REFERENCES art_dialogues(id) ON DELETE CASCADE,
            data TEXT NOT NULL
         ) STRICT;
         CREATE TABLE IF NOT EXISTS art_dialogue_retired(digest BLOB PRIMARY KEY) STRICT;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Characters,
    SaveCharacter {
        id: Option<i64>,
        revision: Option<i64>,
        character: Participant,
    },
    DeleteCharacter {
        id: i64,
        revision: i64,
        confirm: bool,
    },
    Simulate {
        scene: Scene,
    },
    List {
        before: Option<i64>,
        #[serde(default)]
        query: String,
    },
    Read {
        id: String,
        before: Option<u32>,
    },
    Remove {
        id: String,
        confirm: bool,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    number: u32,
    card: Card,
    cue: Option<String>,
    model: String,
    at: i64,
    elapsed_ms: u64,
    thinking: bool,
    fallback: bool,
    attempt: u32,
    policy: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery: Option<Delivery>,
    context: ContextSources,
}

pub(super) struct Completed<'a> {
    pub trace: Option<&'a mut super::studio::Trace>,
    pub snapshot: Option<String>,
    pub card: &'a Card,
    pub context: ContextSources,
    pub delivery: Delivery,
    pub model: &'a str,
    pub elapsed_ms: u64,
    pub fallback: bool,
}

// Check both before generation and immediately before commit. No endpoint can
// replace a turn, change the scene, or reuse a retired UUID from an old tab.
fn position(
    db: &Connection,
    id: &str,
    req: &live::Request,
    scene: &Scene,
    topic: &str,
) -> Result<(), Failure> {
    let matches: Option<bool> = db
        .query_row(
            "SELECT count=?2 AND seed=?3 AND topic=?4 AND scene=?5 FROM art_dialogues WHERE id=?1",
            params![id, req.index, req.seed, topic, json!(scene).to_string()],
            |row| row.get(0),
        )
        .optional()?;
    match matches {
        Some(true) if req.index > 0 => Ok(()),
        None if req.index == 0 => {
            let removed: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM art_dialogue_retired WHERE digest=?)",
                [Sha256::digest(id).as_slice()],
                |r| r.get(0),
            )?;
            if removed {
                Err(Failure::DialogueChanged)
            } else {
                Ok(())
            }
        }
        _ => Err(Failure::DialogueChanged),
    }
}

// One-based positions are stable even while another reader is appending.
fn page(db: &Connection, id: &str, before: Option<u32>, limit: u32) -> Result<Vec<Saved>, Error> {
    let mut statement = db.prepare(
        "SELECT data FROM art_dialogue_turns
         WHERE dialogue=?1 AND number<?2 ORDER BY number DESC LIMIT ?3",
    )?;
    let mut rows = statement.query(params![
        id,
        before.map(i64::from).unwrap_or(i64::MAX),
        limit
    ])?;
    let mut turns = Vec::new();
    while let Some(row) = rows.next()? {
        let saved: Saved = serde_json::from_str(&row.get::<_, String>(0)?)?;
        if !saved.card.valid() {
            return Err(Error::Incompatible);
        }
        turns.push(saved);
    }
    turns.reverse();
    Ok(turns)
}

impl Host {
    pub(super) fn dialogue_memory(
        &self,
        req: &live::Request,
        d: &Dialogue,
    ) -> Result<(Vec<MemoryLine>, Option<kepos_npc::Session>), Failure> {
        let Some(id) = d.archive_id.as_deref() else {
            if d.scene.as_ref().is_some_and(|s| s.controller.is_some()) {
                return Err(Error::Invalid.into());
            }
            return Ok((Vec::new(), None));
        };
        let scene = d.scene.as_ref().ok_or(Error::Invalid)?;
        let topic = req
            .topic
            .as_deref()
            .and_then(live::subject)
            .ok_or(Error::Invalid)?;
        if self.terminal
            || !uuid_key(id)
            || scene.names().is_none()
            || d.lines.len() != req.index.min(4) as usize
        {
            return Err(Error::Invalid.into());
        }
        let mut db = self.reader.connect(false)?;
        let tx = db.transaction()?;
        self.reader.verify(&tx)?;
        position(&tx, id, req, scene, &topic)?;
        let turns = page(&tx, id, None, 24)?;
        if turns.len() != req.index.min(24) as usize
            || !turns
                .iter()
                .rev()
                .take(4)
                .map(|t| &t.card.body)
                .eq(d.lines.iter().rev())
        {
            return Err(Failure::DialogueChanged);
        }
        let session = if scene.controller.is_none() {
            None
        } else if req.index == 0 {
            Some(kepos_npc::Session::new(scene.clone()).map_err(|_| Error::Invalid)?)
        } else {
            let data: String = tx
                .query_row(
                    "SELECT data FROM art_npc_states WHERE dialogue=?1",
                    [id],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or(Failure::DialogueChanged)?;
            let session =
                kepos_npc::Session::restore(&data).map_err(|_| Failure::DialogueChanged)?;
            Some(session)
        };
        Ok((
            turns
                .into_iter()
                .map(|t| MemoryLine {
                    number: t.number,
                    name: t.card.title,
                    body: t.card.body,
                    cue: t.cue,
                })
                .collect(),
            session,
        ))
    }

    pub(super) fn append_dialogue(
        &self,
        req: &live::Request,
        d: &Dialogue,
        done: Completed<'_>,
        active: &dyn Fn() -> bool,
    ) -> Result<(), Failure> {
        let id = d.archive_id.as_deref().ok_or(Error::Invalid)?;
        let scene = d.scene.as_ref().ok_or(Error::Invalid)?;
        let topic = &done.card.topic;
        let number = req.index.checked_add(1).ok_or(Error::Limit)?;
        let guard = self.writer.begin()?;
        let db = guard.journal();
        position(db, id, req, scene, topic)?;
        let at = now()?;
        if number == 1 {
            let names = scene.names().ok_or(Error::Invalid)?;
            let search = format!("{topic}\n{}", names.join("\n")).to_lowercase();
            db.execute(
                "INSERT INTO art_dialogues(id,topic,scene,seed,created,count,search)
                 VALUES(?1,?2,?3,?4,?5,0,?6)",
                params![id, topic, json!(scene).to_string(), req.seed, at, search],
            )?;
        }
        let turn = Saved {
            number,
            card: done.card.clone(),
            cue: d.cue.clone(),
            model: done.model.to_owned(),
            at,
            elapsed_ms: done.elapsed_ms,
            thinking: req.thinking,
            fallback: done.fallback,
            attempt: req.attempt,
            policy: if done.snapshot.is_some() {
                "npc-v1"
            } else if done.context.interaction.is_some() {
                "encounter-v1"
            } else {
                POLICY
            }
            .into(),
            delivery: Some(done.delivery),
            context: done.context,
        };
        let search = format!(
            "{}\n{}",
            turn.card.body,
            turn.cue.as_deref().unwrap_or_default()
        )
        .to_lowercase();
        db.execute(
            "INSERT INTO art_dialogue_turns(dialogue,number,data,search)
            VALUES(?1,?2,?3,?4)",
            params![id, number, json!(turn).to_string(), search],
        )?;
        db.execute(
            "UPDATE art_dialogues SET latest=?2,count=?3 WHERE id=?1",
            params![id, db.last_insert_rowid(), number],
        )?;
        if let Some(snapshot) = done.snapshot {
            db.execute(
                "INSERT INTO art_npc_states(dialogue,data) VALUES(?1,?2)
                ON CONFLICT(dialogue) DO UPDATE SET data=excluded.data",
                params![id, snapshot],
            )?;
        }
        // Acquiring the writer may have waited behind a user action.
        if !active() {
            return Err(Failure::Busy);
        }
        if let Some(trace) = done.trace {
            trace.finish_in(db, "saved", None, None, &[])?;
            super::studio::complete(db, &trace.id)?;
        }
        guard.finish()?;
        Ok(())
    }

    pub(super) fn art_dialogues(&self, data: Value) -> Result<Value, Failure> {
        let req: Request = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        match req {
            Request::Simulate { scene } => {
                let names = scene.names().ok_or(Error::Invalid)?;
                let mut game = scene.encounter().ok_or(Error::Invalid)?;
                let turns: Vec<_> = (0..names.len() * 6).map(|_| game.step()).collect();
                Ok(json!({"simulation":turns}))
            }
            Request::Characters => {
                let db = self.reader.connect(false)?;
                self.reader.verify(&db)?;
                let mut stmt =
                    db.prepare("SELECT id,revision,data FROM art_characters ORDER BY id")?;
                let mut rows = stmt.query([])?;
                let mut items = Vec::new();
                while let Some(row) = rows.next()? {
                    let character: Participant = serde_json::from_str(&row.get::<_, String>(2)?)
                        .map_err(|_| Error::Incompatible)?;
                    items.push(json!({"id":row.get::<_,i64>(0)?,"revision":row.get::<_,i64>(1)?,"character":character}));
                }
                Ok(json!({"characters":items}))
            }
            Request::SaveCharacter {
                id,
                revision,
                character,
            } if character.catalog_ready() => {
                let guard = self.writer.begin()?;
                let db = guard.journal();
                let data = json!(character).to_string();
                let (id, revision) = match (id, revision) {
                    (None, None) => {
                        if db.query_row("SELECT count(*) FROM art_characters", [], |r| {
                            r.get::<_, i64>(0)
                        })? >= 128
                        {
                            return Err(Error::Limit.into());
                        }
                        db.execute(
                            "INSERT INTO art_characters(revision,data) VALUES(1,?)",
                            [data],
                        )?;
                        (db.last_insert_rowid(), 1)
                    }
                    (Some(id), Some(rev)) => {
                        if db.execute("UPDATE art_characters SET data=?,revision=revision+1 WHERE id=? AND revision=?",params![data,id,rev])? != 1 {return Err(Failure::DialogueChanged);}
                        (id, rev + 1)
                    }
                    _ => return Err(Error::Invalid.into()),
                };
                guard.finish()?;
                Ok(json!({"savedCharacter":{"id":id,"revision":revision,"character":character}}))
            }
            Request::DeleteCharacter {
                id,
                revision,
                confirm: true,
            } => {
                let guard = self.writer.begin()?;
                if guard.journal().execute(
                    "DELETE FROM art_characters WHERE id=? AND revision=?",
                    params![id, revision],
                )? != 1
                {
                    return Err(Failure::DialogueChanged);
                }
                guard.finish()?;
                Ok(json!({"removed":true}))
            }
            Request::Remove { id, confirm: true } if uuid_key(&id) => {
                let guard = self.writer.begin()?;
                let db = guard.journal();
                if db.execute("DELETE FROM art_dialogues WHERE id=?", [&id])? == 0 {
                    return Err(Failure::DialogueChanged);
                }
                // Cascade removes all text, metadata and search entries.
                db.execute(
                    "INSERT INTO art_dialogue_retired VALUES(?)",
                    [Sha256::digest(&id).as_slice()],
                )?;
                guard.finish()?;
                Ok(json!({"removed":true}))
            }
            Request::Read { id, before } if uuid_key(&id) && before != Some(0) => {
                let mut db = self.reader.connect(false)?;
                let tx = db.transaction()?;
                self.reader.verify(&tx)?;
                let (topic, scene, seed, created, updated, count) = tx
                    .query_row(
                        "SELECT d.topic,d.scene,d.seed,d.created,json_extract(t.data,'$.at'),d.count
                         FROM art_dialogues d JOIN art_dialogue_turns t ON t.seq=d.latest
                         WHERE d.id=?",
                        [&id],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, u32>(2)?,
                                row.get::<_, i64>(3)?,
                                row.get::<_, i64>(4)?,
                                row.get::<_, u32>(5)?,
                            ))
                        },
                    )
                    .optional()?
                    .ok_or(Failure::DialogueChanged)?;
                let scene: Scene = serde_json::from_str(&scene).map_err(|_| Error::Incompatible)?;
                let turns = page(&tx, &id, before, 128)?;
                let more = turns.first().is_some_and(|t| t.number > 1);
                Ok(json!({
                    "id": id, "topic": topic, "scene": scene, "seed": seed,
                    "created": created, "updated": updated, "count": count,
                    "turns": turns, "more": more
                }))
            }
            Request::List { before, query }
                if before.is_none_or(|n| n > 0) && query.chars().count() <= 160 =>
            {
                let db = self.reader.connect(false)?;
                self.reader.verify(&db)?;
                let mut stmt = db.prepare(
                    "SELECT d.id,d.latest,d.topic,d.scene,d.created,d.count,
                            json_extract(t.data,'$.at'),json_extract(t.data,'$.model')
                     FROM art_dialogues d JOIN art_dialogue_turns t ON t.seq=d.latest
                     WHERE d.latest < ?1 AND (?2='' OR instr(d.search,?2)>0 OR EXISTS(
                        SELECT 1 FROM art_dialogue_turns s WHERE s.dialogue=d.id AND instr(s.search,?2)>0))
                     ORDER BY d.latest DESC LIMIT 41"
                )?;
                let mut rows = stmt.query(params![
                    before.unwrap_or(i64::MAX),
                    query.trim().to_lowercase()
                ])?;
                let mut items = Vec::new();
                while let Some(r) = rows.next()? {
                    let scene: Scene = serde_json::from_str(&r.get::<_, String>(3)?)
                        .map_err(|_| Error::Incompatible)?;
                    let names = scene.names().ok_or(Error::Incompatible)?;
                    items.push(json!({
                        "id": r.get::<_, String>(0)?, "seq": r.get::<_, i64>(1)?,
                        "topic": r.get::<_, String>(2)?, "names": names,
                        "created": r.get::<_, i64>(4)?, "count": r.get::<_, u32>(5)?,
                        "updated": r.get::<_, i64>(6)?, "model": r.get::<_, String>(7)?
                    }));
                }
                let more = items.len() > 40;
                items.truncate(40);
                Ok(json!({"items":items,"more":more}))
            }
            _ => Err(Error::Invalid.into()),
        }
    }
}
