//! Read-only projections for authorized conversation owners. The compact map
//! exposes counts and excerpts. Detailed maps include explicitly requested
//! annotations. Neither is an export format or input to a document write.
use super::{InvalidDocument, prefix, short_title, title::legacy_title, tree};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Optional rendering metadata. A malformed outline cannot assign a lane,
/// change the view, or affect the trusted ancestry used for edits.
pub fn layout(graph: &mut Value) {
    if let Ok(tree) = tree::graph_topology(graph)
        && let crate::shape::Response::TreeShape { nodes } = crate::shape::project(tree)
    {
        graph["treeShape"] = json!({"version":1,"nodes":nodes});
    }
}

fn pick(row: &Value, keys: &[&str]) -> Value {
    let mut result = json!({});
    for key in keys {
        if let Some(value) = row.get(key) {
            result[*key] = value.clone();
        }
    }
    result
}

/// Match the owner turn protocol. No extensions on execution, even though a
/// full conversation view preserves extension fields on the turn itself.
pub fn valid_execution(value: &Value) -> bool {
    let Some(row) = value.as_object() else {
        return false;
    };
    if row
        .keys()
        .any(|key| !matches!(key.as_str(), "mode" | "outcome" | "operation" | "check"))
    {
        return false;
    }
    let completed = value["outcome"] == "completed";
    if value["mode"] == "chat" {
        return completed && row.len() == 2;
    }
    if value["mode"] != "agent"
        || !matches!(
            value["outcome"].as_str(),
            Some("completed" | "needs_input" | "failed")
        )
    {
        return false;
    }
    let Some(operation) = row.get("operation") else {
        return !completed && !row.contains_key("check");
    };
    if !matches!(
        operation.as_str(),
        Some(
            "create"
                | "edit"
                | "run"
                | "list"
                | "files"
                | "inspect"
                | "answer"
                | "read_file"
                | "site"
        )
    ) {
        return false;
    }
    let Some(check) = row.get("check") else {
        return true;
    };
    if matches!(
        operation.as_str(),
        Some("list" | "inspect" | "answer" | "read_file" | "site")
    ) {
        return false;
    }
    match check.as_str() {
        Some("passed") => true,
        Some("failed") => !completed,
        Some("skipped") => operation != "run",
        Some("unavailable") => !completed || operation == "create",
        _ => false,
    }
}

fn display_branches(chat: &Value) -> Result<Vec<Value>, InvalidDocument> {
    let turns = chat["turns"].as_array().ok_or(InvalidDocument)?;
    let mut questions = HashMap::new();
    let mut first = HashMap::new();
    for t in turns {
        let question = t["question"].as_str().ok_or(InvalidDocument)?;
        questions.insert(t["id"].as_str().ok_or(InvalidDocument)?, question);
        first
            .entry(t["branch"].as_str().ok_or(InvalidDocument)?)
            .or_insert(question);
    }
    let mut branches = chat["branches"].as_array().ok_or(InvalidDocument)?.clone();
    for b in &mut branches {
        if b["titleMode"].as_str().is_some_and(|s| !s.is_empty()) {
            continue;
        }
        let id = b["id"].as_str().ok_or(InvalidDocument)?;
        let at = b["at"].as_str().ok_or(InvalidDocument)?;
        let original = b["title"].as_str().ok_or(InvalidDocument)?;
        if let Some(title) = legacy_title(
            original,
            b["quote"].as_str().unwrap_or_default(),
            first.get(id).copied(),
            questions.get(at).copied().unwrap_or_default(),
        ) {
            b["originalTitle"] = json!(original);
            b["title"] = title.into();
        }
    }
    Ok(branches)
}

/// Resolve the visible prefix on each ancestor, and every turn on the
/// selected branch. The branch catalog remains available for navigation.
pub fn conversation(chat: Value, branch: &str) -> Result<Value, tree::Error> {
    let positions = tree::path(&chat, branch)?;
    selected(chat, branch, &positions)
}

