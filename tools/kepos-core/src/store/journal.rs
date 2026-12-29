//! Owner job and publication journal. The writer holds an IMMEDIATE
//! transaction across each operation. File names and fingerprints are
//! recovery evidence only; this module never opens a file or starts a job.

use super::Error;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Job {
    /// Live admission. A return value of zero means the branch changed
    /// or the request was already claimed. No work was admitted.
    Enqueue {
        request: String,
        data: String,
    },
    Save {
        request: String,
        data: String,
    },
    Update {
        request: String,
        data: String,
    },
    Checkpoint {
        request: String,
        seq: i64,
    },
    Remove {
        request: String,
    },
    Prepare {
        request: String,
        id: String,
        branch: String,
        stamp: i64,
        paths: String,
    },
    Forget {
        request: String,
    },
    Purge {
        before: i64,
    },
    Receipt {
        request: String,
        id: String,
        branch: String,
        turn: String,
        stamp: i64,
    },
}

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

fn key(s: &str) -> bool {
    (1..=80).contains(&s.len())
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

// Decode only fields used to bind the row. Preserve the owner's original
// JSON (including escaped UTF-16 in questions and unknown extension fields).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    request_id: String,
    id: String,
    branch: String,
    turn: Option<String>,
    group: Option<String>,
    request: Option<Submission>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Submission {
    request_id: String,
    id: String,
    branch: String,
}

fn record(request: &str, data: &str) -> Result<Record, Error> {
    let row: Record = serde_json::from_str(data).map_err(|_| Error::Invalid)?;
    if !data.trim_start().starts_with('{')
        || row.request_id != request
        || !key(&row.branch)
        || !(key(&row.id) || row.id.is_empty() && row.branch == "root")
        || row.group.as_deref().is_some_and(|group| !key(group))
        || row
            .turn
            .as_deref()
            .is_some_and(|turn| !key(turn) || row.id.is_empty())
        || row.request.as_ref().is_some_and(|s| {
            s.request_id != request
                || s.branch != row.branch
                || (!s.id.is_empty() && s.id != row.id)
        })
    {
        return Err(Error::Invalid);
    }
    Ok(row)
}

fn digest(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    })
}

/// The workspace enforces permissions and file types. A publication may
/// describe a home path or a managed name, never a traversal or file body.
fn valid_paths(paths: &str) -> bool {
    let Ok(items) = serde_json::from_str::<Vec<Map<String, Value>>>(paths) else {
        return false;
    };
    if !(1..=6).contains(&items.len()) {
        return false;
    }
    let mut names = HashSet::new();
    items.iter().all(|item| {
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            return false;
        };
        let local = name.strip_prefix("~/").or_else(|| name.strip_prefix('/'));
        item.len() == 3
            && name.encode_utf16().count() <= 512
            && !name.contains('\\')
            && !name.chars().any(char::is_control)
            && (local.is_some() || !name.contains('/'))
            && local
                .unwrap_or(name)
                .split('/')
                .all(|s| !s.trim().is_empty() && !matches!(s, "." | ".."))
            && names.insert(name.to_lowercase())
            && item.get("before").is_some_and(|v| v.is_null() || digest(v))
            && item.get("after").is_some_and(digest)
    })
}

