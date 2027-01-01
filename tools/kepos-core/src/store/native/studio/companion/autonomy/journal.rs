//! An append-only timeline, with sparse per-character checkpoints. The latest
//! checkpoint at or before frame N gives that character's state for a fork.
//! Replay is read-only and never opens a provider or restores a companion.
use super::*;
use kepos_companion::{Checkpoint, world::Line};
use rusqlite::OptionalExtension;
use std::path::PathBuf;

pub(in crate::store::native::studio) fn initialize(
    db: &Connection,
) -> std::result::Result<(), DbError> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS studio_life(
            id TEXT PRIMARY KEY, summary TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS studio_life_active ON studio_life(active) WHERE active=1;
        CREATE TABLE IF NOT EXISTS studio_life_frames(
            run TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
            PRIMARY KEY(run,seq)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS studio_life_people(
            run TEXT NOT NULL, actor TEXT NOT NULL, seq INTEGER NOT NULL, revision INTEGER NOT NULL,
            checkpoint TEXT NOT NULL, PRIMARY KEY(run,actor,seq)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS studio_life_context(
            run TEXT PRIMARY KEY, lines TEXT NOT NULL
        ) STRICT;"
    )?;
    Ok(())
}

pub(in crate::store::native::studio) fn recover(
    db: &Connection,
) -> std::result::Result<(), DbError> {
    // A companion and its frame live in separate SQLite files. An interrupted
    // actor may already have committed, so preserve the reservation and seal
    // that run. Only a fork can continue from its last complete checkpoint.
    // Between decisions the journal is consistent and explicit resume is safe.
    db.execute(
        "UPDATE studio_life SET summary=json_set(summary,
            '$.status',CASE WHEN summary->>'$.acting' IS NOT NULL THEN 'failed' ELSE 'paused' END,
            '$.reason','restart','$.acting',NULL,'$.nextAt',NULL),
           active=CASE WHEN summary->>'$.acting' IS NOT NULL THEN 0 ELSE 1 END
         WHERE active=1 AND (summary->>'$.status'='running' OR summary->>'$.acting' IS NOT NULL)",
        [],
    )?;
    Ok(())
}

