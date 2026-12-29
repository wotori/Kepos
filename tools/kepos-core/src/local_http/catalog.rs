//! Model identities and discovery shared by the terminal, HTTP owner and
//! embedded clients. The ready list contains no local paths. File discovery
//! is a separate owner operation and never launches a model.
use super::{Error, Session, Target, http_client, metadata_with_timeout, remote, supports};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::Duration;

#[cfg(any(target_os = "linux", target_os = "macos"))]
mod disk;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub use disk::{FileModel, Scan, scan};

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Model {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

pub(crate) fn key(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))[..24].to_owned()
}

fn shard(stem: &str) -> Option<(&str, &str)> {
    let (left, total) = stem.rsplit_once("-of-")?;
    let (name, index) = left.rsplit_once('-')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(index) && digits(total)).then_some((name, index))
}

pub(super) fn gguf_stem(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    let Some(stem) = lower.strip_suffix(".gguf") else {
        return name;
    };
    &name[..shard(stem).map_or(stem.len(), |(n, _)| n.len())]
}

fn alias(raw: &str) -> Option<(&str, &str)> {
    let (file, label) = raw.strip_prefix("kepos-")?.split_once('-')?;
    (file.len() == 24
        && file
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && !label.is_empty()
        && !label.contains(['/', '\n', '\r', '\u{2028}', '\u{2029}']))
    .then_some((file, label))
}

/// Stable across restarts. Hash the entire server identity, even when two
/// different weights have the same visible basename.
pub fn llama_descriptor(raw: &str) -> Model {
    let alias = alias(raw);
    let label = alias.map(|(_, name)| name).unwrap_or_else(|| {
        gguf_stem(
            raw.trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or_default(),
        )
    });
    let mut remaining = 125usize;
    let name: String = label
        .chars()
        .filter(|c| !c.is_ascii_control())
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect();
    Model {
        id: format!("llama:{}:{name}", key(raw)),
        name: format!("llama.cpp · {name}"),
        file: alias.map(|(file, _)| file.to_owned()),
    }
}

pub(super) fn llama_name(models: &Value) -> Option<&str> {
    models["data"][0]["id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096)
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 160
        && !name.to_ascii_lowercase().contains("cloud")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_./:-".contains(&c))
}

pub(super) fn installed(row: &Value) -> Option<&str> {
    let name = row["name"].as_str()?;
    (valid_name(name)
        && !remote(row)
        && !remote(&row["details"])
        && row["digest"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 512)
        && row["size"].as_u64().unwrap_or_default() > 0
        && (row["capabilities"].is_null() || supports(row, "completion")))
    .then_some(name)
}

/// A stopped provider must not hide models from the other provider.
pub fn discover() -> Result<Vec<Model>, Error> {
    ready(super::port(8080), super::port(11434))
}

#[cfg(feature = "sqlite")]
pub(crate) fn active_llama() -> Option<String> {
    let data = metadata_with_timeout(
        http_client()
            .ok()?
            .get(format!("http://127.0.0.1:{}/v1/models", super::port(8080))),
        Duration::from_millis(1500),
    )
    .ok()?;
    if data["data"].as_array()?.len() != 1 {
        return None;
    }
    llama_name(&data).map(str::to_owned)
}

pub(super) fn ready(llama: u16, ollama: u16) -> Result<Vec<Model>, Error> {
    let client = http_client()?;
    let read = |port: u16, path: &str| {
        metadata_with_timeout(
            client.get(format!("http://127.0.0.1:{port}{path}")),
            Duration::from_millis(2500),
        )
        .ok()
    };
    let (list, tags) = std::thread::scope(|scope| {
        let handle = scope.spawn(|| read(llama, "/v1/models"));
        let tags = read(ollama, "/api/tags");
        (handle.join().ok().flatten(), tags)
    });
    let mut models = vec![];
    if let Some(raw) = list.as_ref().and_then(llama_name) {
        models.push(llama_descriptor(raw));
    }
    if let Some(rows) = tags.as_ref().and_then(|v| v["models"].as_array()) {
        for name in rows.iter().filter_map(installed).take(4096) {
            models.push(Model {
                id: format!("ollama:{name}"),
                name: format!("Ollama · {name}"),
                file: None,
            });
        }
    }
    Ok(models)
}

impl Session {
    /// Resolve a selection before handing the caller a tokenizer or a
    /// generation session. Bare "llama" is only for legacy saved selections.
    pub fn open_selected(id: &str, vision: bool) -> Result<Self, Error> {
        let target = if let Some(name) = id.strip_prefix("ollama:") {
            Target::Ollama {
                name: name.to_owned(),
                vision,
            }
        } else if id == "llama" || id.starts_with("llama:") {
            if vision {
                return Err(Error::Vision);
            }
            Target::Llama {}
        } else {
            return Err(Error::NotInstalled);
        };
        let session = Self::open(target)?;
        session.verify_selection(id)?;
        Ok(session)
    }

    pub(super) fn verify_selection(&self, id: &str) -> Result<(), Error> {
        let matches = match self.kind {
            super::Provider::Llama => {
                id == "llama" || llama_descriptor(&self.identity.model).id == id
            }
            super::Provider::Ollama => {
                id.strip_prefix("ollama:") == Some(self.identity.model.as_str())
            }
        };
        if !matches {
            return Err(Error::ModelChanged);
        }
        Ok(())
    }
}
