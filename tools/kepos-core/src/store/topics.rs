//! Project the exact inputs of reflection without answers, private notes,
//! branch quotes or execution traces. Re-read them under the writer lock so
//! unrelated edits can proceed while the model works.
use super::{
    Error, MAX_BYTES, Snapshot,
    records::{self, Budget},
    writer::{self, Rows},
};
use crate::library::topics::{self, Plan};
use rusqlite::Connection;
use serde_json::{Value, json};

fn input(db: &Connection, id: &str) -> Result<Value, Error> {
    if id.is_empty() {
        return Err(Error::Invalid);
    }
    if !db
        .prepare_cached("SELECT 1 FROM chats WHERE id=?")?
        .exists([id])?
    {
        return Err(Error::Missing);
    }
    let mut budget = Budget(MAX_BYTES);
    let mut base = json!({"id":id});
    for (name, limit, query) in [
        (
            "turns",
            200,
            "SELECT json_object('id',id,'branch',branch,'question',question)
              FROM turns WHERE chat=? ORDER BY position",
        ),
        (
            "branches",
            4096,
            "SELECT json_object('id',json_extract(data,'$.id'),
             'parent',json_extract(data,'$.parent'),'at',json_extract(data,'$.at'),
             'variant',data->'$.variant')
             FROM branches WHERE chat=? ORDER BY position",
        ),
        (
            "topics",
            12,
            "SELECT data FROM topics WHERE chat=? ORDER BY position",
        ),
    ] {
        let mut stmt = db.prepare_cached(query)?;
        let mut rows = stmt.query([id])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            if items.len() >= limit {
                return Err(Error::Limit);
            }
            items.push(records::parse(db, budget.text(row, 0)?)?);
        }
        base[name] = Value::Array(items);
    }
    Ok(base)
}

pub(super) fn read(db: &Connection, id: String) -> Result<Snapshot, Error> {
    let base = input(db, &id)?;
    let plan = topics::prepare(&base).map_err(|_| Error::Incompatible)?;
    let guard = if matches!(plan, Plan::Pending { .. }) {
        let metadata: String =
            db.query_row("SELECT metadata FROM chats WHERE id=?", [&id], |row| {
                row.get(0)
            })?;
        super::compact::labels(db, &id, &metadata)?;
        let snapshot = base.to_string();
        // Leave room for JSON escaping in both envelopes and for model output.
        if snapshot.len() > MAX_BYTES / 4 {
            return Err(Error::Limit);
        }
        Some(snapshot)
    } else {
        None
    };
    Ok(Snapshot::Reflection { id, guard, plan })
}

pub(super) fn publish(db: &Connection, id: &str, guard: &str, raw: &str) -> Result<(), Error> {
    let base = input(db, id)?;
    let current = serde_json::to_string(&base)?;
    if current != guard {
        return Err(Error::Stale);
    }
    let topics = topics::merge(&base, raw).map_err(|_| Error::Invalid)?;
    let length = topics.len();
    let changes = topics
        .into_iter()
        .enumerate()
        .filter(|(index, topic)| base["topics"][*index] != *topic)
        .map(|(index, topic)| (index, topic.to_string()))
        .collect();
    writer::save_rows(db, id, "topics", Rows { length, changes })
}