/// New chats have no ID until the first turn is saved. Once bound, a job
/// must never be reassigned to another chat, branch or turn.
fn queued(
    db: &Connection,
    request: &str,
    id: &str,
    branch: &str,
    stamp: i64,
) -> Result<bool, Error> {
    if !key(id) || !key(branch) || !(0..=MAX_SAFE_INTEGER).contains(&stamp) {
        return Err(Error::Invalid);
    }
    let matched = db
        .query_row(
            "SELECT (chat IS '' OR chat IS ?2) AND branch IS ?3 AND turn IS NULL
           FROM owner_jobs WHERE request=?1",
            (request, id, branch),
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    match matched {
        Some(false) => Err(Error::Invalid),
        _ => Ok(matched.is_some()),
    }
}

fn receipt(
    db: &Connection,
    request: &str,
    id: &str,
    branch: &str,
    turn: &str,
    stamp: i64,
) -> Result<usize, Error> {
    let has_job = queued(db, request, id, branch, stamp)?;
    if !key(turn)
        || !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM chats c JOIN turns t ON t.chat=c.id
         WHERE c.id=?1 AND t.branch=?2 AND t.id=?3)",
            (id, branch, turn),
            |row| row.get::<_, bool>(0),
        )?
    {
        return Err(Error::Invalid);
    }

    // Foreground file publications have an intent but no queue row. A
    // foreground chat with neither leaves no owner journal entry.
    let saved = db.execute(
        "UPDATE owner_receipts SET turn=?4, paths=NULL, stamp=?5
         WHERE request=?1 AND chat=?2 AND branch=?3 AND turn IS NULL",
        params![request, id, branch, turn, stamp],
    )?;
    if saved == 0 {
        if db.query_row(
            "SELECT EXISTS(SELECT 1 FROM owner_receipts WHERE request=?)",
            [request],
            |row| row.get::<_, bool>(0),
        )? {
            return Err(Error::Invalid);
        }
        if has_job {
            db.execute(
                "INSERT INTO owner_receipts(request,chat,branch,turn,stamp,paths) VALUES(?,?,?,?,?,NULL)",
                params![request, id, branch, turn, stamp],
            )?;
        }
    }
    if has_job {
        // Bind the entire group before a concurrent delete can observe it.
        db.execute(
            "UPDATE owner_jobs SET data=json_set(data,'$.id',?1)
             WHERE chat='' AND json_extract(data,'$.group')=
                (SELECT json_extract(data,'$.group') FROM owner_jobs WHERE request=?2)",
            (id, request),
        )?;
        db.execute(
            "UPDATE owner_jobs SET data=json_set(data,'$.id',?1,'$.turn',?2) WHERE request=?3",
            (id, turn, request),
        )?;
    }
    Ok(if has_job { 1 } else { saved })
}

