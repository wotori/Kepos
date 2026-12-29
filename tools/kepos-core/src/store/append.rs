//! Reserve a turn after inference, before the host publishes a file. The
//! projection and the exact destination stay inside one SQLite write guard.
//! No old answer, model trace or attachment crosses the writer protocol.
use super::{Error, MAX_BYTES, compact, journal, writer::Job};
use crate::library::{projection::Projection, tree};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{json, value::RawValue};

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct NewChat {
    pub created_at: i64,
    pub project: Option<String>,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct TurnTarget {
    pub id: String,
    pub branch: String,
    pub path: Vec<String>,
    pub turn: String,
    /// Absent for an existing conversation, including an empty child branch.
    pub create: Option<NewChat>,
}

pub(super) struct Prepared {
    id: String,
    branch: String,
    turn: String,
    position: usize,
    metadata: Option<String>,
    index: Projection,
}

pub(super) fn prepare(db: &Connection, target: TurnTarget) -> Result<Prepared, Error> {
    let TurnTarget {
        id,
        branch,
        path,
        turn,
        create,
    } = target;
    if id.is_empty() || branch.is_empty() || turn.is_empty() || path.len() > 200 {
        return Err(Error::Invalid);
    }
    let existing: Option<String> = db
        .query_row("SELECT metadata FROM chats WHERE id=?", [&id], |r| r.get(0))
        .optional()?;
    let (index, metadata) = match (existing, create) {
        (None, Some(new)) => {
            let mut meta = json!({"id":id,"createdAt":new.created_at});
            if let Some(project) = new.project {
                // A removed project must never be recreated by finishing a turn.
                if db
                    .prepare_cached("SELECT 1 FROM projects WHERE id=?")?
                    .exists([&project])?
                {
                    meta["project"] = project.into();
                }
            }
            let raw = meta.to_string();
            (
                Projection::new(&raw, &id).map_err(|_| Error::Invalid)?,
                Some(raw),
            )
        }
        (Some(raw), None) => {
            if !db.query_row("SELECT json_extract(?1,'$.id') IS ?2", (&raw, &id), |r| {
                r.get::<_, bool>(0)
            })? {
                return Err(Error::Invalid);
            }
            (compact::projection(db, &id, &raw)?, None)
        }
        (None, None) => return Err(Error::Missing),
        (Some(_), Some(_)) => return Err(Error::Invalid),
    };
    let position = index
        .check_append(&branch, &path, &turn)
        .map_err(|e| match e {
            tree::Error::Branch => Error::Branch,
            tree::Error::Limit => Error::Limit,
            _ => Error::Invalid,
        })?;
    if position == 0 && metadata.is_none() {
        return Err(Error::Invalid);
    }
    Ok(Prepared {
        id,
        branch,
        turn,
        position,
        metadata,
        index,
    })
}

// The original JSON is inserted byte-for-byte, including opaque extensions.
// The answer can include isolated UTF-16 code units from a legacy client.
#[derive(Deserialize)]
struct Row<'a> {
    id: String,
    branch: String,
    question: String,
    #[serde(borrow)]
    answer: &'a RawValue,
}

impl Prepared {
    pub(super) fn append(
        mut self,
        db: &Connection,
        data: &str,
        updated: i64,
        receipt: Option<Job>,
    ) -> Result<(), Error> {
        if data.len() > MAX_BYTES {
            return Err(Error::Limit);
        }
        let row: Row<'_> = serde_json::from_str(data)?;
        if row.id != self.turn || row.branch != self.branch || !row.answer.get().starts_with('"') {
            return Err(Error::Invalid);
        }
        if let Some(job) = &receipt
            && !matches!(job, Job::Receipt { id, branch, turn, .. }
                if id == &self.id && branch == &self.branch && turn == &self.turn)
        {
            return Err(Error::Invalid);
        }
        self.index.turn(row.id, row.branch, row.question);
        let summary = self.index.finish().map_err(|_| Error::Incompatible)?;
        if let Some(metadata) = self.metadata {
            db.execute(
                "INSERT INTO chats(id,updated,metadata,summary) VALUES(?,?,?,?)",
                params![self.id, updated, metadata, summary],
            )?;
        } else if db.execute(
            "UPDATE chats SET updated=?,summary=? WHERE id=?",
            params![updated, summary, self.id],
        )? != 1
        {
            return Err(Error::Missing);
        }
        db.execute(
            "INSERT INTO turns(chat,position,data) VALUES(?,?,?)",
            params![self.id, self.position, data],
        )?;
        if let Some(job) = receipt {
            journal::apply(db, job)?;
        }
        Ok(())
    }
}
