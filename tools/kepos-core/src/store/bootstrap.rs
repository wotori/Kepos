//! Atomic startup for a pinned, private SQLite file. The owner decodes old
//! documents and supplies UI projections. Rust owns the import manifest, schema,
//! row layout, verification, marker and commit. No source file is modified.
//! A step consumes the guard so a rejected document can never be skipped.
use super::{APP, Error, Identity, Reader, SCHEMA, writer::Project};
use rusqlite::{Connection, Transaction, TransactionBehavior, params};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

pub struct Bootstrap {
    profile: Reader,
    db: Connection,
}

pub struct Import<'a> {
    profile: &'a Reader,
    tx: Transaction<'a>,
    manifest: Option<Manifest>,
    projects: bool,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Step {
    Projects {
        rows: Vec<Project>,
    },
    /// A normalized, compact JSON document. Keep it opaque on the wire so
    /// extension fields with escaped UTF-16 code units survive intact.
    Document {
        data: String,
        updated: i64,
        #[serde(default)]
        summary: String,
    },
    Refresh {
        id: String,
        #[serde(default)]
        summary: String,
    },
}

// Include the catalog and source identities, so replacing a file while a
// different conversation is being imported cannot silently mark it migrated.
#[derive(PartialEq, Eq)]
struct Manifest(BTreeMap<String, Fingerprint>);

#[derive(PartialEq, Eq)]
struct Fingerprint {
    bytes: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    file: (u64, u64),
}

impl Manifest {
    fn ids(&self) -> impl Iterator<Item = &String> {
        self.0.keys().filter(|name| name.as_str() != "projects")
    }
}

fn manifest(dir: &Path) -> Result<Manifest, Error> {
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(dir).map_err(|_| Error::Unavailable)? {
        let entry = entry.map_err(|_| Error::Unavailable)?;
        let name = entry.file_name();
        let id = if let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".json"))
            && id.len() == 36
            && id
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        {
            id
        } else if name == "projects" {
            "projects"
        } else {
            continue;
        };
        let st = entry.metadata().map_err(|_| Error::Unavailable)?;
        files.insert(
            id.to_owned(),
            Fingerprint {
                bytes: st.len(),
                modified: st.modified().map_err(|_| Error::Unavailable)?,
                #[cfg(unix)]
                file: {
                    use std::os::unix::fs::MetadataExt;
                    (st.dev(), st.ino())
                },
            },
        );
    }
    Ok(Manifest(files))
}

fn marker_exists(dir: &Path) -> Result<bool, Error> {
    match fs::symlink_metadata(dir.join("kepos.sqlite.migrated")) {
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Ok(info) if info.is_file() => Ok(true),
        _ => Err(Error::Unavailable),
    }
}

impl Bootstrap {
    pub fn open(dir: &Path, expected: Identity) -> Result<Self, Error> {
        let profile = Reader::open(dir, expected)?;
        let db = profile.connect(true)?;
        Ok(Self { profile, db })
    }

    pub fn begin(&self) -> Result<Import<'_>, Error> {
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        self.profile.check()?;
        let app: i64 = tx.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let marker = marker_exists(&self.profile.directory)?;
        let manifest = match (app, version) {
            (APP, SCHEMA) => None,
            (0, 0) => {
                if tx
                    .prepare("SELECT 1 FROM sqlite_schema LIMIT 1")?
                    .exists([])?
                {
                    return Err(Error::Invalid);
                }
                if marker {
                    return Err(Error::Missing);
                }
                let ids = manifest(&self.profile.directory)?;
                tx.execute_batch(include_str!("schema.sql"))?;
                Some(ids)
            }
            _ => return Err(Error::Invalid),
        };
        tx.execute_batch(include_str!("jobs.sql"))?;
        Ok(Import {
            profile: &self.profile,
            tx,
            manifest,
            projects: false,
        })
    }
}

