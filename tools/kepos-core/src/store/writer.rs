//! Single-profile SQLite writer. A guard takes the write lock *before* the
//! host re-reads the branch and authorizes any file publication. Dropping
//! the guard on a rejected change, EOF or host error rolls everything back.
//! No request can choose a table, supply SQL, initialize a database or migrate it.
//!
//! A native document is projected and diffed inside the guard. The original
//! sparse command remains available for incompatible legacy values.

pub use super::append::{NewChat, TurnTarget};
pub use super::bindings::{Binding, Source};
pub use super::edit::Edit;
pub use super::journal::Job;
use super::{Error, Identity, Reader, journal};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use std::path::Path;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rows {
    pub length: usize,
    pub changes: Vec<(usize, String)>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Chat {
    pub id: String,
    pub insert: bool,
    pub updated: i64,
    pub metadata: String,
    pub summary: String,
    pub turns: Rows,
    pub branches: Rows,
    pub notes: Rows,
    pub topics: Rows,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub name: String,
}

pub(super) fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

impl Project {
    pub(super) fn validate(&self) -> Result<(), Error> {
        // Match String.trim and String.length in the original catalog.
        if self.id.is_empty()
            || self.name.chars().all(space)
            || self.name.encode_utf16().count() > 80
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Import {
        data: String,
        ids: crate::library::transfer::Ids,
        updated: i64,
    },
    /// Only accepted on the guard that prepared the target before publication.
    Append {
        data: String,
        updated: i64,
    },
    Edit {
        id: String,
        updated: i64,
        edit: Edit,
    },
    /// Update an existing chat. Collection entries are inline objects or
    /// ascending indices of retained rows from this transaction's snapshot.
    Compact {
        data: String,
        updated: i64,
    },
    Document {
        data: String,
        insert: bool,
        updated: i64,
    },
    Save {
        chat: Box<Chat>,
    },
    Delete {
        id: String,
    },
    Projects {
        rows: Vec<Project>,
    },
}

pub struct Writer {
    profile: Reader,
    db: Connection,
}

pub struct Pending<'a> {
    profile: &'a Reader,
    tx: Transaction<'a>,
    turn: Option<super::append::Prepared>,
}

impl Writer {
    pub fn open(directory: &Path, expected: Identity) -> Result<Self, Error> {
        let profile = Reader::open(directory, expected)?;
        let db = profile.connect(true)?;
        profile.verify(&db)?;
        Ok(Self { profile, db })
    }

    /// The caller can now read the stable base on a second connection.
    /// No inference or other long-lived work belongs inside this guard.
    pub fn begin(&self) -> Result<Pending<'_>, Error> {
        self.profile.check()?;
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        self.profile.verify(&tx)?;
        Ok(Pending {
            profile: &self.profile,
            tx,
            turn: None,
        })
    }

    /// Recheck a queued branch in a fresh read snapshot when the model
    /// becomes available. Do not retain any lock during inference.
    pub fn matches_path(&self, id: &str, branch: &str, expected: &[String]) -> Result<bool, Error> {
        self.profile.check()?;
        let tx = self.db.unchecked_transaction()?;
        self.profile.verify(&tx)?;
        let matches = super::prompt::matches_path(&tx, id, branch, expected)?;
        self.profile.check()?;
        tx.commit()?;
        Ok(matches)
    }

    /// Only resolve a predecessor. The separate admission transaction
    /// rechecks the path and the host still owns all file permissions.
    pub fn bind_queue(&self, input: Binding) -> Result<crate::queue::Decision, Error> {
        self.profile.check()?;
        let tx = self.db.unchecked_transaction()?;
        self.profile.verify(&tx)?;
        let decision = super::bindings::bind(&tx, input)?;
        self.profile.check()?;
        tx.commit()?;
        Ok(decision)
    }

    /// Journal operations outside a turn are independent transactions.
    /// Only Pending::commit can acknowledge a saved answer.
    pub fn job(&self, job: Job) -> Result<usize, Error> {
        if matches!(job, Job::Receipt { .. }) {
            return Err(Error::Invalid);
        }
        let pending = self.begin()?;
        let count = journal::apply(&pending.tx, job)?;
        pending.finish()?;
        Ok(count)
    }
}

