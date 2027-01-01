//! Owner-only personal preferences. The verified profile database is the owner
//! boundary. The host chooses the assistant and holds its usual writer guard
//! for mutations. Neither the graph nor the model receives a database handle.
//!
//! The only source text here is a live reference to a user question. A retired
//! entry keeps the source idempotency key but no preference or copy of the
//! question. Deleting the source also deletes its marker.
use super::Error;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

const MAX_RECORDS: usize = 256;
const MAX_RECALL: usize = 12;

pub(crate) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_memory(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            assistant TEXT NOT NULL, chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            turn TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL CHECK (status IN ('pending','approved','retired')),
            key TEXT, normalized TEXT, value TEXT, project TEXT,
            replaces INTEGER, base_revision INTEGER,
            UNIQUE (chat,turn,assistant)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS agent_memory_profile ON agent_memory(assistant,status,id);
        CREATE UNIQUE INDEX IF NOT EXISTS agent_memory_preference
            ON agent_memory(assistant,ifnull(project,''),normalized) WHERE status='approved';
        CREATE TRIGGER IF NOT EXISTS drop_agent_memory AFTER DELETE ON turns BEGIN
            DELETE FROM agent_memory WHERE chat=old.chat AND turn=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS invalidate_agent_source AFTER UPDATE ON turns
        WHEN old.chat IS NOT new.chat OR old.id IS NOT new.id OR old.question IS NOT new.question
          OR old.branch IS NOT new.branch
          OR json_extract(old.data,'$.execution.mode') IS NOT json_extract(new.data,'$.execution.mode')
        BEGIN
            DELETE FROM agent_memory WHERE chat=old.chat AND turn=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS rescope_agent_memory AFTER UPDATE ON chats
        WHEN old.project IS NOT new.project OR
          (json_extract(old.metadata,'$.archived') IS 1) <> (json_extract(new.metadata,'$.archived') IS 1)
        BEGIN
            UPDATE agent_memory SET revision=revision+1 WHERE chat=old.id AND status!='retired';
            UPDATE agent_memory SET status='retired',key=NULL,normalized=NULL,value=NULL,
                project=NULL,replaces=NULL,base_revision=NULL
              WHERE chat=old.id AND project IS NOT NULL AND project IS NOT new.project;
        END;",
    )?;
    Ok(())
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    pub id: i64,
    pub revision: i64,
    pub status: String,
    pub key: String,
    pub value: String,
    pub project: Option<String>,
    pub chat: String,
    pub turn: String,
    pub branch: String,
    pub title: String,
    pub source: String,
    pub source_project: Option<String>,
    pub archived: bool,
    pub replaces: Option<i64>,
}

// Source metadata and previews are for the owner's inspector. Only the key and
// value of a recalled record should be passed as data to the answer model.
const RECORDS: &str =
    "SELECT m.id,m.revision,m.status,m.key,m.value,m.project,m.chat,m.turn,t.branch,
       substr(coalesce(json_extract(c.metadata,'$.title'),''),1,120),
       substr(t.question,1,240),c.project,json_extract(c.metadata,'$.archived') IS 1,m.replaces
     FROM agent_memory m JOIN chats c ON c.id=m.chat
     JOIN turns t ON t.chat=m.chat AND t.id=m.turn
     WHERE m.assistant=?1 AND m.status!='retired'
       AND (m.project IS NULL OR m.project=c.project)
       AND json_extract(t.data,'$.execution.mode') IS NOT 'agent'";

fn record(row: &Row<'_>) -> rusqlite::Result<Record> {
    Ok(Record {
        id: row.get(0)?,
        revision: row.get(1)?,
        status: row.get(2)?,
        key: row.get(3)?,
        value: row.get(4)?,
        project: row.get(5)?,
        chat: row.get(6)?,
        turn: row.get(7)?,
        branch: row.get(8)?,
        title: row.get(9)?,
        source: row.get(10)?,
        source_project: row.get(11)?,
        archived: row.get(12)?,
        replaces: row.get(13)?,
    })
}

pub(crate) fn withdrawn(
    db: &Connection,
    assistant: &str,
    chat: &str,
    turn: &str,
) -> Result<bool, Error> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_memory WHERE assistant=?1 AND chat=?2 AND turn=?3 AND status='retired')",
        params![assistant,chat,turn],
        |row|row.get(0),
    )?)
}

fn current(db: &Connection, assistant: &str, id: i64) -> Result<Record, Error> {
    db.query_row(
        &format!("{RECORDS} AND m.id=?2"),
        params![assistant, id],
        record,
    )
    .optional()?
    .ok_or(Error::Stale)
}

