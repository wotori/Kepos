use super::{Error, Operation, Value, field, list, rows, text, unique};

fn marker(raw: &str) -> bool {
    matches!(
        raw,
        "note"
            | "red"
            | "orange"
            | "yellow"
            | "green"
            | "mint"
            | "blue"
            | "indigo"
            | "violet"
            | "rose"
    )
}

pub(in crate::library) fn previous(note: &Value) -> &str {
    note["marker"]
        .as_str()
        .filter(|s| marker(s))
        .unwrap_or_else(|| {
            if note["text"] == note["quote"] {
                "blue"
            } else {
                "note"
            }
        })
}

fn annotate(
    note: &mut Value,
    content: &str,
    label: &str,
    insight: Option<bool>,
    updated: i64,
) -> Result<(), Error> {
    if !marker(label) {
        return Err(Error::Invalid);
    }
    note["text"] = text(content, 4000)?.into();
    note["marker"] = label.into();
    match insight {
        Some(true) => {
            note["insight"] = true.into();
            if note["insightAt"].is_null() {
                note["insightAt"] = updated.into();
            }
        }
        Some(false) => {
            let fields = note.as_object_mut().ok_or(Error::Invalid)?;
            fields.remove("insight");
            fields.remove("insightAt");
        }
        None => {}
    }
    Ok(())
}

fn visible(chat: &Value, path: &[usize], id: &str) -> Result<usize, Error> {
    let pos = list(chat, "notes")?
        .iter()
        .position(|n| n["id"] == id)
        .ok_or(Error::Stale)?;
    let at = field(&chat["notes"][pos], "at")?;
    if id.is_empty() || !path.iter().any(|&p| chat["turns"][p]["id"] == at) {
        return Err(Error::Branch);
    }
    Ok(pos)
}

pub(super) fn apply(
    chat: &mut Value,
    path: &[usize],
    op: Operation,
    updated: i64,
) -> Result<(), Error> {
    match op {
        Operation::AddNote {
            id,
            anchor,
            parent,
            text,
            marker,
            insight,
        } => {
            let notes = list(chat, "notes")?;
            if notes.len() >= 1000 {
                return Err(Error::Limit);
            }
            unique(notes, &id)?;
            let (mut entry, _) = anchor.resolve(chat, path)?;
            if !parent.is_empty()
                && !notes.iter().any(|n| {
                    n["id"] == parent
                        && ["at", "side", "start", "quote"]
                            .iter()
                            .all(|&key| n[key] == entry[key])
                })
            {
                return Err(Error::Anchor);
            }
            entry["id"] = id.into();
            entry["parent"] = parent.into();
            annotate(
                &mut entry,
                &text,
                marker.as_deref().unwrap_or("note"),
                insight,
                updated,
            )?;
            rows(chat, "notes")?.push(entry);
        }
        Operation::UpdateNote {
            note,
            text,
            marker,
            insight,
        } => {
            let pos = visible(chat, path, &note)?;
            let entry = &mut chat["notes"][pos];
            let label = marker.unwrap_or_else(|| previous(entry).to_owned());
            annotate(entry, &text, &label, insight, updated)?;
        }
        Operation::Underline { note, enabled } => {
            let pos = visible(chat, path, &note)?;
            let entry = &mut chat["notes"][pos];
            if entry["parent"].as_str().is_some_and(|p| !p.is_empty()) || previous(entry) == "note"
            {
                return Err(Error::Invalid);
            }
            if enabled {
                entry
                    .as_object_mut()
                    .ok_or(Error::Invalid)?
                    .remove("underline");
            } else {
                entry["underline"] = false.into();
            }
        }
        Operation::RemoveNote {
            note,
            confirm: true,
        } => {
            visible(chat, path, &note)?;
            let removed = super::prune::subtree(list(chat, "notes")?, &note, false)?;
            rows(chat, "notes")?
                .retain(|n| !removed.contains(n["id"].as_str().unwrap_or_default()));
        }
        _ => return Err(Error::Invalid),
    }
    Ok(())
}
