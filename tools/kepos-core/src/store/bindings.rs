//! Resolve queue file chains in a short, read-only snapshot. Only the new
//! instruction crosses the channel. The owner supplies ordered row IDs and
//! live result names. Existing prompts stay in the local journal.
use super::Error;
use crate::jobs::{CAPACITY, State};
use crate::queue::{Decision, active};
use crate::queue_files::{self, Plan, Row};
use crate::workflow::label;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub request: String,
    #[serde(deserialize_with = "label")]
    pub state: State,
    pub output: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub id: String,
    pub branch: String,
    pub group: Option<String>,
    pub question: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub explicit: Option<usize>,
    pub rows: Vec<Source>,
}

pub(super) fn bind(db: &Connection, input: Binding) -> Result<Decision, Error> {
    if input.rows.len() >= CAPACITY
        || input.question.encode_utf16().count() > 8000
        || input.id.is_empty() && input.group.as_deref().is_none_or(str::is_empty)
    {
        return Err(Error::Invalid);
    }
    let plan = Plan::agent(&input.question);
    let positions: HashMap<_, _> = input
        .rows
        .iter()
        .enumerate()
        .map(|(i, row)| (row.request.as_str(), i))
        .collect();
    if positions.len() != input.rows.len() {
        return Err(Error::Stale);
    }
    let mut rows: Vec<_> = input
        .rows
        .iter()
        .map(|source| Row {
            state: source.state,
            plan: Plan::other(),
            target: None,
            output: None,
            previous: None,
        })
        .collect();
    if !plan.needs_file() {
        return queue_files::submit(plan, false, input.explicit, rows).ok_or(Error::Invalid);
    }

    // Work backwards: only live candidates (or the explicit one) and their
    // own ancestors need an instruction. A completed unrelated job may
    // contain a long prompt, and a chat prompt can never name an output.
    #[derive(Deserialize)]
    struct Saved {
        order: u64,
        state: State,
        previous: Option<String>,
        question: Option<String>,
        target: Option<String>,
    }
    let mut lookup = db.prepare_cached(
        "SELECT json_object(
                'order',json_extract(data,'$.order'),
                'state',json_extract(data,'$.state'),
                'previous',json_extract(data,'$.dependsOn'),
                'question',CASE WHEN json_extract(data,'$.request.selection.mode') = 'agent'
                     THEN json_extract(data,'$.request.question') END,
                'target',json_extract(data,'$.request.selection.target.name'))
         FROM owner_jobs
         WHERE request=?1 AND branch=?2 AND chat=?3
           AND (?3<>'' OR json_extract(data,'$.group')=?4)",
    )?;
    let mut needed = [false; CAPACITY];
    let mut next_order = None;
    for (index, source) in input.rows.iter().enumerate().rev() {
        let candidate = input
            .explicit
            .map_or_else(|| active(source.state), |i| i == index);
        if !candidate && !needed[index] {
            continue;
        }
        let data: String = lookup
            .query_row(
                rusqlite::params![source.request, input.branch, input.id, input.group],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(Error::Stale)?;
        let saved: Saved = serde_json::from_str(&data).map_err(|_| Error::Stale)?;
        if saved.state != source.state || next_order.is_some_and(|next| saved.order >= next) {
            return Err(Error::Stale);
        }
        next_order = Some(saved.order);
        if let Some(question) = saved.question {
            let row = &mut rows[index];
            row.plan = Plan::agent(&question);
            row.target = saved.target;
            row.output = source.output.clone();
            if let Some(parent) = saved
                .previous
                .as_deref()
                .and_then(|id| positions.get(id))
                .copied()
            {
                if parent >= index {
                    return Err(Error::Stale);
                }
                needed[parent] = true;
                row.previous = Some(parent);
            }
        }
    }
    queue_files::submit(plan, false, input.explicit, rows).ok_or(Error::Invalid)
}
