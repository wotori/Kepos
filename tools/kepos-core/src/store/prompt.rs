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
    include_quotes: bool,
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
    let mut stmt = db.prepare(if include_quotes {
        "SELECT data FROM branches WHERE chat=? ORDER BY position"
    } else {
        "SELECT json_object('id',json_extract(data,'$.id'),'parent',json_extract(data,'$.parent'),
         'at',json_extract(data,'$.at')) FROM branches WHERE chat=? ORDER BY position"
    })?;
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

/// Resume only after explicit confirmation. Read identities without loading answers.
#[cfg(all(feature = "local-http", any(target_os = "linux", target_os = "macos")))]
pub(super) fn current_path(db: &Connection, id: &str, branch: &str) -> Result<Vec<String>, Error> {
    if id.is_empty() && branch == "root" {
        return Ok(vec![]);
    }
    let (chat, _) = topology(db, id, &mut Budget(MAX_BYTES), false)?;
    tree::path(&chat, branch)
        .map_err(|_| Error::Stale)?
        .into_iter()
        .map(|i| {
            chat["turns"][i]["id"]
                .as_str()
                .map(String::from)
                .ok_or(Error::Incompatible)
        })
        .collect()
}

/// Verify all inherited turn identities under the journal's write lock.
/// A sibling can grow without invalidating the path a client is looking at.
pub(super) fn matches_path(
    db: &Connection,
    id: &str,
    branch: &str,
    expected: &[String],
) -> Result<bool, Error> {
    if id.is_empty() {
        return Ok(branch == "root" && expected.is_empty());
    }
    if !db
        .prepare_cached("SELECT 1 FROM chats WHERE id=?")?
        .exists([id])?
    {
        return Ok(false);
    }
    let (chat, _) = topology(db, id, &mut Budget(MAX_BYTES), false)?;
    let Ok(path) = tree::path(&chat, branch) else {
        return Ok(false);
    };
    Ok(same_path(&chat, &path, expected))
}

fn same_path(chat: &Value, path: &[usize], expected: &[String]) -> bool {
    path.len() == expected.len()
        && path
            .iter()
            .zip(expected)
            .all(|(&i, key)| chat["turns"][i]["id"] == key.as_str())
}

pub(super) fn read(
    db: &Connection,
    id: String,
    branch: String,
    recall: bool,
    expected: Option<&[String]>,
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
    let (mut chat, mut text) = topology(db, &id, &mut budget, true)?;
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
    // Cover even ancestors outside the recall window. Never admit a
    // different history between a scheduler's earlier probe and inference.
    if expected.is_some_and(|ids| !same_path(&chat, path, ids)) {
        return Err(Error::Branch);
    }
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

pub(super) fn compose(
    db: &Connection,
    id: String,
    branch: String,
    question: &str,
    recall: bool,
    expected: Option<&[String]>,
) -> Result<Snapshot, Error> {
    let Snapshot::Prompt {
        mut chat,
        branch,
        selection,
    } = read(db, id, branch, recall, expected)?
    else {
        return Err(Error::Invalid);
    };
    let prepared =
        crate::library::conversation::compile(&chat, &branch, question, recall, &selection)
            .map_err(|_| Error::Invalid)?;
    // Keep recent raw questions for the host's independent quote check.
    // Transmit large answers once and earlier text only as eligible hints.
    for turn in chat["turns"].as_array_mut().ok_or(Error::Invalid)? {
        let fields = turn.as_object_mut().ok_or(Error::Invalid)?;
        if fields.remove("answer").is_none() {
            fields.remove("question");
        }
    }
    Ok(Snapshot::Composed {
        chat,
        branch,
        selection,
        prepared: Box::new(prepared),
    })
}