pub(super) fn apply(db: &Connection, job: Job) -> Result<usize, Error> {
    match &job {
        Job::Purge { before } if !(-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(before) => {
            return Err(Error::Invalid);
        }
        Job::Enqueue { request, .. }
        | Job::Save { request, .. }
        | Job::Update { request, .. }
        | Job::Checkpoint { request, .. }
        | Job::Remove { request }
        | Job::Prepare { request, .. }
        | Job::Forget { request }
        | Job::Receipt { request, .. }
            if !key(request) =>
        {
            return Err(Error::Invalid);
        }
        _ => {}
    }
    Ok(match job {
        Job::Enqueue { request, data } => {
            #[derive(Deserialize)]
            struct Admission {
                path: Vec<String>,
                state: String,
            }
            let row = record(&request, &data)?;
            let Admission { path, state } =
                serde_json::from_str(&data).map_err(|_| Error::Invalid)?;
            if row.turn.is_some()
                || row.request.is_none()
                || !matches!(state.as_str(), "queued" | "paused")
            {
                return Err(Error::Invalid);
            }
            let claimed = db
                .prepare_cached(
                    "SELECT 1 FROM owner_jobs WHERE request=?1
                 UNION ALL SELECT 1 FROM owner_receipts WHERE request=?1",
                )?
                .exists([&request])?;
            if claimed || !super::prompt::matches_path(db, &row.id, &row.branch, &path)? {
                return Ok(0);
            }
            db.execute(
                "INSERT INTO owner_jobs(request,data) VALUES(?,?)",
                (request, data),
            )?
        }
        Job::Save { request, data } => {
            if record(&request, &data)?.turn.is_some() {
                return Err(Error::Invalid);
            }
            db.execute(
                "INSERT INTO owner_jobs(request,data) VALUES(?,?)",
                (request, data),
            )?
        }
        Job::Update { request, data } => {
            let row = record(&request, &data)?;
            // A stale scheduler snapshot can arrive after a turn commits.
            // Keep the database bindings, and never upsert a deleted job.
            db.execute(
                "UPDATE owner_jobs SET data=json_patch(?1, CASE
                   WHEN turn IS NOT NULL THEN json_object('id',chat,'turn',turn)
                   WHEN chat<>'' THEN json_object('id',chat)
                   ELSE '{}' END)
                 WHERE request=?2 AND branch=?3 AND (?4 IS NULL OR turn IS ?4)
                   AND (chat='' OR ?5='' OR chat=?5)",
                params![data, request, row.branch, row.turn, row.id],
            )?
        }
        Job::Checkpoint { request, seq } => {
            if !(0..=MAX_SAFE_INTEGER).contains(&seq) {
                return Err(Error::Invalid);
            }
            db.execute(
                "UPDATE owner_jobs SET data=json_set(data,'$.seq',?) WHERE request=?",
                (seq, request),
            )?
        }
        Job::Remove { request } => {
            db.execute("DELETE FROM owner_jobs WHERE request=?", [request])?
        }
        Job::Prepare {
            request,
            id,
            branch,
            stamp,
            paths,
        } => {
            queued(db, &request, &id, &branch, stamp)?;
            if !valid_paths(&paths) {
                return Err(Error::Invalid);
            }
            db.execute(
                "INSERT INTO owner_receipts(request,chat,branch,turn,stamp,paths) VALUES(?,?,?,NULL,?,?)",
                params![request, id, branch, stamp, paths],
            )?
        }
        Job::Forget { request } => db.execute(
            "DELETE FROM owner_receipts WHERE turn IS NULL AND request=?",
            [request],
        )?,
        Job::Purge { before } => {
            db.execute("DELETE FROM owner_receipts WHERE stamp<?", [before])?
        }
        Job::Receipt {
            request,
            id,
            branch,
            turn,
            stamp,
        } => return receipt(db, &request, &id, &branch, &turn, stamp),
    })
}