impl Pending<'_> {
    /// Internal journal operations share this transaction with the guarded
    /// append. No callers outside the store can acquire the connection.
    #[cfg(all(feature = "local-http", any(target_os = "linux", target_os = "macos")))]
    pub(super) fn journal(&self) -> &Connection {
        &self.tx
    }

    /// Reserve an exact branch under the same write lock as commit. A
    /// successful reservation only allows that append or a rollback.
    pub fn prepare_turn(&mut self, target: TurnTarget) -> Result<(), Error> {
        if self.turn.is_some() {
            return Err(Error::Invalid);
        }
        self.profile.check()?;
        self.turn = Some(super::append::prepare(&self.tx, target)?);
        Ok(())
    }

    pub fn rollback(self) -> Result<(), Error> {
        self.tx.rollback()?;
        Ok(())
    }

    pub(super) fn finish(self) -> Result<(), Error> {
        self.profile.check()?;
        self.tx.commit()?;
        Ok(())
    }

    pub fn commit(self, change: Option<Change>, receipt: Option<Job>) -> Result<(), Error> {
        self.commit_with(change, receipt, || Ok(()))
    }

    /// Validate and stage the full append before publishing a local artifact.
    /// A failed publication rolls back the append. If SQLite fails afterwards,
    /// the already durable request claim prevents replay of the write.
    pub(super) fn commit_with(
        mut self,
        change: Option<Change>,
        receipt: Option<Job>,
        publish: impl FnOnce() -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.profile.check()?;
        if let Some(turn) = self.turn.take() {
            let Some(Change::Append { data, updated }) = change else {
                return Err(Error::Invalid);
            };
            turn.append(&self.tx, &data, updated, receipt)?;
            publish()?;
            return self.finish();
        }
        match change {
            Some(Change::Append { .. }) => return Err(Error::Invalid),
            Some(Change::Compact { data, updated }) => {
                super::compact::apply(&self.tx, &data, updated, receipt.as_ref())?;
                if let Some(job) = receipt {
                    journal::apply(&self.tx, job)?;
                }
            }
            Some(Change::Document {
                data,
                insert,
                updated,
            }) => {
                let chat = super::document::prepare(&self.tx, &data, insert, updated)?;
                self.save_chat(chat, receipt)?;
            }
            Some(Change::Save { chat }) => self.save_chat(*chat, receipt)?,
            _ if receipt.is_some() => return Err(Error::Invalid),
            Some(Change::Import { data, ids, updated }) => {
                use crate::library::transfer;
                let doc = transfer::import(&data, ids, updated).map_err(|error| match error {
                    transfer::Error::Limit => Error::Limit,
                    _ => Error::Invalid,
                })?;
                let chat = super::document::prepare(&self.tx, &doc.to_string(), true, updated)?;
                self.save_chat(chat, None)?;
            }
            Some(Change::Edit { id, updated, edit }) => {
                super::edit::apply(&self.tx, &id, updated, edit)?;
            }
            Some(Change::Delete { id }) => {
                if self.tx.execute("DELETE FROM chats WHERE id=?", [&id])? != 1 {
                    return Err(Error::Missing);
                }
            }
            Some(Change::Projects { rows }) => {
                self.tx.execute("DELETE FROM projects", [])?;
                let mut insert = self
                    .tx
                    .prepare("INSERT INTO projects(id,position,name) VALUES(?,?,?)")?;
                for (i, p) in rows.into_iter().enumerate() {
                    p.validate()?;
                    insert.execute(params![p.id, i, p.name])?;
                }
            }
            None => {}
        }
        self.finish()
    }

    fn save_chat(&self, chat: Chat, receipt: Option<Job>) -> Result<(), Error> {
        if let Some(job) = &receipt {
            let Some((pos, raw)) = chat.turns.changes.last() else {
                return Err(Error::Invalid);
            };
            validate_receipt(&self.tx, job, &chat.id, chat.turns.length, *pos, raw)?;
        }
        save(&self.tx, chat)?;
        if let Some(job) = receipt {
            journal::apply(&self.tx, job)?;
        }
        Ok(())
    }
}

// A receipt can acknowledge only the last newly added turn in this
// transaction. Validate against the original length before shifting any rows.
pub(super) fn validate_receipt(
    db: &Connection,
    job: &Job,
    chat: &str,
    length: usize,
    pos: usize,
    raw: &str,
) -> Result<(), Error> {
    let Job::Receipt { id, turn, .. } = job else {
        return Err(Error::Invalid);
    };
    let next: usize = db.query_row("SELECT count(*) FROM turns WHERE chat=?", [id], |r| {
        r.get(0)
    })?;
    if id != chat
        || pos != next
        || length != next + 1
        || !db.query_row("SELECT json_extract(?1,'$.id') IS ?2", (raw, turn), |r| {
            r.get::<_, bool>(0)
        })?
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

fn save(db: &Connection, chat: Chat) -> Result<(), Error> {
    let id = &chat.id;
    if id.is_empty()
        || chat.turns.length == 0
        || !db.query_row(
            "SELECT json_extract(?1,'$.id') IS ?2
          AND json_extract(?3,'$.row.id') IS ?2
          AND json_extract(?3,'$.row.questions') IS ?4",
            params![chat.metadata, id, chat.summary, chat.turns.length],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(Error::Invalid);
    }
    let sql = if chat.insert {
        "INSERT INTO chats(id,updated,metadata,summary) VALUES(?1,?2,?3,?4)"
    } else {
        "UPDATE chats SET updated=?2,metadata=?3,summary=?4 WHERE id=?1"
    };
    if db.execute(sql, params![id, chat.updated, chat.metadata, chat.summary])? != 1 {
        return Err(Error::Missing);
    }
    for (table, rows) in [
        ("turns", chat.turns),
        ("branches", chat.branches),
        ("notes", chat.notes),
        ("topics", chat.topics),
    ] {
        save_rows(db, id, table, rows)?;
    }
    journal::prune(db, id)
}

pub(super) fn save_rows(db: &Connection, id: &str, table: &str, rows: Rows) -> Result<(), Error> {
    db.execute(
        &format!("DELETE FROM {table} WHERE chat=? AND position>=?"),
        (id, rows.length),
    )?;
    let mut put = db.prepare(&format!(
        "INSERT INTO {table}(chat,position,data) VALUES(?,?,?)
             ON CONFLICT(chat,position) DO UPDATE SET data=excluded.data WHERE data<>excluded.data"
    ))?;
    let mut previous = None;
    for (i, value) in rows.changes {
        if i >= rows.length
            || previous.is_some_and(|last| last >= i)
            || !db.query_row("SELECT json_type(?) IS 'object'", [&value], |r| {
                r.get::<_, bool>(0)
            })?
        {
            return Err(Error::Invalid);
        }
        previous = Some(i);
        put.execute(params![id, i, value])?;
    }
    // Every position is unique. Never commit a partial list on a gap.
    let count: usize = db.query_row(
        &format!("SELECT count(*) FROM {table} WHERE chat=? AND position>=0"),
        [id],
        |row| row.get(0),
    )?;
    if count != rows.length {
        return Err(Error::Invalid);
    }
    Ok(())
}
