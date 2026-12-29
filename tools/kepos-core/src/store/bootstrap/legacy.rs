//! One source per step keeps memory and host acknowledgement time bounded.
//! Only names present in the transaction's manifest can reach the filesystem.
use super::{Bootstrap, Error, Fingerprint, Import, Project, Step};
use crate::store::{document, records};
use serde_json::{Value, json};
use std::fs::File;
use std::io::Read;
use std::path::Path;

const MAX_FILE: u64 = 4 * 1024 * 1024;

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn open(path: &Path) -> Result<File, Error> {
    use rustix::fs::{Mode, OFlags, open};
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    open(path, flags, Mode::empty())
        .map(File::from)
        .map_err(|_| Error::Unavailable)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn open(_: &Path) -> Result<File, Error> {
    Err(Error::Unavailable)
}

impl Fingerprint {
    fn read(&self, path: &Path) -> Result<String, Error> {
        if self.bytes > MAX_FILE {
            return Err(Error::Limit);
        }
        let file = open(path)?;
        let check = || {
            let st = file.metadata().map_err(|_| Error::Unavailable)?;
            if !st.is_file() || Self::capture(&st)? != *self {
                return Err(Error::Unavailable);
            }
            Ok(())
        };
        check()?;
        let mut data = String::new();
        (&file)
            .take(MAX_FILE + 1)
            .read_to_string(&mut data)
            .map_err(|_| Error::Unavailable)?;
        check()?;
        if data.len() as u64 != self.bytes {
            return Err(Error::Unavailable);
        }
        Ok(data)
    }

    fn timestamp(&self) -> Result<i64, Error> {
        let nanos = match self.modified.duration_since(std::time::UNIX_EPOCH) {
            Ok(d) => d.as_nanos() as i128,
            Err(e) => -(e.duration().as_nanos() as i128),
        };
        nanos
            .div_euclid(1_000_000)
            .try_into()
            .map_err(|_| Error::Invalid)
    }
}

fn normalize(mut chat: Value, id: &str, updated: i64) -> Result<Step, Error> {
    if chat["id"].as_str() != Some(id) {
        return Err(Error::Invalid);
    }
    if !chat["createdAt"]
        .as_f64()
        .is_some_and(|n| n.abs() <= 8_640_000_000_000_000.)
    {
        chat["createdAt"] = updated.into();
        chat["estimatedDate"] = true.into();
    }
    for key in ["branches", "notes"] {
        if chat[key].is_null() {
            chat[key] = json!([]);
        }
        if !chat[key].is_array() {
            return Err(Error::Invalid);
        }
    }
    let turns = chat["turns"]
        .as_array_mut()
        .filter(|v| !v.is_empty())
        .ok_or(Error::Invalid)?;
    for (i, turn) in turns.iter_mut().enumerate() {
        if !turn["question"].is_string() || !turn["answer"].is_string() {
            return Err(Error::Invalid);
        }
        if turn["id"].is_null() {
            turn["id"] = format!("t{i}").into();
        }
        if turn["branch"].is_null() {
            turn["branch"] = "root".into();
        }
    }
    let data = chat.to_string();
    let summary = document::summary(&data)?;
    Ok(Step::Document {
        data,
        updated,
        summary,
    })
}

impl Import<'_> {
    /// Preflight a catalog (None) or a chat ID before mutating SQLite. Only
    /// Incompatible allows the host to try the legacy JavaScript decoder.
    /// On a v1 database read the missing projection from SQLite exclusively.
    pub fn decode(&self, id: Option<&str>) -> Result<Step, Error> {
        self.profile.check()?;
        let Some(files) = &self.manifest else {
            let id = id.ok_or(Error::Invalid)?;
            let data = records::load(&self.tx, id)?;
            return Ok(Step::Refresh {
                id: id.into(),
                summary: document::summary(&data.to_string())?,
            });
        };
        let dir = &self.profile.directory;
        match id {
            None if !self.projects => {
                let rows = if let Some(file) = files.0.get("projects") {
                    let raw = file.read(&dir.join("projects"))?;
                    serde_json::from_str::<Vec<Project>>(&raw).map_err(|_| Error::Invalid)?
                } else {
                    Vec::new()
                };
                Ok(Step::Projects { rows })
            }
            Some(id) if self.projects && id != "projects" => {
                let file = files.0.get(id).ok_or(Error::Invalid)?;
                let raw = file.read(&dir.join(format!("{id}.json")))?;
                if !self
                    .tx
                    .query_row("SELECT json_valid(?)", [&raw], |r| r.get::<_, bool>(0))?
                {
                    return Err(Error::Invalid);
                }
                normalize(records::parse(&self.tx, &raw)?, id, file.timestamp()?)
            }
            _ => Err(Error::Invalid),
        }
    }
}

impl Bootstrap {
    /// Initialize an authorized profile without a Node process. If the archive
    /// needs a compatibility decoder the transaction rolls back in full.
    pub fn initialize(&self) -> Result<(), Error> {
        let mut tx = self.begin()?;
        let ids = if tx.is_new() {
            let catalog = tx.decode(None)?;
            tx = tx.apply(catalog)?;
            tx.manifest
                .as_ref()
                .ok_or(Error::Invalid)?
                .ids()
                .cloned()
                .collect::<Vec<_>>()
        } else {
            tx.tx.prepare("SELECT id FROM chats WHERE json_type(summary,'$.directions') IS NULL ORDER BY id")?
                .query_map([], |r| r.get::<_,String>(0))?.collect::<Result<Vec<_>,_>>()?
        };
        for id in ids {
            let step = tx.decode(Some(&id))?;
            tx = tx.apply(step)?;
        }
        tx.finish()
    }
}
