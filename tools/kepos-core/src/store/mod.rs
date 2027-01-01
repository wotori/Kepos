//! Optional local SQLite host adapter. Reads and writes have separate
//! entry points. The decision engine and the art players never open a database.
//! A host supplies an already authorized profile and pins the same database
//! file for the lifetime of the reader. No path, SQL or pragma comes from a client.

mod append;
mod bindings;
pub mod bootstrap;
pub mod browse;
mod compact;
mod document;
mod edit;
mod journal;
#[cfg(all(feature = "local-http", any(target_os = "linux", target_os = "macos")))]
pub mod native;
mod prompt;
mod records;
mod title;
mod topics;
pub mod writer;

use crate::library::tree;
use rusqlite::{Connection, OpenFlags, limits::Limit};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const MAX_BYTES: usize = 64 * 1024 * 1024;
pub const SCHEMA: i64 = 1;
const APP: i64 = 0x4b45504f;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Error {
    Stale,
    Missing,
    Branch,
    Invalid,
    Unavailable,
    Limit,
    Incompatible,
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::TooBig) {
            Self::Limit
        } else {
            Self::Unavailable
        }
    }
}

impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        // JavaScript can round-trip unpaired UTF-16 surrogates. Delegate
        // unsupported documents to the original owner without rewriting them.
        Self::Incompatible
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    // Decimal strings preserve large inode numbers across JavaScript.
    pub dev: String,
    pub ino: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ShareView {
    pub layout: String,
    pub structure: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    Browse {
        request: browse::Request,
    },
    Export {
        id: String,
        view: Option<ShareView>,
    },
    Index {},
    Title {
        id: String,
        branch: String,
        turn: String,
    },
    View {
        id: String,
        branch: String,
    },
    Graph {
        id: String,
        detailed: bool,
    },
    Reflection {
        id: String,
    },
    /// Fetch only the messages needed for a follow-up, in one snapshot.
    Prompt {
        id: String,
        branch: String,
        recall: bool,
    },
    /// Only read messages if the client's complete visible branch still
    /// matches the topology in this very read transaction.
    GuardedPrompt {
        id: String,
        branch: String,
        recall: bool,
        expected: Vec<String>,
    },
    /// Private host operation. The new question is never persisted here.
    Compose {
        id: String,
        branch: String,
        question: String,
        recall: bool,
        expected: Option<Vec<String>>,
    },
    Load {
        id: String,
        branch: Option<String>,
    },
    Search {
        words: Vec<String>,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Snapshot {
    Sessions {
        chats: Vec<Value>,
        projects: Vec<Value>,
        #[serde(rename = "projectError", skip_serializing_if = "Option::is_none")]
        project_error: Option<bool>,
    },
    Export {
        id: String,
        document: Value,
    },
    Title {
        id: String,
        request: Option<crate::library::title::Request>,
    },
    View {
        chat: Value,
        owners: Vec<Value>,
    },
    Graph {
        id: String,
        detailed: bool,
        graph: Value,
    },
    Reflection {
        id: String,
        guard: Option<String>,
        plan: crate::library::topics::Plan,
    },
    /// A sparse, read-only view. Never pass it to a document write command.
    Prompt {
        chat: Value,
        branch: String,
        selection: crate::lineage::Selection,
    },
    Composed {
        chat: Value,
        branch: String,
        selection: crate::lineage::Selection,
        prepared: Box<crate::library::conversation::Prepared>,
    },
    Index {
        entries: Vec<Value>,
        projects: Vec<Value>,
    },
    Chat {
        chat: Value,
        path: Option<Vec<usize>>,
    },
    Results {
        hits: Vec<Value>,
    },
}

/// Reject links, missing files and a replacement under the same name.
/// A missing optional sidecar is normal with a rollback journal.
fn identity(dir: &Path) -> Result<Identity, Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !fs::symlink_metadata(dir).is_ok_and(|st| st.is_dir()) {
            return Err(Error::Unavailable);
        }
        let file =
            |suffix: &str| match fs::symlink_metadata(dir.join(format!("kepos.sqlite{suffix}"))) {
                Ok(st) if st.is_file() && st.nlink() == 1 => Ok(Some(st)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                _ => Err(Error::Unavailable),
            };
        let st = file("")?.ok_or(Error::Unavailable)?;
        for suffix in ["-wal", "-shm", "-journal"] {
            file(suffix)?;
        }
        Ok(Identity {
            dev: st.dev().to_string(),
            ino: st.ino().to_string(),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        Err(Error::Unavailable)
    }
}

/// A fixed-profile reader. There is deliberately no constructor accepting
/// a database name or arbitrary connection options.
#[derive(Clone)]
pub struct Reader {
    directory: PathBuf,
    expected: Identity,
    // Informational only. All clients and workers of one profile share
    // this indicator. The directory lease still authorizes each operation.
    model_busy: std::sync::Arc<std::sync::atomic::AtomicBool>,
    // At most one local foreground answer is streaming per model slot.
    #[cfg(all(feature = "web-host", any(target_os = "linux", target_os = "macos")))]
    live_reply: std::sync::Arc<std::sync::Mutex<Option<native::LiveReply>>>,
    // Requests share one local autonomy controller. The background owner
    // downgrades this handle so it cannot keep its own permission alive.
    #[cfg(all(feature = "web-host", any(target_os = "linux", target_os = "macos")))]
    life_worker: std::sync::Arc<std::sync::Mutex<Option<native::LifeWorker>>>,
}

impl Reader {
    pub fn open(directory: &Path, expected: Identity) -> Result<Self, Error> {
        if identity(directory)? != expected {
            return Err(Error::Unavailable);
        }
        let directory = directory.canonicalize().map_err(|_| Error::Unavailable)?;
        Ok(Self {
            directory,
            expected,
            model_busy: Default::default(),
            #[cfg(all(feature = "web-host", any(target_os = "linux", target_os = "macos")))]
            live_reply: Default::default(),
            #[cfg(all(feature = "web-host", any(target_os = "linux", target_os = "macos")))]
            life_worker: Default::default(),
        })
    }

    fn check(&self) -> Result<(), Error> {
        if identity(&self.directory)? != self.expected {
            return Err(Error::Unavailable);
        }
        Ok(())
    }

    fn connect(&self, writable: bool) -> Result<Connection, Error> {
        self.check()?;
        let mode = if writable {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        } else {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        };
        let db = Connection::open_with_flags(
            self.directory.join("kepos.sqlite"),
            mode | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
        )?;
        self.check()?;
        if db.is_readonly("main")? == writable {
            return Err(Error::Unavailable);
        }
        db.busy_timeout(Duration::from_secs(if writable { 5 } else { 3 }))?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_BYTES as i32)?;
        db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;")?;
        if writable {
            db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;")?;
        } else {
            db.execute_batch("PRAGMA query_only=ON;")?;
        }
        Ok(db)
    }

    fn verify(&self, db: &Connection) -> Result<(), Error> {
        let app: i64 = db.query_row("PRAGMA application_id", [], |row| row.get(0))?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if app != APP || version != SCHEMA {
            return Err(Error::Invalid);
        }
        self.check()
    }

    pub fn snapshot(&self, query: Query) -> Result<Snapshot, Error> {
        let mut db = self.connect(false)?;
        let tx = db.transaction()?;
        self.verify(&tx)?;
        let result = match query {
            Query::Browse { request } => browse::read(&tx, request)?,
            Query::Title { id, branch, turn } => title::read(&tx, id, &branch, &turn)?,
            Query::View { id, branch } => records::conversation(&tx, &id, &branch)?,
            Query::Graph { id, detailed } => records::graph(&tx, id, detailed)?,
            Query::Export { id, view } => records::export(&tx, id, view)?,
            Query::Reflection { id } => topics::read(&tx, id)?,
            Query::Prompt { id, branch, recall } => prompt::read(&tx, id, branch, recall, None)?,
            Query::GuardedPrompt {
                id,
                branch,
                recall,
                expected,
            } => prompt::read(&tx, id, branch, recall, Some(&expected))?,
            Query::Compose {
                id,
                branch,
                question,
                recall,
                expected,
            } => prompt::compose(&tx, id, branch, &question, recall, expected.as_deref())?,
            Query::Index {} => {
                let (entries, projects) = records::index(&tx)?;
                Snapshot::Index { entries, projects }
            }
            Query::Load { id, branch } => {
                let chat = records::load(&tx, &id)?;
                if chat["id"].as_str() != Some(id.as_str()) {
                    return Err(Error::Invalid);
                }
                let path = branch
                    .as_deref()
                    .map(|name| select_branch(&chat, name))
                    .transpose()?;
                Snapshot::Chat { chat, path }
            }
            Query::Search { words } => Snapshot::Results {
                hits: records::search(&tx, &words)?,
            },
        };
        tx.commit()?;
        self.check()?;
        Ok(result)
    }
}

fn select_branch(chat: &Value, name: &str) -> Result<Vec<usize>, Error> {
    tree::path(chat, name).map_err(|e| match e {
        tree::Error::Branch => Error::Branch,
        _ => Error::Incompatible,
    })
}
