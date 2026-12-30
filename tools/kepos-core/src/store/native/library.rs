//! Private web commands. Portable trees never expose raw database rows.
//! Destructive edits require an exact request shape and a fresh snapshot.
use super::{Error, Failure, Host, now, uuid};
use crate::{
    library::{transfer, tree::Operation},
    store::{
        Query, ShareView, Snapshot, browse, records,
        writer::{Change, Edit},
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Export {
    id: String,
    view: Option<ShareView>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    id: String,
    notes: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cut {
    branches: Vec<String>,
    questions: usize,
    snapshot: Vec<Preview>,
}

#[derive(Deserialize)]
struct Removal {
    id: String,
    branch: String,
    confirm: bool,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Review {
    revision: i64,
    archived: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    id: String,
    archived: bool,
    revision: i64,
}

fn idle(db: &rusqlite::Connection, id: &str) -> Result<(), Failure> {
    if db.query_row("SELECT EXISTS(SELECT 1 FROM owner_jobs
        WHERE chat=?1 AND coalesce(json_extract(data,'$.state'),'') NOT IN ('completed','cancelled','failed'))
        OR EXISTS(SELECT 1 FROM owner_receipts WHERE chat=?1 AND turn IS NULL)",[id],|r|r.get::<_,bool>(0))? {
        return Err(Failure::Busy)
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Action {
    Reviewed {
        expected: Review,
    },
    Note {
        note: String,
    },
    Branch {
        cut: Cut,
    },
    Turn {
        turn: String,
        notes: Vec<String>,
        last: bool,
    },
    Chat {},
}

impl Cut {
    fn checked(self, chat: &Value, branch: &str) -> Result<(String, Operation), Error> {
        let rows = |key: &str| chat[key].as_array().ok_or(Error::Invalid);
        let current = rows("branches")?
            .iter()
            .find(|r| r["id"] == branch)
            .ok_or(Error::Stale)?;
        let parent = current["folder"]
            .as_str()
            .or_else(|| current["parent"].as_str())
            .ok_or(Error::Invalid)?;
        let requested: HashSet<_> = self.branches.iter().map(String::as_str).collect();
        let mut turns = Vec::new();
        let mut counts = HashMap::new();
        for row in rows("turns")? {
            if requested.contains(row["branch"].as_str().ok_or(Error::Invalid)?) {
                let key = row["id"].as_str().ok_or(Error::Invalid)?;
                turns.push(key.to_owned());
                counts.insert(key, 0_usize);
            }
        }
        let mut notes = Vec::new();
        for row in rows("notes")? {
            if let Some(count) = counts.get_mut(row["at"].as_str().ok_or(Error::Invalid)?) {
                *count += 1;
                notes.push(row["id"].as_str().ok_or(Error::Invalid)?.to_owned());
            }
        }
        if self.questions != turns.len()
            || self.snapshot.len() != turns.len()
            || self
                .snapshot
                .iter()
                .zip(&turns)
                .any(|(s, t)| &s.id != t || counts.get(t.as_str()) != Some(&s.notes))
        {
            return Err(Error::Stale);
        }
        Ok((
            parent.to_owned(),
            Operation::Cut {
                branches: self.branches,
                turns,
                notes,
                confirm: true,
            },
        ))
    }
}

impl Host {
    /// Only the authenticated web transport supplies a portable tree.
    pub fn import_tree(&self, bytes: &[u8]) -> Result<Value, Failure> {
        if self.terminal {
            return Err(Error::Invalid.into());
        }
        let raw = std::str::from_utf8(bytes).map_err(|_| Error::Invalid)?;
        if let Some(result) = self.save_temporary(raw)? {
            return Ok(result);
        }
        let doc = transfer::parse(raw).map_err(|e| match e {
            transfer::Error::Limit => Error::Limit,
            _ => Error::Invalid,
        })?;
        let keys = |name: &str| {
            doc[name]
                .as_array()
                .ok_or(Error::Invalid)?
                .iter()
                .map(|_| uuid())
                .collect::<Result<Vec<_>, _>>()
        };
        let id = uuid()?;
        let ids = transfer::Ids {
            id: id.clone(),
            turns: keys("turns")?,
            branches: keys("branches")?,
        };
        self.writer.begin()?.commit(
            Some(Change::Import {
                data: raw.to_owned(),
                ids,
                updated: now()?,
            }),
            None,
        )?;
        Ok(json!({"id":id,"branch":"root"}))
    }

    pub(super) fn export_tree(&self, data: Value) -> Result<Value, Failure> {
        let Export { id, view } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let Snapshot::Export { document, .. } = self.reader.snapshot(Query::Export { id, view })?
        else {
            return Err(Error::Invalid.into());
        };
        Ok(document)
    }

    /// Change only the owner's filing flag, preserving chronology and all
    /// branches. Reject stale actions instead of toggling a second time.
    pub(super) fn archive(&self, data: Value) -> Result<Value, Failure> {
        let Archive {
            id,
            archived,
            revision,
        } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        if id.is_empty() {
            return Err(Error::Invalid.into());
        }
        let _slot = self.acquire_slot()?;
        let guard = self.writer.begin()?;
        let db = guard.journal();
        idle(db, &id)?;
        if db.execute(
            "UPDATE chats SET metadata=CASE WHEN ?3 THEN json_set(metadata,'$.archived',json('true'))
             ELSE json_remove(metadata,'$.archived') END
             WHERE id=?1 AND updated=?2 AND (json_extract(metadata,'$.archived') IS 1) != ?3",
            (&id, revision, archived),
        )? != 1 {
            return Err(Error::Stale.into());
        }
        guard.finish()?;
        Ok(json!({"archived":archived}))
    }

    pub(super) fn remove(&self, route: &str, data: Value) -> Result<Value, Failure> {
        let Removal {
            id,
            branch,
            confirm,
            action,
        } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        if !confirm
            || id.is_empty()
            || branch.is_empty()
            || (route == "/delete-turn") != matches!(action, Action::Turn { .. })
        {
            return Err(Error::Invalid.into());
        }
        let structural = !matches!(action, Action::Note { .. });
        let _slot = structural.then(|| self.acquire_slot()).transpose()?;
        let guard = self.writer.begin()?;
        let db = guard.journal();
        if structural {
            idle(db, &id)?;
        }
        if let Action::Reviewed { expected } = &action
            && !db
                .prepare(
                    "SELECT 1 FROM chats WHERE id=?1 AND updated=?2
                AND (json_extract(metadata,'$.archived') IS 1)=?3",
                )?
                .exists((&id, expected.revision, expected.archived))?
        {
            return Err(Error::Stale.into());
        }
        let deleted = matches!(action, Action::Turn { last: true, .. } | Action::Chat {});
        let (target, operation) = match action {
            Action::Chat {} | Action::Reviewed { .. } if branch == "root" => {
                guard.commit(Some(Change::Delete { id: id.clone() }), None)?;
                self.files.forget(&id);
                self.sets.forget(&id);
                if let Some(projects) = &self.projects {
                    projects.forget(&id)
                }
                return Ok(json!({"deleted":true}));
            }
            Action::Turn { turn, notes, last } => (
                branch.clone(),
                Operation::RemoveTurn {
                    turn,
                    notes,
                    last,
                    confirm,
                },
            ),
            Action::Note { note } if !note.is_empty() => {
                (branch.clone(), Operation::RemoveNote { note, confirm })
            }
            Action::Branch { cut } if branch != "root" => {
                cut.checked(&records::outline(db, &id)?, &branch)?
            }
            _ => return Err(Error::Invalid.into()),
        };
        let edit = Edit::Tree {
            branch,
            operation: Box::new(operation),
        };
        guard.commit(
            Some(Change::Edit {
                id: id.clone(),
                updated: now()?,
                edit,
            }),
            None,
        )?;
        if structural {
            self.files.forget(&id);
            self.sets.forget(&id);
        }
        if structural && let Some(projects) = &self.projects {
            projects.forget(&id)
        }
        if deleted {
            return Ok(json!({"deleted":true}));
        }
        Ok(self
            .reader
            .browse(browse::Request::Read { id, branch: target })?)
    }
}