pub(super) fn room(db: &Connection) -> Result<()> {
    let (active, count): (i64, i64) = db.query_row(
        "SELECT coalesce(sum(active),0),count(*) FROM studio_life",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if active > 0 {
        return Err(Problem("busy"));
    }
    if count >= 64 {
        return Err(Problem("limit"));
    }
    Ok(())
}
pub(super) fn remove(db: &Connection, id: &str) -> Result<()> {
    db.execute("DELETE FROM studio_life_context WHERE run=?", [id])?;
    db.execute("DELETE FROM studio_life_people WHERE run=?", [id])?;
    db.execute("DELETE FROM studio_life_frames WHERE run=?", [id])?;
    db.execute("DELETE FROM studio_life WHERE id=? AND active=0", [id])?;
    Ok(())
}
pub(super) fn save(db: &Connection, s: &Summary) -> Result<()> {
    db.execute(
        "INSERT INTO studio_life(id,summary,active) VALUES(?,?,?)
         ON CONFLICT(id) DO UPDATE SET summary=excluded.summary,active=excluded.active",
        params![s.id, serde_json::to_string(s)?, s.active()],
    )?;
    Ok(())
}

pub(super) fn load(db: &Connection, id: &str) -> Result<Summary> {
    let summary: String = db
        .query_row("SELECT summary FROM studio_life WHERE id=?", [id], |row| {
            row.get(0)
        })
        .optional()?
        .ok_or(Problem("revision"))?;
    Ok(serde_json::from_str(&summary)?)
}
pub(super) fn fail(host: &Host, id: &str, reason: &str) -> Result<()> {
    let tx = host.writer.begin()?;
    let db = tx.journal();
    let mut s = load(db, id)?;
    s.acting = None;
    if s.status == Running {
        s.transition(Failed, Some(reason));
    }
    save(db, &s)?;
    tx.finish()?;
    Ok(())
}

pub(super) fn report(host: &Host, id: Option<&str>, after: Option<u32>) -> Result<Value> {
    let db = host.reader.connect(false)?;
    let tx = db.unchecked_transaction()?;
    host.reader.verify(&tx)?;
    let mut q =
        tx.prepare("SELECT summary FROM studio_life ORDER BY active DESC,rowid DESC LIMIT 64")?;
    let sessions = q
        .query_map([], |row| row.get::<_, String>(0))?
        .map(|r| Ok(serde_json::from_str::<Summary>(&r?)?))
        .collect::<Result<Vec<_>>>()?;
    let current = match id {
        Some(id) => Some(
            sessions
                .iter()
                .find(|s| s.id == id)
                .ok_or(Problem("revision"))?,
        ),
        None => sessions.first(),
    };
    let mut events = vec![];
    if let (Some(s), Some(after)) = (current, after) {
        let mut query = tx.prepare(
            "SELECT event FROM studio_life_frames WHERE run=? AND seq>? ORDER BY seq LIMIT 32",
        )?;
        for row in query.query_map(params![s.id, after], |r| r.get::<_, String>(0))? {
            events.push(serde_json::from_str::<Value>(&row?)?);
        }
    }
    Ok(json!({"companions":[],"companion":null,"unavailable":0,
        "life":{"current":current,"sessions":sessions,"events":events}}))
}

pub(super) fn world(db: &Connection, id: &str, seq: u32) -> Result<World> {
    let raw: String = db
        .query_row(
            "SELECT event->'$.world' FROM studio_life_frames WHERE run=? AND seq=?",
            params![id, seq],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Problem("revision"))?;
    let world: World = serde_json::from_str(&raw)?;
    validate(&world)?;
    Ok(world)
}

pub(super) fn names(roster: &Roster, world: &World) -> Result<BTreeMap<String, String>> {
    world
        .actors
        .iter()
        .map(|a| {
            let name = if a.id == "human" {
                "Вы".to_owned()
            } else {
                roster
                    .members
                    .iter()
                    .find(|m| m.id == a.id)
                    .ok_or(Problem("invalid"))?
                    .name
                    .clone()
            };
            Ok((a.id.clone(), name))
        })
        .collect()
}

// The stored audience is computed at utterance time. World::prepare filters
// again against visibility now, so a new neighbour cannot hear old speech.
#[derive(Deserialize, Serialize)]
struct Utterance {
    actor: String,
    text: String,
    audience: Vec<String>,
}

fn recent(db: &Connection, id: &str, seq: u32, actor: &str) -> Result<Vec<Line>> {
    let mut query = db.prepare(
        "SELECT event FROM studio_life_frames WHERE run=? AND seq<=? AND event->>'$.text'<>''
          AND EXISTS(SELECT 1 FROM json_each(event,'$.audience') WHERE value=?)
          ORDER BY seq DESC LIMIT 8",
    )?;
    let mut lines = Vec::new();
    for row in query.query_map(params![id, seq, actor], |r| r.get::<_, String>(0))? {
        let v: Utterance = serde_json::from_str(&row?)?;
        lines.push(Line {
            actor: v.actor,
            text: v.text,
        });
    }
    if lines.len() < 8
        && let Some(raw) = db
            .query_row(
                "SELECT lines FROM studio_life_context WHERE run=?",
                [id],
                |row| row.get::<_, String>(0),
            )
            .optional()?
    {
        let mut context: BTreeMap<String, Vec<Line>> = serde_json::from_str(&raw)?;
        lines.extend(
            context
                .remove(actor)
                .unwrap_or_default()
                .into_iter()
                .rev()
                .take(8 - lines.len()),
        );
    }
    lines.reverse();
    Ok(lines)
}

pub(super) fn prepare(db: &Connection, s: &Summary, actor: &str) -> Result<Vec<Line>> {
    recent(db, &s.id, s.seq, actor)
}

pub(super) fn append(
    db: &Connection,
    s: &mut Summary,
    world: &World,
    actor: &str,
    text: String,
    mut event: Value,
    roster: &Roster,
) -> Result<()> {
    let me = world
        .actors
        .iter()
        .find(|a| a.id == actor)
        .ok_or(Problem("invalid"))?;
    let audience = world
        .actors
        .iter()
        .filter(|a| (a.x - me.x).hypot(a.z - me.z) <= world.radius)
        .map(|a| &a.id)
        .collect::<Vec<_>>();
    s.seq += 1;
    event["seq"] = json!(s.seq);
    event["rotation"] = json!(s.rotation);
    event["at"] = json!(now()?);
    event["world"] = json!(world);
    event["actor"] = json!(actor);
    event["text"] = json!(text);
    event["audience"] = json!(audience);
    db.execute(
        "INSERT INTO studio_life_frames VALUES(?,?,?)",
        params![s.id, s.seq, event.to_string()],
    )?;
    let peers = s.names.keys().cloned().collect::<Vec<_>>();
    for id in peers.iter().filter(|id| *id != "human") {
        let c = roster.open(id)?;
        let revision = c.view()?.revision;
        let existing:Option<u64>=db.query_row(
            "SELECT revision FROM studio_life_people WHERE run=? AND actor=? ORDER BY seq DESC LIMIT 1",
            params![s.id,id],|row|row.get(0)).optional()?;
        if existing != Some(revision) {
            let checkpoint = c.checkpoint(revision, &peers)?;
            db.execute(
                "INSERT INTO studio_life_people VALUES(?,?,?,?,?)",
                params![
                    s.id,
                    id,
                    s.seq,
                    revision,
                    serde_json::to_string(&checkpoint)?
                ],
            )?;
        }
    }
    save(db, s)
}

// Only paths created by this invocation can be rolled back on failure. The
// caller holds the roster edit lock until publication or rollback completes.
#[derive(Default)]
pub(super) struct NewFiles(Vec<PathBuf>);
impl NewFiles {
    pub(super) fn commit(&mut self) {
        self.0.clear();
    }
}
impl Drop for NewFiles {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = std::fs::remove_file(p);
        }
    }
}

