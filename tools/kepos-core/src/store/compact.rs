//! Edits address rows of the existing chat under the same IMMEDIATE lock
//! taken before the host read it. Retaining a row preserves its SQLite rowid,
//! FTS posting and opaque extensions even when an earlier row disappears.
use super::{
    Error, MAX_BYTES, document, journal,
    writer::{self, Job, Rows},
};
use crate::library::projection::Projection;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::value::RawValue;

fn collection(db: &Connection, id: &str, table: &str, items: Vec<&RawValue>) -> Result<(), Error> {
    let length = items.len();
    let mut changes = Vec::new();
    let mut previous = None;
    let mut remove =
        db.prepare_cached(&format!("DELETE FROM {table} WHERE chat=? AND position=?"))?;
    let mut shift = db.prepare_cached(&format!(
        "UPDATE {table} SET position=? WHERE chat=? AND position=?"
    ))?;
    for (pos, item) in items.into_iter().enumerate() {
        let raw = item.get();
        if raw.starts_with('{') {
            if table == "turns"
                && !db.query_row(
                    "SELECT json_type(?1,'$.id') IS 'text' AND json_type(?1,'$.branch') IS 'text'
                AND json_type(?1,'$.question') IS 'text' AND json_type(?1,'$.answer') IS 'text'",
                    [raw],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Err(Error::Invalid);
            }
            changes.push((pos, raw.to_owned()));
            continue;
        }
        let source = raw.parse::<usize>().map_err(|_| Error::Invalid)?;
        // A retained source can only move to an earlier position. Thus a
        // destination never overwrites a source still needed by a later row.
        if source < pos || previous.is_some_and(|last| last >= source) {
            return Err(Error::Invalid);
        }
        previous = Some(source);
        if source != pos {
            remove.execute((id, pos))?;
            if shift.execute((pos, id, source))? != 1 {
                return Err(Error::Invalid);
            }
        }
    }
    // save_rows verifies dense positions, including any in-place references.
    writer::save_rows(db, id, table, Rows { length, changes })
}

/// Compute the index from the rows as they will be committed, without
/// fetching answer bodies, model diagnostics or any other turn extensions.
pub(super) fn projection(db: &Connection, id: &str, metadata: &str) -> Result<Projection, Error> {
    let mut index = labels(db, id, metadata)?;
    let mut turns = db.prepare_cached(
        "SELECT id,branch,question,position FROM turns WHERE chat=? ORDER BY position",
    )?;
    let mut rows = turns.query([id])?;
    let mut position = 0usize;
    while let Some(row) = rows.next()? {
        if row.get::<_, usize>(3)? != position {
            return Err(Error::Invalid);
        }
        position += 1;
        let text = |i: usize| -> Result<String, Error> {
            Ok(row
                .get_ref(i)?
                .as_str()
                .map_err(|_| Error::Incompatible)?
                .to_owned())
        };
        index.turn(text(0)?, text(1)?, text(2)?);
    }
    Ok(index)
}

/// Check support for legacy annotations before starting model work without
/// reading the potentially large message table a second time.
pub(super) fn labels(db: &Connection, id: &str, metadata: &str) -> Result<Projection, Error> {
    let mut index = Projection::new(metadata, id).map_err(|_| Error::Incompatible)?;
    for table in ["branches", "notes", "topics"] {
        let mut stmt = db.prepare_cached(&format!(
            "SELECT data FROM {table} WHERE chat=? ORDER BY position"
        ))?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            let raw = row.get_ref(0)?.as_str().map_err(|_| Error::Invalid)?;
            match table {
                "branches" => index.branch(raw)?,
                "notes" => index.note(raw)?,
                _ => index.topic(raw)?,
            }
        }
    }
    Ok(index)
}

fn summary(db: &Connection, id: &str, metadata: &str) -> Result<String, Error> {
    projection(db, id, metadata)?
        .finish()
        .map_err(|_| Error::Incompatible)
}

pub(super) fn refresh(db: &Connection, id: &str) -> Result<String, Error> {
    let metadata: String = db
        .query_row("SELECT metadata FROM chats WHERE id=?", [id], |row| {
            row.get(0)
        })
        .optional()?
        .ok_or(Error::Missing)?;
    summary(db, id, &metadata)
}

pub(super) fn apply(
    db: &Connection,
    data: &str,
    updated: i64,
    receipt: Option<&Job>,
) -> Result<(), Error> {
    if data.len() > MAX_BYTES {
        return Err(Error::Limit);
    }
    let doc: document::Parts = serde_json::from_str(data)?;
    let id = doc.id.as_str();
    if id.is_empty() || doc.turns.is_empty() {
        return Err(Error::Invalid);
    }
    if !db
        .prepare_cached("SELECT 1 FROM chats WHERE id=?")?
        .exists([id])?
    {
        return Err(Error::Missing);
    }
    if let Some(job) = receipt {
        let last = doc.turns.len() - 1;
        writer::validate_receipt(db, job, id, doc.turns.len(), last, doc.turns[last].get())?;
    }
    let metadata = document::metadata(db, data)?;
    for (table, items) in [
        ("turns", doc.turns),
        ("branches", doc.branches),
        ("notes", doc.notes),
        ("topics", doc.topics),
    ] {
        collection(db, id, table, items)?;
    }
    update(db, id, &metadata, updated)?;
    journal::prune(db, id)
}

pub(super) fn update(db: &Connection, id: &str, metadata: &str, updated: i64) -> Result<(), Error> {
    let summary = summary(db, id, metadata)?;
    if db.execute(
        "UPDATE chats SET updated=?1,metadata=?2,summary=?3 WHERE id=?4",
        params![updated, metadata, summary, id],
    )? != 1
    {
        return Err(Error::Missing);
    }
    Ok(())
}