pub(crate) fn selected(
    mut chat: Value,
    branch: &str,
    positions: &[usize],
) -> Result<Value, tree::Error> {
    let invalid = tree::Error::Invalid;
    chat["branches"] = Value::Array(display_branches(&chat).map_err(|_| tree::Error::Invalid)?);
    let all = chat["turns"].as_array_mut().ok_or(invalid)?;
    let mut turns = Vec::with_capacity(positions.len());
    let mut visible = HashSet::new();
    for &pos in positions {
        let mut turn = all.get_mut(pos).ok_or(tree::Error::Invalid)?.take();
        visible.insert(turn["id"].as_str().ok_or(tree::Error::Invalid)?.to_owned());
        if !valid_execution(&turn["execution"]) {
            turn.as_object_mut()
                .ok_or(tree::Error::Invalid)?
                .remove("execution");
        }
        turns.push(turn);
    }
    chat["turns"] = Value::Array(turns);
    chat["notes"]
        .as_array_mut()
        .ok_or(tree::Error::Invalid)?
        .retain(|note| note["at"].as_str().is_some_and(|id| visible.contains(id)));
    chat["branch"] = branch.into();
    Ok(chat)
}

fn note_idea(note: &Value) -> Value {
    let mut item = pick(note, &["text", "side", "quote", "start"]);
    item["kind"] = "note".into();
    if let Some(id) = note.get("id") {
        item["noteId"] = id.clone();
    }
    item["marker"] = tree::marker(note).into();
    if note["insight"] == true {
        item["insight"] = true.into();
    }
    item
}

/// Project an owner's question map. Detailed mode includes starred replies
/// at their source quote. Ordinary replies only contribute to the count.
pub fn graph(chat: &Value, detailed: bool) -> Result<Value, InvalidDocument> {
    let rows = chat["turns"].as_array().ok_or(InvalidDocument)?;
    let first = rows.first().ok_or(InvalidDocument)?;
    let title = match chat["title"].as_str().filter(|s| !s.is_empty()) {
        Some(title) => title.to_owned(),
        None => short_title(first["question"].as_str().ok_or(InvalidDocument)?, "", ""),
    };
    let mut counts = HashMap::new();
    let mut annotations: HashMap<&str, Vec<Value>> = HashMap::new();
    for note in chat["notes"].as_array().ok_or(InvalidDocument)? {
        let Some(at) = note["at"].as_str() else {
            continue;
        };
        *counts.entry(at).or_insert(0usize) += 1;
        if detailed
            && (note["parent"].as_str().is_none_or(str::is_empty) || note["insight"] == true)
        {
            annotations.entry(at).or_default().push(note_idea(note));
        }
    }
    let mut turns = Vec::with_capacity(rows.len());
    for row in rows {
        let id = row["id"].as_str().ok_or(InvalidDocument)?;
        let mut turn = pick(row, &["id", "branch", "question"]);
        let answer = row["answer"].as_str().ok_or(InvalidDocument)?;
        let mut preview = prefix(answer, 320).to_owned();
        if preview.len() < answer.len() {
            preview.push('…');
        }
        turn["preview"] = preview.into();
        turn["notes"] = counts.get(id).copied().unwrap_or_default().into();
        if valid_execution(&row["execution"]) {
            turn["execution"] = row["execution"].clone();
        }
        if detailed {
            let mut ideas = annotations.remove(id).unwrap_or_default();
            let insights = ideas.iter().filter(|n| n["insight"] == true).count();
            if insights > 0 {
                turn["insights"] = insights.into();
            }
            turn["analyzed"] = row["ideas"].is_array().into();
            if let Some(items) = row["ideas"].as_array() {
                for item in items {
                    let mut idea = pick(item, &["text", "start", "quote"]);
                    idea["kind"] = "model".into();
                    idea["side"] = "answer".into();
                    ideas.push(idea);
                }
            }
            turn["ideas"] = Value::Array(ideas);
        }
        turns.push(turn);
    }
    let branches = display_branches(chat)?
        .iter()
        .map(|b| pick(b, &["id", "at", "title", "quote", "side", "start"]))
        .collect();
    let mut out = json!({"title":title});
    out["turns"] = Value::Array(turns);
    out["branches"] = Value::Array(branches);
    if detailed && chat["topics"].is_array() {
        out["topics"] = chat["topics"].clone();
    }
    Ok(out)
}