pub(super) fn fork(
    db: &Connection,
    roster: &Roster,
    mut s: Summary,
    seq: u32,
    files: &mut NewFiles,
) -> Result<String> {
    let original = s.id.clone();
    let id = original.as_str();
    let mut map = world(db, id, seq)?;
    if roster.members.len() + roster.unavailable + map.actors.len() - 1 > super::super::MAX_MEMBERS
    {
        return Err(Problem("limit"));
    }
    s.authorize(false, &BTreeMap::new())?;
    let mut ids = BTreeMap::new();
    for a in map.actors.iter().filter(|a| a.id != "human") {
        ids.insert(a.id.clone(), uuid()?);
    }
    let mut context = BTreeMap::new();
    let mut renamed = BTreeMap::new();
    for (old, new) in &ids {
        let raw:String=db.query_row(
            "SELECT checkpoint FROM studio_life_people WHERE run=? AND actor=? AND seq<=? ORDER BY seq DESC LIMIT 1",
            params![id,old,seq],|r|r.get(0))?;
        let checkpoint: Checkpoint = serde_json::from_str(&raw)?;
        let base = s.names.get(old).ok_or(Problem("storage"))?;
        let name = format!(
            "{} · {}",
            base.chars().take(17).collect::<String>().trim_end(),
            &new[..4]
        );
        roster.check_name(&name, "")?;
        if renamed
            .values()
            .any(|n: &String| n.to_lowercase() == name.to_lowercase())
        {
            return Err(Problem("revision"));
        }
        let path = roster.dir.join(format!("{new}.sqlite"));
        checkpoint.fork(&path, new, &name, &ids)?;
        files.0.push(path);
        renamed.insert(new.clone(), name);
        let mut lines = recent(db, id, seq, old)?;
        for line in &mut lines {
            if let Some(v) = ids.get(&line.actor) {
                line.actor = v.clone();
            }
        }
        context.insert(new.clone(), lines);
    }
    for a in &mut map.actors {
        if let Some(new) = ids.get(&a.id) {
            a.id = new.clone();
        }
    }
    s.models = s
        .models
        .into_iter()
        .map(|(actor, model)| Ok((ids.get(&actor).ok_or(Problem("invalid"))?.clone(), model)))
        .collect::<Result<_>>()?;
    renamed.insert("human".into(), "Вы".into());
    s.names = renamed;
    s.id = uuid()?;
    s.parent = Some(Parent { id: id.into(), seq });
    s.started_at = now()?;
    s.expires_at = s.started_at + i64::from(s.minutes) * 60_000;
    s.transition(Paused, None);
    s.acting = None;
    s.earliest_at = s.started_at;
    s.rotation = db.query_row(
        "SELECT event->>'$.rotation' FROM studio_life_frames WHERE run=? AND seq=?",
        params![id, seq],
        |r| r.get(0),
    )?;
    s.completed = 0;
    s.seq = 0;
    s.used_calls = 0;
    let refreshed = Roster::read(roster.dir.parent().ok_or(Problem("storage"))?)?;
    db.execute(
        "INSERT INTO studio_life_context VALUES(?,?)",
        params![s.id, serde_json::to_string(&context)?],
    )?;
    append(
        db,
        &mut s,
        &map,
        "human",
        String::new(),
        json!({}),
        &refreshed,
    )?;
    Ok(s.id)
}
