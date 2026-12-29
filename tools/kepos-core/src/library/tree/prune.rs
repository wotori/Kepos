use super::{Error, Value, field, list, rows};
use std::collections::{HashMap, HashSet};

// A branch created from inherited text can have a different sidebar parent.
// Resolve descendants independently of row order, including empty branches.
pub(super) fn subtree(
    items: &[Value],
    root: &str,
    folders: bool,
) -> Result<HashSet<String>, Error> {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for row in items {
        let parent = if folders {
            row["folder"].as_str()
        } else {
            None
        }
        .or_else(|| row["parent"].as_str())
        .unwrap_or_default();
        children.entry(parent).or_default().push(field(row, "id")?);
    }
    let mut pending = vec![root];
    let mut removed = HashSet::new();
    while let Some(id) = pending.pop() {
        if !removed.insert(id.to_owned()) {
            return Err(Error::Invalid);
        }
        if let Some(next) = children.get(id) {
            pending.extend(next);
        }
    }
    Ok(removed)
}

fn confirmed(expected: &[String], actual: &HashSet<String>) -> Result<(), Error> {
    if expected.len() != actual.len()
        || expected.iter().collect::<HashSet<_>>().len() != actual.len()
        || !expected.iter().all(|id| actual.contains(id))
    {
        return Err(Error::Stale);
    }
    Ok(())
}

fn remove(chat: &mut Value, turns: &HashSet<String>, notes: &[String]) -> Result<(), Error> {
    let mut attached = HashSet::new();
    for n in list(chat, "notes")? {
        if turns.contains(field(n, "at")?) {
            attached.insert(field(n, "id")?.to_owned());
        }
    }
    confirmed(notes, &attached)?;
    rows(chat, "notes")?.retain(|n| !attached.contains(n["id"].as_str().unwrap_or_default()));
    rows(chat, "turns")?.retain(|t| !turns.contains(t["id"].as_str().unwrap_or_default()));
    let remaining = list(chat, "turns")?;
    if remaining.is_empty() {
        return Err(Error::Invalid);
    }
    if chat.get("topics").is_none() {
        return Ok(());
    }
    let kept: HashSet<String> = remaining
        .iter()
        .map(|t| field(t, "id").map(str::to_owned))
        .collect::<Result<_, _>>()?;
    let visible = |v: &Value| v.as_str().is_some_and(|id| kept.contains(id));
    let mut topics = Vec::new();
    for mut topic in std::mem::take(rows(chat, "topics")?) {
        let key = if topic["sources"].is_null() {
            "turns"
        } else {
            "sources"
        };
        if list(&topic, key)?.iter().all(visible) {
            rows(&mut topic, "turns")?.retain(visible);
            topics.push(topic);
        }
    }
    if kept.len() < 2 || topics.is_empty() {
        chat.as_object_mut().ok_or(Error::Invalid)?.remove("topics");
        if chat["treeView"]["structure"] == "topics" {
            chat["treeView"]["structure"] = "original".into();
        }
    } else {
        chat["topics"] = Value::Array(topics);
    }
    Ok(())
}

pub(super) fn cut(
    chat: &mut Value,
    branch: &str,
    branches: &[String],
    turns: &[String],
    notes: &[String],
) -> Result<String, Error> {
    if branch == "root" {
        return Err(Error::Branch);
    }
    let all = list(chat, "branches")?;
    let item = all
        .iter()
        .find(|b| b["id"] == branch)
        .ok_or(Error::Branch)?;
    let target = item["folder"]
        .as_str()
        .unwrap_or(field(item, "parent")?)
        .to_owned();
    let removed = subtree(all, branch, true)?;
    confirmed(branches, &removed)?;
    let mut affected = HashSet::new();
    for turn in list(chat, "turns")? {
        if removed.contains(field(turn, "branch")?) {
            affected.insert(field(turn, "id")?.to_owned());
        }
    }
    confirmed(turns, &affected)?;
    remove(chat, &affected, notes)?;
    rows(chat, "branches")?.retain(|b| !removed.contains(b["id"].as_str().unwrap_or_default()));
    Ok(target)
}

pub(super) fn turn(
    chat: &mut Value,
    branch: &str,
    turn: &str,
    notes: &[String],
    last: bool,
) -> Result<(), Error> {
    let turns = list(chat, "turns")?;
    let branches = list(chat, "branches")?;
    if turn.is_empty()
        || !turns
            .iter()
            .any(|t| t["id"] == turn && t["branch"] == branch)
        || last != (turns.len() == 1 && branches.is_empty())
    {
        return Err(Error::Stale);
    }
    if branches.iter().any(|b| b["at"] == turn) {
        return Err(Error::Anchored);
    }
    if last {
        let attached = list(chat, "notes")?
            .iter()
            .map(|n| field(n, "id").map(str::to_owned))
            .collect::<Result<_, _>>()?;
        return confirmed(notes, &attached);
    }
    let first = turns
        .iter()
        .find(|t| t["branch"] == branch)
        .is_some_and(|t| t["id"] == turn);
    remove(chat, &HashSet::from([turn.to_owned()]), notes)?;
    if !first {
        return Ok(());
    }
    let auto = |v: &Value| matches!(v["titleMode"].as_str(), Some("auto" | "summary"));
    if branch == "root" {
        if auto(chat) {
            let root = chat.as_object_mut().ok_or(Error::Invalid)?;
            root.remove("title");
            root.remove("titleMode");
        }
    } else {
        let pos = list(chat, "branches")?
            .iter()
            .position(|b| b["id"] == branch)
            .ok_or(Error::Branch)?;
        let item = &chat["branches"][pos];
        if auto(item) {
            let quote = field(item, "quote")?;
            let turns = list(chat, "turns")?;
            let next = turns
                .iter()
                .find(|t| t["branch"] == branch)
                .and_then(|t| t["question"].as_str())
                .unwrap_or(quote);
            let parent = turns
                .iter()
                .find(|t| t["id"] == item["at"])
                .and_then(|t| t["question"].as_str())
                .ok_or(Error::Anchor)?;
            let title = crate::library::short_title(next, quote, parent);
            chat["branches"][pos]["title"] = title.into();
            chat["branches"][pos]["titleMode"] = "auto".into();
        }
    }
    Ok(())
}
