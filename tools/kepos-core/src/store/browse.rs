//! Read-only API shared by the private host and standalone clients.
//! The caller authorizes the profile. A request cannot choose a database,
//! supply SQL, start a model or execute any of the writer commands.
use super::{Error, Query, Reader, Snapshot, records, writer::Project};
use crate::library::view;
use regex::Regex;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::LazyLock;

#[derive(Debug, Deserialize)]
#[serde(tag = "route", content = "data", deny_unknown_fields)]
pub enum Request {
    #[serde(rename = "/sessions")]
    Sessions {
        #[serde(default, rename = "includeArchive")]
        include_archive: bool,
    },
    #[serde(rename = "/search")]
    Search { query: String },
    #[serde(rename = "/read")]
    Read {
        id: String,
        #[serde(default = "root")]
        branch: String,
    },
    #[serde(rename = "/graph")]
    Graph {
        id: String,
        #[serde(default, rename = "withThoughts")]
        detailed: bool,
    },
}

fn root() -> String {
    "root".into()
}

fn key(s: &str) -> Result<(), Error> {
    if s.is_empty() || s.encode_utf16().take(513).count() > 512 {
        return Err(Error::Invalid);
    }
    Ok(())
}

fn terms(query: &str) -> Result<Vec<String>, Error> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+").unwrap());
    if query.encode_utf16().take(201).count() > 200 {
        return Err(Error::Invalid);
    }
    Ok(WORD
        .find_iter(query)
        .map(|w| w.as_str().to_owned())
        .collect())
}

// Projects are labels on chats. Removing a label must not remove the chat.
// A damaged registry leaves the history readable with an explicit warning.
fn sessions(entries: Vec<Value>, mut projects: Vec<Value>) -> Result<Snapshot, Error> {
    let mut ids = HashSet::new();
    let valid = projects.iter().all(|row| {
        let Ok(project) = serde_json::from_value::<Project>(row.clone()) else {
            return false;
        };
        project.validate().is_ok() && ids.insert(project.id)
    });
    if !valid {
        ids.clear();
        projects.clear();
    }
    let mut chats = Vec::with_capacity(entries.len());
    for mut entry in entries {
        let mut row = entry.get_mut("row").ok_or(Error::Incompatible)?.take();
        let data = row.as_object_mut().ok_or(Error::Incompatible)?;
        for name in ["labels", "directions"] {
            if let Some(value) = entry.get_mut(name)
                && !value.is_null()
            {
                data.insert(name.into(), value.take());
            }
        }
        if data
            .get("project")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty() && !ids.contains(id))
        {
            data.remove("project");
        }
        chats.push(row);
    }
    Ok(Snapshot::Sessions {
        chats,
        projects,
        project_error: (!valid).then_some(true),
    })
}

pub(super) fn read(db: &Connection, request: Request) -> Result<Snapshot, Error> {
    match request {
        Request::Sessions { include_archive } => {
            let (entries, projects) = records::navigation(db, include_archive)?;
            sessions(entries, projects)
        }
        Request::Read { id, branch } => {
            key(&id)?;
            key(&branch)?;
            records::conversation(db, &id, &branch)
        }
        Request::Graph { id, detailed } => {
            key(&id)?;
            let mut snapshot = records::graph(db, id, detailed)?;
            if let Snapshot::Graph { graph, .. } = &mut snapshot {
                view::layout(graph);
            }
            Ok(snapshot)
        }
        Request::Search { query } => Ok(Snapshot::Results {
            hits: records::search(db, &terms(&query)?)?,
        }),
    }
}

impl Reader {
    /// Open an existing private database only. Never bootstrap, migrate, or
    /// substitute another file if this history is missing or gets replaced.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub fn local() -> Result<Self, Error> {
        use std::os::unix::fs::MetadataExt;
        let profile = crate::owner::local_profile().map_err(|_| Error::Unavailable)?;
        let dir = profile.join("conversations");
        let uid = rustix::process::getuid().as_raw();
        let expected = super::identity(&dir)?;
        for path in [&profile, &dir, &dir.join("kepos.sqlite")] {
            let st = std::fs::symlink_metadata(path).map_err(|_| Error::Unavailable)?;
            if st.file_type().is_symlink() || st.uid() != uid || st.mode() & 0o022 != 0 {
                return Err(Error::Unavailable);
            }
        }
        Self::open(&dir, expected)
    }

    /// One fresh read transaction per command. Strip internal proof data
    /// (the ownership outline, SQL identity and protocol envelope) for clients.
    pub fn browse(&self, request: Request) -> Result<Value, Error> {
        match self.snapshot(Query::Browse { request })? {
            Snapshot::Sessions {
                chats,
                projects,
                project_error,
            } => {
                let mut body = json!({});
                body["chats"] = Value::Array(chats);
                body["projects"] = Value::Array(projects);
                if let Some(flag) = project_error {
                    body["projectError"] = flag.into();
                }
                Ok(body)
            }
            Snapshot::View { chat, .. } => Ok(chat),
            Snapshot::Graph { graph, .. } => Ok(graph),
            Snapshot::Results { hits } => {
                let mut body = json!({});
                body["hits"] = Value::Array(hits);
                Ok(body)
            }
            _ => Err(Error::Invalid),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_four_read_commands() {
        for value in [
            json!({"route":"/sessions","data":{"sql":"no"}}),
            json!({"route":"/read","data":{"id":"a","branch":null}}),
            json!({"route":"/read","data":{"id":"a"},"path":"/tmp"}),
            json!({"route":"/graph","data":{"id":"a","withThoughts":1}}),
            json!({"route":"/search","data":{"words":[]}}),
            json!({"route":"/send","data":{}}),
            json!({"route":"/jobs","data":{"action":"resume"}}),
        ] {
            assert!(
                serde_json::from_value::<Request>(value.clone()).is_err(),
                "{value}"
            );
        }
    }
    #[test]
    fn search_counts_utf16_and_never_takes_an_fts_expression() {
        assert_eq!(
            terms("🔍 RS-485 Привет, 世界* '(3)'").unwrap(),
            ["RS", "485", "Привет", "世界", "3"]
        );
        assert!(terms(&"😀".repeat(100)).unwrap().is_empty());
        assert_eq!(terms(&"😀".repeat(101)), Err(Error::Invalid));
    }
    #[test]
    fn missing_or_broken_folders_do_not_hide_chats() {
        assert!(matches!(
            sessions(vec![json!("bad")], vec![]),
            Err(Error::Incompatible)
        ));
        let entry = json!({"row":{"id":"x","project":"p"},"labels":{"tags":["x"]},"directions":{"areas":["a"]}});
        let folder = json!({"id":"p","name":"Real"});
        for (folders, warning, visible) in [
            (vec![], None, false),
            (vec![folder.clone()], None, true),
            (vec![folder.clone(), folder.clone()], Some(true), false),
            (vec![json!({"id":"p","name":"  "})], Some(true), false),
        ] {
            let Snapshot::Sessions {
                chats,
                projects,
                project_error,
            } = sessions(vec![entry.clone()], folders).unwrap()
            else {
                panic!()
            };
            assert_eq!(project_error, warning);
            assert_eq!(projects.len(), usize::from(visible));
            assert_eq!(chats[0].get("project").is_some(), visible);
            assert_eq!(chats[0]["labels"], entry["labels"]);
            assert_eq!(chats[0]["directions"], entry["directions"]);
        }
    }
}
