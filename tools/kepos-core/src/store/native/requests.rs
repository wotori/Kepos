//! Foreground admissions. The canonical payload hash includes the original
//! path and mode. Never store credentials, prompts, model output or grants
//! here. A completed request reads its text from the authoritative turn.
use super::{Error, Failure, Host, now};
use crate::store::journal::Job;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
pub(super) mod parts;

const RETENTION: i64 = 7 * 86400000;

pub(super) fn initialize(host: &Host) -> Result<(), Error> {
    let pending = host.writer.begin()?;
    super::generation::memory::initialize(pending.journal())?;
    pending.journal().execute_batch(
        "CREATE TABLE IF NOT EXISTS owner_runs(
             request TEXT PRIMARY KEY, digest BLOB NOT NULL, chat TEXT NOT NULL,
             branch TEXT NOT NULL, stamp INTEGER NOT NULL
         ) STRICT;
         CREATE INDEX IF NOT EXISTS owner_run_chat ON owner_runs(chat);
         CREATE TRIGGER IF NOT EXISTS drop_run_chat AFTER DELETE ON chats BEGIN
             DELETE FROM owner_runs WHERE chat=old.id;
         END;
         CREATE TRIGGER IF NOT EXISTS drop_run_receipt AFTER DELETE ON owner_receipts BEGIN
             DELETE FROM owner_runs WHERE request=old.request;
         END;",
    )?;
    parts::initialize(pending.journal())?;
    pending.finish()
}

pub(super) struct Identity {
    plain_text: bool,
    key: String,
    hash: [u8; 32],
}

fn key(data: &Value) -> Result<&str, Error> {
    data["requestId"]
        .as_str()
        .filter(|s| super::background::uuid_key(s))
        .ok_or(Error::Invalid)
}

impl Identity {
    pub(super) fn plain_chat(&self) -> bool {
        self.plain_text
    }
    pub(super) fn key(&self) -> &str {
        &self.key
    }
    pub(super) fn new(route: &str, data: &Value) -> Result<Self, Error> {
        let key = key(data)?.to_owned();
        let mut canonical = data.clone();
        canonical.sort_all_objects();
        let hash = Sha256::new()
            .chain_update(route)
            .chain_update(serde_json::to_vec(&canonical)?)
            .finalize()
            .into();
        Ok(Self {
            key,
            hash,
            plain_text: route == "/send" && data.get("file").is_none(),
        })
    }

    /// Called under the model slot after validation but before any provider or
    /// tool runs. A crash leaves an unresolved claim that cannot be replayed.
    pub(super) fn claim(&self, host: &Host, chat: &str, branch: &str) -> Result<(), Error> {
        let pending = host.writer.begin()?;
        let db = pending.journal();
        let stamp = now()?;
        db.execute(
            "DELETE FROM owner_runs WHERE stamp<? AND NOT EXISTS
            (SELECT 1 FROM owner_receipts r WHERE r.request=owner_runs.request)",
            [stamp - RETENTION],
        )?;
        if db.execute(
            "INSERT OR IGNORE INTO owner_runs(request,digest,chat,branch,stamp)
            SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM owner_jobs WHERE request=?1)
              AND NOT EXISTS (SELECT 1 FROM owner_receipts WHERE request=?1)",
            params![self.key, self.hash, chat, branch, stamp],
        )? != 1
        {
            return Err(Error::Stale);
        }
        pending.finish()
    }

    /// Ordinary confirmations insert an empty receipt. A file publication
    /// must keep its earlier durable evidence until the final append commits.
    pub(super) fn confirm(
        &self,
        db: &Connection,
        id: &str,
        branch: &str,
        turn: &str,
    ) -> Result<Job, Error> {
        let stamp = now()?;
        let inserted = db.execute(
            "INSERT OR IGNORE INTO owner_receipts(request,chat,branch,stamp)
             SELECT request,chat,branch,?5 FROM owner_runs
             WHERE request=?1 AND digest=?2 AND chat=?3 AND branch=?4
             AND NOT EXISTS(SELECT 1 FROM owner_jobs WHERE request=?1)",
            params![self.key, self.hash, id, branch, stamp],
        )?;
        if inserted != 1
            && !db
                .prepare_cached(
                    "SELECT 1 FROM owner_receipts r JOIN owner_runs a USING(request,chat,branch)
             WHERE r.request=?1 AND a.digest=?2 AND r.chat=?3 AND r.branch=?4
             AND r.turn IS NULL AND r.paths IS NOT NULL
             AND NOT EXISTS(SELECT 1 FROM owner_jobs WHERE request=?1)",
                )?
                .exists(params![self.key, self.hash, id, branch])?
        {
            return Err(Error::Stale);
        }
        Ok(Job::Receipt {
            request: self.key.clone(),
            id: id.into(),
            branch: branch.into(),
            turn: turn.into(),
            stamp,
        })
    }

    pub(super) fn replay(
        &self,
        host: &Host,
        emit: &mut dyn FnMut(Value) -> bool,
    ) -> Result<Option<Value>, Failure> {
        match lookup(host, &self.key, Some(&self.hash))? {
            Status::Missing => Ok(None),
            Status::Unconfirmed => Err(Error::Stale.into()),
            Status::Saved { result, text } => {
                if !emit(json!({"text":text})) {
                    return Err(Failure::Disconnected);
                }
                Ok(Some(result))
            }
        }
    }
}

enum Status {
    Missing,
    Unconfirmed,
    Saved { result: Value, text: String },
}

fn lookup(host: &Host, request: &str, hash: Option<&[u8; 32]>) -> Result<Status, Error> {
    let db = host.reader.connect(false)?;
    host.reader.verify(&db)?;
    let found = db
        .query_row(
            "SELECT a.digest,a.chat,a.branch,t.id,t.data FROM owner_runs a
         LEFT JOIN owner_receipts r ON r.request=a.request AND r.chat=a.chat AND r.branch=a.branch
         LEFT JOIN turns t ON t.chat=r.chat AND t.branch=r.branch AND t.id=r.turn
         WHERE a.request=?",
            [request],
            |r| {
                Ok((
                    r.get::<_, Vec<u8>>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?;
    host.reader.check()?;
    let Some((digest, id, branch, turn, data)) = found else {
        return Ok(Status::Missing);
    };
    if hash.is_some_and(|expected| digest.as_slice() != expected) {
        return Err(Error::Stale);
    }
    let (Some(turn), Some(data)) = (turn, data) else {
        return Ok(Status::Unconfirmed);
    };
    let row: Value = serde_json::from_str(&data)?;
    let mut result = json!({"id":id,"turn":turn,"branch":branch,"energy":row["energy"]});
    if let Some(execution) = row.get("execution") {
        if !crate::library::view::valid_execution(execution) {
            return Err(Error::Incompatible);
        }
        result["execution"] = execution.clone();
    }
    let answer = row["answer"].as_str().ok_or(Error::Incompatible)?.into();
    Ok(Status::Saved {
        result,
        text: answer,
    })
}

pub(super) fn status(host: &Host, data: &Value) -> Result<Value, Error> {
    let request = key(data)?;
    if data.as_object().is_none_or(|obj| obj.len() != 1) {
        return Err(Error::Invalid);
    }
    Ok(match lookup(host, request, None)? {
        Status::Missing => json!({"state":"missing"}),
        Status::Unconfirmed => json!({"state":"unconfirmed"}),
        Status::Saved { result, .. } => json!({"state":"saved","result":result}),
    })
}
