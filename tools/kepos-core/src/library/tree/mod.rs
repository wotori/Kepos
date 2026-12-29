//! Deterministic edits for a normalized Kepos conversation. An embedding
//! host supplies fresh IDs and the clock. Paths depend only on topology.
//! A rejected operation never publishes a partial tree.
mod notes;
pub(super) use notes::previous as marker;
mod prune;

use crate::lineage::{self, Fork, Selection, Tree};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Branch,
    Anchor,
    Anchored,
    Stale,
    Limit,
}

fn field<'a>(item: &'a Value, key: &str) -> Result<&'a str, Error> {
    item[key].as_str().ok_or(Error::Invalid)
}

pub fn path(chat: &Value, name: &str) -> Result<Vec<usize>, Error> {
    match selection(chat, name)? {
        Selection::Selected { path, .. } => Ok(path),
        Selection::InvalidTree {} => Err(Error::Invalid),
    }
}

/// Resolve the complete ancestry and the recent prompt window in the
/// caller's collection order. No question or answer text is required.
pub fn selection(chat: &Value, name: &str) -> Result<Selection, Error> {
    match lineage::select(topology(chat, name)?) {
        selected @ Selection::Selected { .. } => Ok(selected),
        Selection::InvalidTree {} => Err(Error::Invalid),
    }
}

pub(super) fn topology(chat: &Value, name: &str) -> Result<Tree, Error> {
    resolve(chat, name, false)
}

/// Public maps omit parent identifiers. An anchor belongs to the branch
/// that authored the turn, even if a nested fork was created from its view.
pub(crate) fn graph_topology(graph: &Value) -> Result<Tree, Error> {
    resolve(graph, "root", true)
}

fn resolve(chat: &Value, name: &str, from_anchor: bool) -> Result<Tree, Error> {
    let turns = chat["turns"].as_array().ok_or(Error::Invalid)?;
    let branches = chat["branches"].as_array().ok_or(Error::Invalid)?;
    let mut ids = HashMap::from([("root", 0)]);
    for (i, b) in branches.iter().enumerate() {
        if ids.insert(field(b, "id")?, i + 1).is_some() {
            return Err(Error::Invalid);
        }
    }
    let branch = *ids.get(name).ok_or(Error::Branch)?;
    let owner = |item: &Value, key: &str| ids.get(field(item, key)?).copied().ok_or(Error::Invalid);
    let mut positions = HashMap::new();
    let mut owners = Vec::with_capacity(turns.len());
    for (i, t) in turns.iter().enumerate() {
        if positions.insert(field(t, "id")?, i).is_some() {
            return Err(Error::Invalid);
        }
        owners.push(owner(t, "branch")?);
    }
    let mut forks = Vec::with_capacity(branches.len());
    for b in branches {
        let at = *positions.get(field(b, "at")?).ok_or(Error::Invalid)?;
        forks.push(Fork {
            parent: if from_anchor {
                owners[at]
            } else {
                owner(b, "parent")?
            },
            at,
            variant: b["variant"] == true,
        });
    }
    Ok(Tree {
        branch,
        forks,
        turns: owners,
    })
}

/// Validate the visible ancestry captured before inference against a fresh
/// snapshot. A concurrent change on another branch is harmless unless it
/// fills the tree. Call before authorizing any irreversible side effect.
pub fn check_append(
    chat: &Value,
    branch: &str,
    expected: &[String],
    next: &str,
) -> Result<(), Error> {
    let turns = list(chat, "turns")?;
    if turns.len() >= 200 {
        return Err(Error::Limit);
    }
    unique(turns, next)?;
    let visible = path(chat, branch)?;
    if visible.len() != expected.len()
        || visible
            .iter()
            .zip(expected)
            .any(|(&i, id)| turns[i]["id"] != id.as_str())
    {
        return Err(Error::Stale);
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Anchor {
    pub at: String,
    pub side: String,
    pub start: usize,
    pub quote: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    Fork {
        id: String,
        anchor: Anchor,
        title: Option<String>,
        question: Option<String>,
        #[serde(default)]
        variant: bool,
    },
    AddNote {
        id: String,
        anchor: Anchor,
        #[serde(default)]
        parent: String,
        text: String,
        marker: Option<String>,
        insight: Option<bool>,
    },
    UpdateNote {
        note: String,
        text: String,
        marker: Option<String>,
        insight: Option<bool>,
    },
    Underline {
        note: String,
        enabled: bool,
    },
    RemoveNote {
        note: String,
        confirm: bool,
    },
    Cut {
        branches: Vec<String>,
        turns: Vec<String>,
        notes: Vec<String>,
        confirm: bool,
    },
    RemoveTurn {
        turn: String,
        notes: Vec<String>,
        last: bool,
        confirm: bool,
    },
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Updated { chat: Value, branch: String },
    Deleted,
}

fn text(input: &str, limit: usize) -> Result<&str, Error> {
    let value = input.trim_matches(|c: char| c == '\u{feff}' || c.is_whitespace() && c != '\u{85}');
    if value.is_empty() || input.encode_utf16().count() > limit {
        return Err(Error::Invalid);
    }
    Ok(value)
}

fn list<'a>(chat: &'a Value, key: &str) -> Result<&'a [Value], Error> {
    chat[key]
        .as_array()
        .map(Vec::as_slice)
        .ok_or(Error::Invalid)
}

