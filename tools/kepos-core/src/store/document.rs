//! Convert a normalized conversation to an ordered SQLite delta under the
//! writer lock. Borrow raw JSON slices: changing a note must not reserialize
//! an answer, round extension numbers or unnecessarily rebuild FTS postings.
use super::{
    Error, MAX_BYTES,
    writer::{Chat, Rows},
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
pub(super) struct Parts<'a> {
    pub id: String,
    #[serde(borrow)]
    pub turns: Vec<&'a RawValue>,
    #[serde(borrow)]
    pub branches: Vec<&'a RawValue>,
    #[serde(borrow)]
    pub notes: Vec<&'a RawValue>,
    #[serde(default, borrow)]
    pub topics: Vec<&'a RawValue>,
}

pub(super) fn summary(data: &str) -> Result<String, Error> {
    let index = crate::library::index_chat(data).map_err(|_| Error::Incompatible)?;
    Ok(serde_json::to_string(&index)?)
}

fn delta(db: &Connection, id: &str, table: &str, items: Vec<&RawValue>) -> Result<Rows, Error> {
    let mut query = db.prepare_cached(&format!(
        "SELECT position,data FROM {table} WHERE chat=? ORDER BY position"
    ))?;
    let mut cursor = query.query([id])?;
    let length = items.len();
    let mut changes = Vec::new();
    for (pos, item) in items.into_iter().enumerate() {
        let value = item.get();
        if let Some(row) = cursor.next()? {
            if row.get::<_, usize>(0)? != pos {
                return Err(Error::Invalid);
            }
            if (table == "turns" && value == "null")
                || row.get_ref(1)?.as_str().map_err(|_| Error::Invalid)? == value
            {
                continue;
            }
        }
        changes.push((pos, value.to_owned()));
    }
    Ok(Rows { length, changes })
}

// A null in a writer document (never in a stored or exported tree) keeps
// the locked turn at that position. Fetch only its index fields. Neither
// the client nor a placeholder gets to override the branch, ID or question.
fn projection(
    db: &Connection,
    parts: &Parts<'_>,
    data: &str,
    insert: bool,
) -> Result<String, Error> {
    if !parts.turns.iter().any(|item| item.get() == "null") {
        return summary(data);
    }
    if insert {
        return Err(Error::Invalid);
    }
    let mut index: Value = serde_json::from_str(data)?;
    let mut get =
        db.prepare_cached("SELECT id,branch,question FROM turns WHERE chat=?1 AND position=?2")?;
    for (pos, turn) in index["turns"]
        .as_array_mut()
        .ok_or(Error::Invalid)?
        .iter_mut()
        .enumerate()
    {
        if turn.is_null() {
            *turn = get.query_row((&parts.id, pos), |r| {
                Ok(json!({
                    "id":r.get::<_,String>(0)?,
                    "branch":r.get::<_,String>(1)?,
                    "question":r.get::<_,String>(2)?
                }))
            })?;
        }
    }
    summary(&index.to_string())
}

pub(super) fn prepare(
    db: &Connection,
    data: &str,
    insert: bool,
    updated: i64,
) -> Result<Chat, Error> {
    if data.len() > MAX_BYTES {
        return Err(Error::Limit);
    }
    let parts: Parts = serde_json::from_str(data)?;
    let summary = projection(db, &parts, data, insert)?;
    let id = parts.id;
    let metadata = metadata(db, data)?;
    Ok(Chat {
        summary,
        turns: delta(db, &id, "turns", parts.turns)?,
        branches: delta(db, &id, "branches", parts.branches)?,
        notes: delta(db, &id, "notes", parts.notes)?,
        topics: delta(db, &id, "topics", parts.topics)?,
        id,
        insert,
        updated,
        metadata,
    })
}

pub(super) fn metadata(db: &Connection, data: &str) -> Result<String, Error> {
    Ok(db.query_row(
        "SELECT CASE WHEN json_array_length(?1,'$.topics')=0
           THEN json_remove(?1,'$.turns','$.branches','$.notes')
           ELSE json_remove(?1,'$.turns','$.branches','$.notes','$.topics') END",
        [data],
        |row| row.get(0),
    )?)
}