impl Import<'_> {
    pub fn is_new(&self) -> bool {
        self.manifest.is_some()
    }

    pub fn apply(mut self, step: Step) -> Result<Self, Error> {
        self.profile.check()?;
        match step {
            Step::Projects { rows } if self.is_new() && !self.projects => {
                replace_projects(&self.tx, &rows)?;
                self.projects = true;
            }
            Step::Document {
                data,
                updated,
                summary,
            } if self.projects => {
                let summary = if summary.is_empty() {
                    super::document::summary(&data)?
                } else {
                    summary
                };
                let id = insert(&self.tx, &data, updated, &summary)?;
                if !self
                    .manifest
                    .as_ref()
                    .is_some_and(|files| files.0.contains_key(&id))
                {
                    return Err(Error::Invalid);
                }
            }
            Step::Refresh { id, summary } if !self.is_new() => {
                let summary = if summary.is_empty() {
                    let data = super::records::load(&self.tx, &id)?;
                    super::document::summary(&data.to_string())?
                } else {
                    summary
                };
                if self.tx.execute(
                    "UPDATE chats SET summary=?1 WHERE id=?2 AND json_type(summary,'$.directions') IS NULL
                     AND json_extract(?1,'$.row.id') IS ?2 AND json_type(?1,'$.directions')='object'
                     AND json_extract(?1,'$.row.questions')=(SELECT count(*) FROM turns WHERE chat=?2)",
                    params![summary, id])? != 1 {
                    return Err(Error::Invalid);
                }
            }
            _ => return Err(Error::Invalid),
        }
        Ok(self)
    }

    pub fn finish(self) -> Result<(), Error> {
        let dir = &self.profile.directory;
        if let Some(files) = self.manifest {
            if !self.projects || marker_exists(dir)? {
                return Err(Error::Invalid);
            }
            let ids = self
                .tx
                .prepare("SELECT id FROM chats")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<BTreeSet<_>, _>>()?;
            if !ids.iter().eq(files.ids())
                || files != manifest(dir)?
                || self
                    .tx
                    .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))?
                    != "ok"
                || self.tx.prepare("PRAGMA foreign_key_check")?.exists([])?
            {
                return Err(Error::Invalid);
            }
            self.tx.execute(
                "INSERT INTO messages(messages,rank) VALUES('integrity-check',1)",
                [],
            )?;
            self.tx.pragma_update(None, "application_id", APP)?;
            self.tx.pragma_update(None, "user_version", SCHEMA)?;
        }
        if self
            .tx
            .prepare("SELECT 1 FROM chats WHERE json_type(summary,'$.directions') IS NULL LIMIT 1")?
            .exists([])?
        {
            return Err(Error::Invalid);
        }
        self.profile.verify(&self.tx)?;
        self.tx.commit()?;
        self.profile.check()?;
        // Never mark an uncommitted import. A crash here leaves a complete
        // v1 database; the next open repairs the marker without replaying it.
        if !marker_exists(dir)? {
            let mut opts = fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            if let Err(e) = opts.open(dir.join("kepos.sqlite.migrated"))
                && (e.kind() != ErrorKind::AlreadyExists || !marker_exists(dir)?)
            {
                return Err(Error::Unavailable);
            }
        }
        Ok(())
    }
}

fn replace_projects(db: &Connection, rows: &[Project]) -> Result<(), Error> {
    let mut put = db.prepare("INSERT INTO projects(id,position,name) VALUES(?,?,?)")?;
    for (i, p) in rows.iter().enumerate() {
        if p.id.is_empty() || p.name.trim().is_empty() || p.name.encode_utf16().count() > 80 {
            return Err(Error::Invalid);
        }
        put.execute(params![p.id, i, p.name])?;
    }
    let mut stmt = db.prepare("SELECT id,name FROM projects ORDER BY position")?;
    let mut saved = stmt.query([])?;
    for p in rows {
        let row = saved.next()?.ok_or(Error::Invalid)?;
        if row.get::<_, String>(0)? != p.id || row.get::<_, String>(1)? != p.name {
            return Err(Error::Invalid);
        }
    }
    if saved.next()?.is_some() {
        return Err(Error::Invalid);
    }
    Ok(())
}

fn insert(db: &Connection, data: &str, updated: i64, summary: &str) -> Result<String, Error> {
    let id: String = db.query_row(
        "SELECT json_extract(?1,'$.id') WHERE json_valid(?1)
         AND json_type(?1,'$.id')='text' AND json_array_length(?1,'$.turns')>0
         AND json_type(?1,'$.branches')='array' AND json_type(?1,'$.notes')='array'
         AND coalesce(json_type(?1,'$.topics'),'array')='array'
         AND json_extract(?2,'$.row.id')=json_extract(?1,'$.id')
         AND json_extract(?2,'$.row.questions')=json_array_length(?1,'$.turns')",
        (data, summary),
        |r| r.get(0),
    )?;
    // Empty topics and absent topics encode distinct reflection states.
    db.execute(
        "INSERT INTO chats(id,updated,metadata,summary)
         SELECT ?1,?2,CASE WHEN json_array_length(?3,'$.topics')=0
           THEN json_remove(?3,'$.turns','$.branches','$.notes')
           ELSE json_remove(?3,'$.turns','$.branches','$.notes','$.topics') END,?4",
        params![id, updated, data, summary],
    )?;
    for table in ["turns", "branches", "notes", "topics"] {
        let count = db.execute(
            &format!(
                "INSERT INTO {table}(chat,position,data)
             SELECT ?1,key,value FROM json_each(?2,'$.{table}') WHERE type='object' ORDER BY key"
            ),
            (&id, data),
        )?;
        // Compare all raw rows against their source, without parsing them
        // into a more restrictive Unicode or number representation.
        let matches: usize = db.query_row(
            &format!(
                "SELECT count(*) FROM json_each(?2,'$.{table}') j
             CROSS JOIN {table} t ON t.chat=?1 AND t.position=j.key AND t.data=j.value"
            ),
            (&id, data),
            |r| r.get(0),
        )?;
        let expected: usize = db.query_row(
            &format!("SELECT coalesce(json_array_length(?,'$.{table}'),0)"),
            [data],
            |r| r.get(0),
        )?;
        if count != expected || matches != expected {
            return Err(Error::Invalid);
        }
    }
    Ok(id)
}
