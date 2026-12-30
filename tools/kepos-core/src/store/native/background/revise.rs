//! Change only unclaimed work. The same SQLite writer transaction covers
//! checking both revisions, validating file links and exchanging positions.
use super::{Error, Failure, Job, Record, State, journal};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Change {
    Edit { question: String },
    Discard,
    Swap { other_id: String, other_seq: u64 },
}

fn waiting(row: &Record) -> bool {
    matches!(row.state, State::Queued | State::Paused)
}

fn check(db: &Connection, row: &Record, seq: u64) -> Result<(), Error> {
    if !waiting(row) || row.seq != seq || row.turn.is_some() {
        return Err(Error::Stale);
    }
    let mut claimed = db.prepare_cached(
        "SELECT 1 FROM owner_runs WHERE request=?1
         UNION ALL SELECT 1 FROM owner_receipts WHERE request=?1",
    )?;
    if claimed.exists([&row.request_id])? {
        return Err(Error::Stale);
    }
    Ok(())
}

fn save(db: &Connection, row: &mut Record) -> Result<(), Error> {
    let message = row.message.clone();
    row.status(db, row.state, message.as_deref(), false)
}

pub(super) fn apply(
    db: &Connection,
    rows: &mut [Record],
    id: &str,
    seq: u64,
    change: Change,
) -> Result<Value, Failure> {
    let i = rows
        .iter()
        .position(|row| row.request_id == id)
        .ok_or(Error::Stale)?;
    check(db, &rows[i], seq)?;
    match change {
        Change::Edit { question } => {
            let question = question.trim();
            if question.is_empty() || question.encode_utf16().count() > 8000 {
                return Err(Error::Invalid.into());
            }
            let row = &mut rows[i];
            let operation = row.operation();
            row.request["question"] = json!(question);
            // A new destination or operation requires fresh file admission.
            if row.agent() && row.operation() != operation {
                return Err(Error::Invalid.into());
            }
            row.input()?;
            save(db, row)?;
        }
        Change::Discard => {
            if rows
                .iter()
                .any(|r| crate::queue::active(r.state) && r.depends_on.as_deref() == Some(id))
            {
                return Err(Error::Stale.into());
            }
            if journal::apply(db, Job::Remove { request: id.into() })? != 1 {
                return Err(Error::Stale.into());
            }
        }
        Change::Swap {
            other_id,
            other_seq,
        } => {
            let j = rows
                .iter()
                .position(|r| r.request_id == other_id)
                .ok_or(Error::Stale)?;
            check(db, &rows[j], other_seq)?;
            let (a, b) = (i.min(j), i.max(j));
            if a == b
                || rows[a].state != rows[b].state
                || rows[a].order >= rows[b].order
                || rows[a + 1..b].iter().any(|r| crate::queue::active(r.state))
                || rows[b].depends_on.as_ref() == Some(&rows[a].request_id)
            {
                return Err(Error::Stale.into());
            }
            let (left, right) = rows.split_at_mut(b);
            std::mem::swap(&mut left[a].order, &mut right[0].order);
            save(db, &mut left[a])?;
            save(db, &mut right[0])?;
        }
    }
    Ok(json!({}))
}
