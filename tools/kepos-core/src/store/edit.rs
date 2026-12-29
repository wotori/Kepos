//! Small, typed edits on a locked conversation. The caller supplies the
//! intended target and value. Opaque message contents never leave SQLite.
use super::{Error, compact, records, select_branch, writer::space};
use crate::library::tree::{self, Operation, Outcome};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::json;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Edit {
    AutoTitle {
        request: Box<crate::library::title::Request>,
        raw: String,
    },
    Reflect {
        guard: String,
        raw: String,
    },
    Directions {
        branch: String,
        goals: Vec<String>,
        areas: Vec<String>,
    },
    ResetDirections {
        branch: String,
    },
    /// Only the bounded excerpt used for extraction may cross this channel.
    Ideas {
        turn: String,
        source: String,
        raw: String,
    },
    Tree {
        branch: String,
        operation: Box<Operation>,
    },
    Rename {
        branch: String,
        title: String,
    },
    /// An empty project removes the label without moving or deleting a chat.
    Project {
        project: String,
    },
    Insight {
        branch: String,
        note: String,
        enabled: bool,
    },
}

// Only ancestry and turn IDs participate in authorization. The anchor must
// be visible in the selected branch, including its inherited prefix.
fn visible(db: &Connection, id: &str, branch: &str, anchor: Option<&str>) -> Result<(), Error> {
    let mut turns =
        db.prepare_cached("SELECT id,branch FROM turns WHERE chat=? ORDER BY position")?;
    let turns = turns
        .query_map([id], |row| {
            Ok(json!({
                "id":row.get::<_,String>(0)?,"branch":row.get::<_,String>(1)?
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut branches = db.prepare_cached(
        "SELECT json_extract(data,'$.id'),json_extract(data,'$.parent'),
        json_extract(data,'$.at') FROM branches WHERE chat=? ORDER BY position",
    )?;
    let branches = branches
        .query_map([id], |row| {
            Ok(json!({
                "id":row.get::<_,String>(0)?,
                "parent":row.get::<_,String>(1)?,
                "at":row.get::<_,String>(2)?
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let tree = json!({"turns":turns,"branches":branches});
    let path = select_branch(&tree, branch)?;
    if let Some(at) = anchor
        && !path.iter().any(|&pos| tree["turns"][pos]["id"] == at)
    {
        return Err(Error::Branch);
    }
    Ok(())
}

pub(super) fn apply(db: &Connection, id: &str, updated: i64, edit: Edit) -> Result<(), Error> {
    if id.is_empty() {
        return Err(Error::Invalid);
    }
    let mut metadata: String = db
        .query_row("SELECT metadata FROM chats WHERE id=?", [id], |r| r.get(0))
        .optional()?
        .ok_or(Error::Missing)?;
    match edit {
        Edit::AutoTitle { request, raw } => {
            metadata = super::title::publish(db, id, &metadata, &request, &raw)?;
        }
        Edit::Reflect { guard, raw } => {
            super::topics::publish(db, id, &guard, &raw)?;
            // A legacy explicit empty array lives on the chat until the
            // first successful partition creates real topic rows.
            metadata = db.query_row("SELECT json_remove(?,'$.topics')", [&metadata], |r| {
                r.get(0)
            })?;
        }
        Edit::Directions {
            branch,
            goals,
            areas,
        } => {
            visible(db, id, &branch, None)?;
            let value =
                crate::library::topics::directions(&goals, &areas).map_err(|_| Error::Invalid)?;
            metadata = db.query_row(
                "SELECT json_set(?,'$.directions',json(?))",
                (&metadata, value.to_string()),
                |r| r.get(0),
            )?;
        }
        Edit::ResetDirections { branch } => {
            visible(db, id, &branch, None)?;
            metadata = db.query_row("SELECT json_remove(?,'$.directions')", [&metadata], |r| {
                r.get(0)
            })?;
        }
        Edit::Ideas { turn, source, raw } => {
            use crate::library::ideas;
            if turn.is_empty() {
                return Err(Error::Invalid);
            }
            let (rowid, answer, already): (i64, String, bool) = db
                .query_row(
                    "SELECT rowid,answer,json_type(data,'$.ideas') IS 'array'
                 FROM turns WHERE chat=?1 AND id=?2 ORDER BY position LIMIT 1",
                    (id, &turn),
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            if already || ideas::excerpt(&answer) != source {
                return Err(Error::Invalid);
            }
            let verified = ideas::parse(&raw, &answer).map_err(|_| Error::Invalid)?;
            // Neither search nor the library summary depends on model ideas.
            if db.execute(
                "UPDATE turns SET data=json_set(data,'$.ideas',json(?)) WHERE rowid=?",
                (serde_json::to_string(&verified)?, rowid),
            )? != 1
                || db.execute("UPDATE chats SET updated=? WHERE id=?", (updated, id))? != 1
            {
                return Err(Error::Missing);
            }
            return Ok(());
        }
        Edit::Tree { branch, operation } => {
            return apply_tree(db, id, updated, &branch, *operation);
        }
        Edit::Rename { branch, title } => {
            if title.encode_utf16().count() > 100 || title.trim_matches(space).is_empty() {
                return Err(Error::Invalid);
            }
            let title = title.trim_matches(space);
            visible(db, id, &branch, None)?;
            if branch == "root" {
                metadata = db.query_row(
                    "SELECT json_set(?1,'$.title',?2,'$.titleMode','manual')",
                    (&metadata, title),
                    |r| r.get(0),
                )?;
            } else if db.execute(
                "UPDATE branches SET data=json_set(data,'$.title',?3,'$.titleMode','manual')
                WHERE chat=?1 AND json_extract(data,'$.id')=?2",
                (id, branch, title),
            )? != 1
            {
                return Err(Error::Branch);
            }
        }
        Edit::Project { project } => {
            metadata = if project.is_empty() {
                db.query_row("SELECT json_remove(?,'$.project')", [&metadata], |r| {
                    r.get(0)
                })?
            } else {
                db.query_row(
                    "SELECT json_set(?1,'$.project',id) FROM projects WHERE id=?2",
                    (&metadata, project),
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?
            };
        }
        Edit::Insight {
            branch,
            note,
            enabled,
        } => {
            if note.is_empty() {
                return Err(Error::Invalid);
            }
            let at: String = db
                .query_row(
                    "SELECT json_extract(data,'$.at') FROM notes
                     WHERE chat=?1 AND json_extract(data,'$.id')=?2",
                    (id, &note),
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            visible(db, id, &branch, Some(&at))?;
            let count = db.execute(
                "UPDATE notes SET data=CASE
                WHEN ?3=0 THEN json_remove(data,'$.insight','$.insightAt')
                WHEN json_extract(data,'$.insightAt') IS NULL THEN json_set(data,'$.insight',json('true'),'$.insightAt',?4)
                ELSE json_set(data,'$.insight',json('true')) END
                WHERE chat=?1 AND json_extract(data,'$.id')=?2",
                params![id,note,enabled,updated]
            )?;
            if count != 1 {
                return Err(Error::Invalid);
            }
        }
    }
    compact::update(db, id, &metadata, updated)
}

// Convert the edited outline back to a compact change. A turn is only ever
// retained or removed. It must never be written back without its answer.
fn apply_tree(
    db: &Connection,
    id: &str,
    updated: i64,
    branch: &str,
    operation: Operation,
) -> Result<(), Error> {
    let original = records::outline(db, id)?;
    if original["id"].as_str() != Some(id) {
        return Err(Error::Invalid);
    }
    let result =
        tree::apply(original.clone(), branch, operation, updated).map_err(|e| match e {
            tree::Error::Branch | tree::Error::Anchor => Error::Branch,
            tree::Error::Stale | tree::Error::Anchored => Error::Stale,
            tree::Error::Limit => Error::Limit,
            _ => Error::Invalid,
        })?;
    let Outcome::Updated { mut chat, .. } = result else {
        if db.execute("DELETE FROM chats WHERE id=?", [id])? != 1 {
            return Err(Error::Missing);
        }
        return Ok(());
    };
    for key in ["turns", "branches", "notes", "topics"] {
        let Some(items) = chat.get_mut(key).and_then(|v| v.as_array_mut()) else {
            continue;
        };
        let source = original[key].as_array().ok_or(Error::Invalid)?;
        let mut start = 0;
        for (pos, item) in items.iter_mut().enumerate() {
            let index = source[start..]
                .iter()
                .position(|v| v == item)
                .map(|p| start + p);
            if let Some(i) = index.filter(|i| *i >= pos) {
                *item = i.into();
                start = i + 1;
            } else if key == "turns" {
                return Err(Error::Invalid);
            }
        }
    }
    compact::apply(db, &chat.to_string(), updated, None)
}