pub(crate) fn get(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
) -> Result<Record, Error> {
    let item = current(db, assistant, id)?;
    if item.revision != revision {
        return Err(Error::Stale);
    }
    Ok(item)
}

pub(crate) fn list(db: &Connection, assistant: &str) -> Result<Vec<Record>, Error> {
    let mut stmt = db.prepare(&format!("{RECORDS} ORDER BY m.status DESC,m.id DESC"))?;
    Ok(stmt
        .query_map([assistant], record)?
        .collect::<Result<_, _>>()?)
}

fn normalized(key: &str) -> String {
    key.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .nfc()
        .collect()
}

fn fields(
    key: &str,
    value: &str,
    project: Option<&str>,
    source_project: Option<&str>,
) -> Result<String, Error> {
    fn valid(s: &str, limit: usize) -> bool {
        !s.trim().is_empty()
            && s.trim() == s
            && s.chars().count() <= limit
            && !s.chars().any(|c| {
                c.is_control() || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
    }
    if !valid(key, 64)
        || !valid(value, 512)
        || project == Some("")
        || (project.is_some() && project != source_project)
    {
        return Err(Error::Invalid);
    }
    Ok(normalized(key))
}

fn active(
    db: &Connection,
    assistant: &str,
    normalized: &str,
    project: Option<&str>,
) -> Result<Option<(i64, i64)>, Error> {
    let saved = db
        .query_row(
            "SELECT id,revision FROM agent_memory
         WHERE assistant=?1 AND normalized=?2 AND project IS ?3 AND status='approved'",
            params![assistant, normalized, project],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(saved)
}

/// One candidate per committed owner turn. Delivery retries cannot change
/// its content, repopulate dismissed data or implicitly approve a new value.
#[allow(clippy::too_many_arguments)]
pub(crate) fn propose(
    db: &Connection,
    assistant: &str,
    chat: &str,
    turn: &str,
    question: &str,
    key: &str,
    value: &str,
    project: Option<&str>,
) -> Result<Record, Error> {
    if assistant.trim().is_empty() || question.trim().is_empty() {
        return Err(Error::Invalid);
    }
    let source_project: Option<String> = db
        .query_row(
            "SELECT c.project FROM turns t JOIN chats c ON c.id=t.chat
         WHERE t.chat=?1 AND t.id=?2 AND t.question=?3
          AND json_extract(c.metadata,'$.archived') IS NOT 1
          AND json_extract(t.data,'$.execution.mode') IS NOT 'agent'",
            params![chat, turn, question],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Stale)?;
    let norm = fields(key, value, project, source_project.as_deref())?;
    if let Some(id) = db
        .query_row(
            "SELECT id FROM agent_memory WHERE assistant=?1 AND chat=?2 AND turn=?3",
            params![assistant, chat, turn],
            |r| r.get(0),
        )
        .optional()?
    {
        let item = current(db, assistant, id)?;
        return if item.key == key && item.value == value && item.project.as_deref() == project {
            Ok(item)
        } else {
            Err(Error::Stale)
        };
    }
    let base = active(db, assistant, &norm, project)?;
    if let Some((id, _)) = base {
        let prior = current(db, assistant, id)?;
        if prior.archived {
            return Err(Error::Stale);
        }
        if prior.value == value {
            db.execute(
                "INSERT INTO agent_memory(assistant,chat,turn,status) VALUES(?1,?2,?3,'retired')",
                params![assistant, chat, turn],
            )?;
            return Ok(prior);
        }
    }
    let total: usize = db.query_row(
        "SELECT count(*) FROM agent_memory WHERE assistant=?1 AND status!='retired'",
        [assistant],
        |row| row.get(0),
    )?;
    if total >= MAX_RECORDS {
        return Err(Error::Limit);
    }
    let (replaces, revision) = base.unzip();
    let id = db.query_row(
        "INSERT INTO agent_memory(assistant,chat,turn,status,key,normalized,value,project,replaces,base_revision)
          VALUES(?1,?2,?3,'pending',?4,?5,?6,?7,?8,?9) RETURNING id",
        params![assistant,chat,turn,key,norm,value,project,replaces,revision],
        |r|r.get(0),
    )?;
    current(db, assistant, id)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn edit(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
    key: &str,
    value: &str,
    project: Option<&str>,
) -> Result<Record, Error> {
    let item = get(db, assistant, id, revision)?;
    if item.archived {
        return Err(Error::Stale);
    }
    let norm = fields(key, value, project, item.source_project.as_deref())?;
    let base = active(db, assistant, &norm, project)?.filter(|b| b.0 != id);
    if let Some((other, _)) = base
        && current(db, assistant, other)?.archived
    {
        return Err(Error::Stale);
    }
    let (replaces, prior) = base.unzip();
    let changed = db.execute(
        "UPDATE agent_memory SET status='pending',revision=revision+1,key=?4,normalized=?5,value=?6,
          project=?7,replaces=?8,base_revision=?9 WHERE assistant=?1 AND id=?2 AND revision=?3",
        params![assistant, id, revision, key, norm, value, project, replaces, prior],
    )?;
    if changed != 1 {
        return Err(Error::Stale);
    }
    current(db, assistant, id)
}

fn retire(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
    status: &str,
) -> Result<(), Error> {
    let changed = db.execute(
        "UPDATE agent_memory SET status='retired',revision=revision+1,key=NULL,normalized=NULL,value=NULL,
             project=NULL,replaces=NULL,base_revision=NULL
           WHERE assistant=?1 AND id=?2 AND revision=?3 AND status=?4",
        params![assistant, id, revision, status],
    )?;
    if changed == 1 {
        return Ok(());
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM agent_memory WHERE assistant=?1 AND id=?2
        AND status='retired' AND revision=?3+1)",
        params![assistant, id, revision],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    Err(Error::Stale)
}

pub(crate) fn reject(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
) -> Result<(), Error> {
    retire(db, assistant, id, revision, "pending")
}

pub(crate) fn forget(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
) -> Result<(), Error> {
    retire(db, assistant, id, revision, "approved")
}

pub(crate) fn approve(
    db: &Connection,
    assistant: &str,
    id: i64,
    revision: i64,
) -> Result<Record, Error> {
    let item = current(db, assistant, id)?;
    if item.archived {
        return Err(Error::Stale);
    }
    if item.status == "approved" && revision.checked_add(1) == Some(item.revision) {
        return Ok(item);
    }
    if item.status != "pending" || item.revision != revision {
        return Err(Error::Stale);
    }
    // The superseded preference must still be exactly the version presented
    // when the candidate was prepared. An intervening edit needs fresh review.
    let (norm, prior): (String, Option<i64>) = db.query_row(
        "SELECT normalized,base_revision FROM agent_memory WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let base = active(db, assistant, &norm, item.project.as_deref())?;
    if base != item.replaces.zip(prior) {
        return Err(Error::Stale);
    }
    if let Some((other, rev)) = base {
        if get(db, assistant, other, rev)?.archived {
            return Err(Error::Stale);
        }
        forget(db, assistant, other, rev)?;
    }
    let changed = db.execute(
        "UPDATE agent_memory SET status='approved',revision=revision+1,replaces=NULL,base_revision=NULL
          WHERE assistant=?1 AND id=?2 AND revision=?3 AND status='pending'",
        params![assistant, id, revision],
    )?;
    if changed != 1 {
        return Err(Error::Stale);
    }
    current(db, assistant, id)
}

// A bounded profile of short preferences. Filter by owner, assistant and
// project in SQL first. Project overrides shadow identical global keys.
pub(crate) fn recall(
    db: &Connection,
    assistant: &str,
    chat: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<Record>, Error> {
    if limit == 0 {
        return Ok(vec![]);
    }
    // Resolve destination and source scope in the same SQLite snapshot, even
    // when the caller has no open transaction. A new chat has no project.
    let mut stmt = db.prepare(&format!(
        "{RECORDS}
        AND m.status='approved' AND json_extract(c.metadata,'$.archived') IS NOT 1
        AND NOT EXISTS(SELECT 1 FROM chats WHERE id=?2 AND json_extract(metadata,'$.archived') IS 1)
        AND (m.project IS NULL OR m.project=(SELECT project FROM chats WHERE id=?2))
        ORDER BY m.project IS NOT NULL DESC,m.id DESC"
    ))?;
    let mut found = stmt
        .query_map(params![assistant, chat], record)?
        .collect::<Result<Vec<_>, _>>()?;
    let mut keys = BTreeSet::new();
    found.retain(|row| keys.insert(normalized(&row.key)));
    let terms = query
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| s.chars().count() > 1)
        .take(64)
        .map(str::to_lowercase)
        .collect::<BTreeSet<_>>();
    found.sort_by_cached_key(|row| {
        let key = row.key.to_lowercase();
        let value = row.value.to_lowercase();
        let score = terms
            .iter()
            .map(|term| {
                if key.contains(term) {
                    2
                } else {
                    usize::from(value.contains(term))
                }
            })
            .sum::<usize>();
        std::cmp::Reverse(score)
    });
    found.truncate(limit.min(MAX_RECALL));
    Ok(found)
}

#[cfg(test)]
mod tests;
