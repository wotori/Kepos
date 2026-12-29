//! Read projections of the existing Kepos schema within the caller's snapshot.
//! JSON objects stay open to extension: reading a chat must preserve metadata,
//! per-turn fields and annotations unknown to this version of the core.

use super::{Error, MAX_BYTES};
use rusqlite::{Connection, Row};
use serde_json::{Value, json};

const COLLECTIONS: [(&str, &str); 4] = [
    (
        "turns",
        "SELECT data FROM turns WHERE chat=?1 ORDER BY position",
    ),
    (
        "branches",
        "SELECT data FROM branches WHERE chat=?1 ORDER BY position",
    ),
    (
        "notes",
        "SELECT data FROM notes WHERE chat=?1 ORDER BY position",
    ),
    (
        "topics",
        "SELECT data FROM topics WHERE chat=?1 ORDER BY position",
    ),
];

const SEARCH: &str = "
    SELECT t.chat AS id, t.id AS turn, t.branch AS branch,
           CASE WHEN instr(highlight(messages,0,char(1),char(2)),char(1))>0
                THEN 'question' ELSE 'answer' END AS side,
           substr(snippet(messages,-1,'','','…',12),1,360) AS snippet
    FROM messages JOIN turns t ON t.rowid=messages.rowid
    WHERE messages MATCH ?1 ORDER BY rank LIMIT 100";

/// Charge the raw UTF-8 bytes across every query in a response before copying
/// or parsing the selected text. Do not truncate a large turn at a frame edge.
pub(super) struct Budget(pub(super) usize);

impl Budget {
    pub(super) fn text<'row>(
        &mut self,
        row: &'row Row<'_>,
        column: usize,
    ) -> Result<&'row str, Error> {
        let text = row
            .get_ref(column)?
            .as_str()
            .map_err(|_| Error::Incompatible)?;
        self.0 = self.0.checked_sub(text.len()).ok_or(Error::Limit)?;
        Ok(text)
    }
}

/// Never reinterpret an extension as serde_json's private raw_value marker.
/// Check decoded keys only for possible matches, including escaped keys.
/// Isolated UTF-16 surrogates also require the compatibility reader.
pub(super) fn parse(db: &Connection, raw: &str) -> Result<Value, Error> {
    if (raw.contains("$serde_json::private::RawValue")
        || raw.contains("\\u0024")
        || (raw.contains('$') && raw.contains("\\u")))
        && db
            .prepare_cached(
                "SELECT 1 FROM json_tree(?) WHERE key='$serde_json::private::RawValue' LIMIT 1",
            )?
            .exists([raw])?
    {
        return Err(Error::Incompatible);
    }
    Ok(serde_json::from_str(raw)?)
}

/// Reassemble a full document in stored collection order. An explicit empty
/// topics array lives in metadata, while an unreflected chat has no such key.
pub(super) fn load(db: &Connection, id: &str) -> Result<Value, Error> {
    read(db, id, false)
}

/// Editing a tree only needs the question for generated titles. Never
/// materialize answers, model traces or attachments in the edit engine.
pub(super) fn outline(db: &Connection, id: &str) -> Result<Value, Error> {
    read(db, id, true)
}

fn read(db: &Connection, id: &str, outline: bool) -> Result<Value, Error> {
    let mut budget = Budget(MAX_BYTES);
    let mut chat = {
        let mut get = db.prepare("SELECT metadata FROM chats WHERE id=?1")?;
        let mut rows = get.query([id])?;
        parse(db, budget.text(rows.next()?.ok_or(Error::Missing)?, 0)?)?
    };
    let metadata = chat.as_object_mut().ok_or(Error::Invalid)?;
    for (key, sql) in COLLECTIONS {
        let sql = if outline && key == "turns" {
            "SELECT json_object('id',id,'branch',branch,'question',question)
             FROM turns WHERE chat=?1 ORDER BY position"
        } else {
            sql
        };
        let mut statement = db.prepare(sql)?;
        let mut rows = statement.query([id])?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            items.push(parse(db, budget.text(row, 0)?)?);
        }
        if key != "topics" || !items.is_empty() || metadata.get(key).is_some_and(Value::is_array) {
            metadata.insert(key.to_owned(), Value::Array(items));
        }
    }
    Ok(chat)
}

/// Read the cached navigation projections and project catalog together.
/// The index never fetches turns or private conversation metadata.
pub(super) fn index(db: &Connection) -> Result<(Vec<Value>, Vec<Value>), Error> {
    let mut budget = Budget(MAX_BYTES);
    let mut chats = Vec::new();
    let mut all = db.prepare("SELECT summary FROM chats ORDER BY updated DESC, rowid DESC")?;
    let mut rows = all.query([])?;
    while let Some(row) = rows.next()? {
        chats.push(parse(db, budget.text(row, 0)?)?);
    }

    // Older owner builds can show conversations even with a damaged
    // project catalogue. Let the host supply its projectError projection.
    let projects = projects(db, &mut budget).map_err(|e| match e {
        Error::Limit => e,
        _ => Error::Incompatible,
    })?;
    Ok((chats, projects))
}

fn projects(db: &Connection, budget: &mut Budget) -> Result<Vec<Value>, Error> {
    let mut projects = Vec::new();
    let mut catalog = db.prepare("SELECT id,name FROM projects ORDER BY position")?;
    let mut rows = catalog.query([])?;
    while let Some(row) = rows.next()? {
        projects.push(json!({
            "id": budget.text(row, 0)?,
            "name": budget.text(row, 1)?,
        }));
    }
    Ok(projects)
}

/// The host splits a query into Unicode words. Quote each FTS5 phrase
/// independently, with the prefix operator outside the closing quote.
pub(super) fn search(db: &Connection, words: &[String]) -> Result<Vec<Value>, Error> {
    const QUERY_UNITS: usize = 200;
    if words.is_empty() {
        return Ok(Vec::new());
    }
    // A JS query contains at least one separator between consecutive words.
    let mut remaining = QUERY_UNITS
        .checked_sub(words.len() - 1)
        .ok_or(Error::Invalid)?;
    let mut expression = String::new();
    for word in words {
        let units = word.encode_utf16().take(remaining + 1).count();
        if units == 0 || units > remaining || word.contains('\0') {
            return Err(Error::Invalid);
        }
        remaining -= units;
        if !expression.is_empty() {
            expression.push_str(" AND ");
        }
        expression.push('"');
        expression.push_str(&word.replace('"', "\"\""));
        expression.push_str("\"*");
    }

    let mut budget = Budget(MAX_BYTES);
    let mut matches = Vec::new();
    let mut find = db.prepare(SEARCH)?;
    let mut rows = find.query([expression])?;
    while let Some(row) = rows.next()? {
        matches.push(json!({
            "id": budget.text(row, 0)?,
            "turn": budget.text(row, 1)?,
            "branch": budget.text(row, 2)?,
            "side": budget.text(row, 3)?,
            "snippet": budget.text(row, 4)?,
        }));
    }
    Ok(matches)
}