fn rows<'a>(chat: &'a mut Value, key: &str) -> Result<&'a mut Vec<Value>, Error> {
    chat.get_mut(key)
        .and_then(Value::as_array_mut)
        .ok_or(Error::Invalid)
}

fn unique(items: &[Value], id: &str) -> Result<(), Error> {
    if id.is_empty() || items.iter().any(|r| r["id"] == id) {
        return Err(Error::Invalid);
    }
    Ok(())
}

impl Anchor {
    fn resolve(&self, chat: &Value, path: &[usize]) -> Result<(Value, usize), Error> {
        if !matches!(self.side.as_str(), "question" | "answer") || self.start > 500_000 {
            return Err(Error::Anchor);
        }
        let pos = path
            .iter()
            .copied()
            .find(|&p| chat["turns"][p]["id"] == self.at)
            .ok_or(Error::Anchor)?;
        Ok((
            json!({"at":self.at,"side":self.side,"start":self.start,"quote":text(&self.quote,2000)?}),
            pos,
        ))
    }
}

/// Apply a single operation to an owned snapshot. No provider, storage or UI
/// is required. The resulting branch is the one the caller should display.
pub fn apply(
    mut chat: Value,
    branch: &str,
    operation: Operation,
    updated: i64,
) -> Result<Outcome, Error> {
    let path = path(&chat, branch)?;
    if list(&chat, "turns")?.is_empty() {
        return Err(Error::Invalid);
    }
    let mut ids = HashSet::new();
    for note in list(&chat, "notes")? {
        if !ids.insert(field(note, "id")?) {
            return Err(Error::Invalid);
        }
    }
    let mut target = branch.to_owned();
    match operation {
        Operation::Fork {
            id,
            anchor,
            title,
            question,
            variant,
        } => {
            let branches = list(&chat, "branches")?;
            if branches.len() >= 200 {
                return Err(Error::Limit);
            }
            if id == "root" {
                return Err(Error::Invalid);
            }
            unique(branches, &id)?;
            let (mut fork, pos) = anchor.resolve(&chat, &path)?;
            let origin = &chat["turns"][pos];
            let owner = field(origin, "branch")?;
            let prompt = question.as_deref().map(|q| text(q, 8000)).transpose()?;
            if variant {
                if anchor.side != "answer"
                    || owner != branch
                    || path.last() != Some(&pos)
                    || prompt.is_none()
                {
                    return Err(Error::Stale);
                }
                fork["variant"] = true.into();
            }
            let quote = field(&fork, "quote")?;
            let (name, mode) = match title {
                Some(t) => (text(&t, 100)?.to_owned(), "manual"),
                None => (
                    super::short_title(prompt.unwrap_or(quote), quote, field(origin, "question")?),
                    "auto",
                ),
            };
            fork["id"] = id.clone().into();
            fork["parent"] = owner.into();
            fork["title"] = name.into();
            fork["titleMode"] = mode.into();
            if owner != branch {
                fork["folder"] = branch.into();
            }
            rows(&mut chat, "branches")?.push(fork);
            target = id;
        }
        Operation::Cut {
            branches,
            turns,
            notes,
            confirm: true,
        } => {
            target = prune::cut(&mut chat, branch, &branches, &turns, &notes)?;
        }
        Operation::RemoveTurn {
            turn,
            notes,
            last,
            confirm: true,
        } => {
            prune::turn(&mut chat, branch, &turn, &notes, last)?;
            if last {
                return Ok(Outcome::Deleted);
            }
        }
        Operation::Cut { .. } | Operation::RemoveTurn { .. } => return Err(Error::Invalid),
        note => notes::apply(&mut chat, &path, note, updated)?,
    }
    self::path(&chat, &target)?;
    Ok(Outcome::Updated {
        chat,
        branch: target,
    })
}
