//! Background names are conditional on the original first turn and the
//! current naming mode. A concurrent rename must always win.
use super::{Error, Snapshot, compact, records};
use crate::library::title::{Request, clean_title};
use rusqlite::{Connection, OptionalExtension, params};

fn pending(
    db: &Connection,
    id: &str,
    branch: &str,
    turn: &str,
    metadata: &str,
) -> Result<Option<Request>, Error> {
    let target = if branch == "root" {
        records::parse(db, metadata)?
    } else {
        let row: Option<String> = db
            .query_row(
                "SELECT data FROM branches WHERE chat=? AND json_extract(data,'$.id')=?",
                (id, branch),
                |r| r.get(0),
            )
            .optional()?;
        let Some(row) = row else { return Ok(None) };
        records::parse(db, &row)?
    };
    let first: Option<String> = db
        .query_row(
            "SELECT data FROM turns WHERE chat=? AND branch=? ORDER BY position LIMIT 1",
            (id, branch),
            |r| r.get(0),
        )
        .optional()?;
    let Some(first) = first else { return Ok(None) };
    let first = records::parse(db, &first)?;
    Ok(Request::prepare(id, branch, turn, &target, &first))
}

pub(super) fn read(
    db: &Connection,
    id: String,
    branch: &str,
    turn: &str,
) -> Result<Snapshot, Error> {
    let metadata: String = db
        .query_row("SELECT metadata FROM chats WHERE id=?", [&id], |r| r.get(0))
        .optional()?
        .ok_or(Error::Missing)?;
    let request = pending(db, &id, branch, turn, &metadata)?;
    if request.is_some() {
        compact::labels(db, &id, &metadata)?;
    }
    Ok(Snapshot::Title { id, request })
}

pub(super) fn publish(
    db: &Connection,
    id: &str,
    metadata: &str,
    request: &Request,
    raw: &str,
) -> Result<String, Error> {
    let title = clean_title(raw).ok_or(Error::Invalid)?;
    if pending(db, id, &request.branch, &request.turn, metadata)?.as_ref() != Some(request) {
        return Err(Error::Stale);
    }
    if request.branch == "root" {
        return Ok(db.query_row(
            "SELECT json_set(?,'$.title',?,'$.titleMode','summary')",
            (metadata, title),
            |r| r.get(0),
        )?);
    }
    if db.execute(
        "UPDATE branches SET data=json_set(data,'$.title',?3,'$.titleMode','summary')
            WHERE chat=?1 AND json_extract(data,'$.id')=?2",
        params![id, request.branch, title],
    )? != 1
    {
        return Err(Error::Stale);
    }
    Ok(metadata.to_owned())
}