/// Called after the new branch and turn collections have been written.
pub(super) fn prune(db: &Connection, id: &str) -> Result<(), Error> {
    for table in ["owner_jobs", "owner_receipts"] {
        db.execute(
            &format!("DELETE FROM {table} WHERE chat=?1 AND (
              (branch<>'root' AND branch NOT IN (SELECT json_extract(data,'$.id') FROM branches WHERE chat=?1))
              OR (turn IS NOT NULL AND turn NOT IN (SELECT id FROM turns WHERE chat=?1)))"),
            [id],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE owner_jobs(request TEXT PRIMARY KEY, data TEXT NOT NULL,
               chat TEXT AS (json_extract(data,'$.id')),
               branch TEXT AS (json_extract(data,'$.branch')),
               turn TEXT AS (json_extract(data,'$.turn'))) STRICT;
             CREATE TABLE owner_receipts(request TEXT PRIMARY KEY, chat TEXT NOT NULL,
               branch TEXT NOT NULL, turn TEXT, stamp INTEGER NOT NULL, paths TEXT) STRICT;
             CREATE TABLE chats(id TEXT);
             CREATE TABLE turns(chat TEXT, branch TEXT, id TEXT);
             CREATE TABLE branches(chat TEXT, data TEXT);
             INSERT INTO chats VALUES ('chat');
             INSERT INTO turns VALUES ('chat','root','first'),('chat','fork','second');
             BEGIN IMMEDIATE;",
        )
        .unwrap();
        db
    }

    fn row(key: &str) -> String {
        r#"{"requestId":"_","id":"","branch":"root","group":"g","seq":0,
            "request":{"requestId":"_","id":"","branch":"root","question":"\ud800"}}"#
            .replace("\"_\"", &format!("\"{key}\""))
    }

    #[test]
    fn stale_updates_preserve_the_binding_and_never_resurrect_a_pruned_job() {
        let db = fixture();
        for key in ["a", "b"] {
            assert_eq!(
                apply(
                    &db,
                    Job::Save {
                        request: key.into(),
                        data: row(key)
                    }
                ),
                Ok(1)
            );
        }
        assert_eq!(receipt(&db, "a", "chat", "root", "first", 1), Ok(1));
        for key in ["a", "b"] {
            assert_eq!(
                apply(
                    &db,
                    Job::Update {
                        request: key.into(),
                        data: row(key).replace(r#""id":"""#, r#""id":"other""#)
                    }
                ),
                Ok(0)
            );
            assert_eq!(
                apply(
                    &db,
                    Job::Update {
                        request: key.into(),
                        data: row(key)
                    }
                ),
                Ok(1)
            );
        }
        assert_eq!(
            apply(
                &db,
                Job::Checkpoint {
                    request: "a".into(),
                    seq: 7
                }
            ),
            Ok(1)
        );
        let data: String = db
            .query_row(
                "SELECT data FROM owner_jobs WHERE request='a' AND chat='chat'
            AND turn='first' AND json_extract(data,'$.seq')=7",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(data.contains(r"\ud800"));
        db.execute("DELETE FROM turns", []).unwrap();
        prune(&db, "chat").unwrap();
        assert_eq!(
            apply(
                &db,
                Job::Update {
                    request: "a".into(),
                    data: row("a")
                }
            ),
            Ok(0)
        );
        assert_eq!(
            db.query_row(
                "SELECT request FROM owner_jobs WHERE chat='chat'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "b"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM owner_receipts", [], |r| r
                .get::<_, usize>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn foreground_intent_can_only_acknowledge_its_own_saved_destination() {
        let db = fixture();
        let paths = format!(
            r#"[{{"name":"~/тест.py","before":null,"after":"{}"}}]"#,
            "a".repeat(64)
        );
        assert_eq!(
            apply(
                &db,
                Job::Prepare {
                    request: "a".into(),
                    id: "chat".into(),
                    branch: "root".into(),
                    stamp: 1,
                    paths
                }
            ),
            Ok(1)
        );
        for (chat, branch, turn) in [
            ("none", "root", "first"),
            ("chat", "root", "second"),
            ("chat", "fork", "second"),
        ] {
            assert_eq!(
                receipt(&db, "a", chat, branch, turn, 2),
                Err(Error::Invalid)
            );
        }
        assert_eq!(receipt(&db, "a", "chat", "root", "first", 2), Ok(1));
        assert_eq!(
            receipt(&db, "a", "chat", "root", "first", 2),
            Err(Error::Invalid)
        );
        assert_eq!(
            apply(
                &db,
                Job::Forget {
                    request: "a".into()
                }
            ),
            Ok(0)
        );
        assert_eq!(
            db.query_row(
                "SELECT turn FROM owner_receipts WHERE paths IS NULL",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "first"
        );
        assert_eq!(apply(&db, Job::Purge { before: 2 }), Ok(0));
        assert_eq!(apply(&db, Job::Purge { before: 3 }), Ok(1));
        assert_eq!(receipt(&db, "b", "chat", "root", "first", 3), Ok(0));
    }

    #[test]
    fn malformed_payloads_cannot_pollute_the_queue_or_recovery_list() {
        for data in [
            "null",
            "{}",
            &row("other"),
            &row("a").replace(
                r#""requestId":"a","id":"","branch":"root","question""#,
                r#""requestId":"b","id":"","branch":"root","question""#,
            ),
        ] {
            assert!(matches!(record("a", data), Err(Error::Invalid)));
        }
        let file = format!(
            r#"{{"name":"test.py","before":null,"after":"{}"}}"#,
            "f".repeat(64)
        );
        assert!(!valid_paths("[]"));
        assert!(!valid_paths(&format!("[{file},{file}]")));
        assert!(!valid_paths(&format!(
            "[{}]",
            file.replace("test.py", "~/../test.py")
        )));
        assert!(!valid_paths(&format!(
            "[{}]",
            file.replace(&"f".repeat(64), "raw script")
        )));
    }
}
