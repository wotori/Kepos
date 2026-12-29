//! Prompt projection over one read transaction. Indexes provide the ordered
//! topology before we inspect any message text. Only selected recent pairs
//! and optional short earlier questions leave the private reader.
use super::{Error, MAX_BYTES, Snapshot, records::Budget};
use crate::{
    library::tree,
    lineage::{MAX_FORKS, MAX_TURNS, Selection},
};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct Fork {
    id: String,
    parent: String,
    at: String,
    variant: Option<bool>,
    quote: Option<String>,
}

fn topology(
    db: &Connection,
    id: &str,
    budget: &mut Budget,
) -> Result<(Value, HashMap<String, String>), Error> {
    // Both indexes include the stable SQLite rowid. Looking up the virtual
    // columns from the table would parse every answer even on a short fork.
    let mut ids = HashMap::new();
    let mut stmt = db.prepare("SELECT rowid,id FROM turns INDEXED BY by_turn WHERE chat=?")?;
    let mut rows = stmt.query([id])?;
    while let Some(row) = rows.next()? {
        if ids.len() >= MAX_TURNS {
            return Err(Error::Limit);
        }
        ids.insert(row.get::<_, i64>(0)?, budget.text(row, 1)?.to_owned());
    }
    let mut turns = Vec::with_capacity(ids.len());
    let mut stmt=db.prepare("SELECT rowid,branch,position FROM turns INDEXED BY by_branch WHERE chat=? ORDER BY position")?;
    let mut rows = stmt.query([id])?;
    while let Some(row) = rows.next()? {
        if row.get::<_, usize>(2)? != turns.len() {
            return Err(Error::Invalid);
        }
        let key = ids.remove(&row.get::<_, i64>(0)?).ok_or(Error::Invalid)?;
        turns.push(json!({"id":key,"branch":budget.text(row,1)?}));
    }
    if !ids.is_empty() || turns.is_empty() {
        return Err(Error::Invalid);
    }
    let mut quotes = HashMap::new();
    let mut branches = Vec::new();
    let mut stmt = db.prepare("SELECT data FROM branches WHERE chat=? ORDER BY position")?;
    let mut rows = stmt.query([id])?;
    while let Some(row) = rows.next()? {
        if branches.len() >= MAX_FORKS {
            return Err(Error::Limit);
        }
        let b: Fork = serde_json::from_str(budget.text(row, 0)?)?;
        branches.push(
            json!({"id":b.id,"parent":b.parent,"at":b.at,"variant":b.variant.unwrap_or(false)}),
        );
        if let Some(quote) = b.quote {
            quotes.insert(b.id, quote);
        }
    }
    Ok((json!({"id":id,"turns":turns,"branches":branches}), quotes))
}

pub(super) fn read(
    db: &Connection,
    id: String,
    branch: String,
    recall: bool,
) -> Result<Snapshot, Error> {
    if id.is_empty() || branch.is_empty() {
        return Err(Error::Invalid);
    }
    let same = db
        .query_row(
            "SELECT json_extract(metadata,'$.id') IS ?1 FROM chats WHERE id=?1",
            [&id],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    if !same {
        return Err(Error::Invalid);
    }
    let mut budget = Budget(MAX_BYTES);
    let (mut chat, mut text) = topology(db, &id, &mut budget)?;
    let selection = tree::selection(&chat, &branch).map_err(|e| match e {
        tree::Error::Branch => Error::Branch,
        _ => Error::Incompatible,
    })?;
    let Selection::Selected {
        path,
        start,
        quotes,
    } = &selection
    else {
        return Err(Error::Invalid);
    };
    let mut messages = db.prepare(
        "SELECT question,CASE WHEN ?3 THEN answer END,
         json_extract(data,'$.execution.mode') IS 'agent'
         FROM turns WHERE chat=?1 AND position=?2",
    )?;
    let mut needed = HashSet::new();
    for (i, &pos) in path.iter().enumerate() {
        let recent = i >= *start;
        if !recent && !recall {
            continue;
        }
        let turn = &mut chat["turns"][pos];
        let mut rows = messages.query((&id, pos, recent))?;
        let row = rows.next()?.ok_or(Error::Invalid)?;
        let agent = row.get::<_, bool>(2)?;
        if !recent && agent {
            continue;
        }
        let question = budget.text(row, 0)?;
        if !recent && question.encode_utf16().count() > 240 {
            continue;
        }
        turn["question"] = question.into();
        if recent {
            turn["answer"] = budget.text(row, 1)?.into();
            // The token budget can evict a recent pair later. It must still
            // obey the recall exclusion for earlier agent requests.
            if agent {
                turn["execution"] = json!({"mode":"agent"});
            }
            if quotes[i - start] {
                needed.insert(turn["branch"].as_str().ok_or(Error::Invalid)?.to_owned());
            }
        }
    }
    if quotes.last() == Some(&true) {
        needed.insert(branch.clone());
    }
    for b in chat["branches"].as_array_mut().ok_or(Error::Invalid)? {
        let key = b["id"].as_str().ok_or(Error::Invalid)?;
        if needed.contains(key) {
            b["quote"] = text.remove(key).ok_or(Error::Incompatible)?.into();
        }
    }
    Ok(Snapshot::Prompt {
        chat,
        branch,
        selection,
    })
}
