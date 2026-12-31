//! Resident models, admission and explicit unload. Only two fixed local
//! providers are reachable. The host owns the exclusive model slot and
//! supplies fresh process observations, never a PID from the client.
//! A llama permit still requires the host to recheck the same process.
//! The library never sends an OS signal.
use super::{Client, Error, MAX_SAFE, catalog, http_client, post, read_metadata};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[cfg(test)]
mod tests;

const TIMEOUT: Duration = Duration::from_millis(1800);
const MAX_ROWS: usize = 1024;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Process {
    pub identity: String,
    pub name: String,
    pub listener: bool,
    pub trusted: bool,
    pub rss: Option<u64>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Online,
    Offline,
    Unknown,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    Busy,
    Unverified,
    Stale,
    Unconfirmed,
    Pending,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Engine {
    Ollama,
    Llama,
    Starting,
    Other,
}

#[derive(Debug, Serialize)]
pub struct Row {
    pub id: String,
    /// llama.cpp uses a service ID for release, but selection requires the
    /// exact catalog identity of the single model reported by the listener.
    #[serde(skip)]
    pub catalog_id: Option<String>,
    pub key: String,
    pub name: String,
    pub engine: Engine,
    pub bytes: Option<u64>,
    pub weights: Option<u64>,
    /// Reuse an existing Ollama allocation for opportunistic work only.
    #[serde(skip)]
    pub resident_window: Option<u64>,
    pub reason: Option<Refusal>,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub rows: Vec<Row>,
    pub ollama: Status,
    pub llama: Status,
    pub processes: bool,
}

#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    Use,
    Load,
    Automatic,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allow,
    Confirm,
    Defer,
    Occupied,
}

impl Snapshot {
    /// Background analysis must never wake a model. Starting a new llama
    /// server cannot replace an existing listener, even with confirmation.
    pub fn admit(&self, selected: &str, purpose: Purpose, allow_multiple: bool) -> Decision {
        let target = if matches!(purpose, Purpose::Load) || selected.starts_with("llama:") {
            "llama"
        } else {
            selected
        };
        let resident = self.rows.iter().any(|r| r.id == target);
        match purpose {
            Purpose::Automatic if !resident => Decision::Defer,
            Purpose::Load if resident => Decision::Occupied,
            _ if !resident && !self.rows.is_empty() && !allow_multiple => Decision::Confirm,
            _ => Decision::Allow,
        }
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Release {
    Released,
    StopLlama { identity: String },
}

fn size(value: Option<u64>) -> Option<u64> {
    value.filter(|n| (1..=MAX_SAFE).contains(n))
}
fn short(raw: &str) -> String {
    let label = raw
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default();
    let mut remaining = 180usize;
    catalog::gguf_stem(label)
        .chars()
        .filter(|c| !c.is_ascii_control())
        .take_while(|c| {
            if c.len_utf16() > remaining {
                return false;
            }
            remaining -= c.len_utf16();
            true
        })
        .collect()
}
fn key(parts: Value) -> String {
    catalog::key(&parts.to_string())
}
fn valid_key(s: &str) -> bool {
    s.len() == 24
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn owner(procs: &[Process]) -> Option<&Process> {
    let mut listeners = procs.iter().filter(|p| p.listener);
    listeners
        .next()
        .filter(|p| valid_key(&p.identity) && listeners.next().is_none())
}
fn status(error: &reqwest::Error) -> Status {
    use std::error::Error as _;
    let mut cause = error.source();
    while let Some(err) = cause {
        if err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::ConnectionRefused)
        {
            return Status::Offline;
        }
        cause = err.source();
    }
    Status::Unknown
}

type Probe = Result<Vec<Value>, Status>;

pub struct Manager {
    client: Client,
    llama: String,
    ollama: String,
}

impl Manager {
    pub fn local() -> Result<Self, Error> {
        Self::connect(super::port(8080), super::port(11434))
    }
    fn connect(llama: u16, ollama: u16) -> Result<Self, Error> {
        Ok(Self {
            client: http_client()?,
            llama: format!("http://127.0.0.1:{llama}"),
            ollama: format!("http://127.0.0.1:{ollama}"),
        })
    }

    fn probe(&self, base: &str, path: &str, field: Option<&str>) -> Probe {
        let response = self
            .client
            .get(format!("{base}{path}"))
            .timeout(TIMEOUT)
            .send()
            .map_err(|e| status(&e))?;
        if !response.status().is_success() {
            return Err(Status::Unknown);
        }
        let mut data = read_metadata(response).map_err(|_| Status::Unknown)?;
        let value = if let Some(field) = field {
            data.get_mut(field).ok_or(Status::Unknown)?.take()
        } else {
            data
        };
        match value {
            Value::Array(rows) if rows.len() <= MAX_ROWS => Ok(rows),
            _ => Err(Status::Unknown),
        }
    }

    fn idle(&self) -> Result<(), Refusal> {
        let slots = self
            .probe(&self.llama, "/slots", None)
            .map_err(|_| Refusal::Unverified)?;
        if slots.is_empty() || slots.iter().any(|s| !s["is_processing"].is_boolean()) {
            return Err(Refusal::Unverified);
        }
        if slots.iter().any(|s| s["is_processing"] == true) {
            return Err(Refusal::Busy);
        }
        Ok(())
    }

    fn llama_rows(&self, entries: &[Value], procs: &[Process], rows: &mut Vec<Row>) {
        let first = entries.iter().find(|m| {
            m["id"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 4096)
        });
        let listener = owner(procs);
        if let Some(model) = first {
            let raw = model["id"].as_str().unwrap_or_default();
            let reason = if entries.len() == 1 && listener.is_some_and(|p| p.trusted) {
                self.idle().err()
            } else {
                Some(Refusal::Unverified)
            };
            let descriptor = catalog::llama_descriptor(raw);
            rows.push(Row {
                id: "llama".into(),
                catalog_id: (entries.len() == 1).then_some(descriptor.id),
                key: key(json!(["llama", listener.map(|p| &p.identity), raw])),
                name: descriptor
                    .name
                    .trim_start_matches("llama.cpp · ")
                    .to_owned(),
                engine: Engine::Llama,
                bytes: size(listener.and_then(|p| p.rss)),
                weights: size(model["meta"]["size"].as_u64()),
                resident_window: None,
                reason,
            });
        }
        for p in procs {
            if (p.listener && first.is_some()) || !valid_key(&p.identity) {
                continue;
            }
            rows.push(Row {
                id: format!("process:{}", p.identity),
                catalog_id: None,
                key: p.identity.clone(),
                name: short(&p.name),
                engine: if p.listener {
                    Engine::Starting
                } else {
                    Engine::Other
                },
                bytes: size(p.rss),
                weights: None,
                resident_window: None,
                reason: Some(Refusal::Unverified),
            })
        }
    }

    fn ollama_rows(entries: &[Value], rows: &mut Vec<Row>) {
        for entry in entries {
            let Some(name) = entry["name"]
                .as_str()
                .filter(|s| s.len() <= 512 && !s.chars().any(|c| c.is_ascii_control()))
            else {
                continue;
            };
            let local = catalog::installed(entry).is_some();
            rows.push(Row {
                id: format!("ollama:{name}"),
                catalog_id: None,
                key: key(json!(["ollama", name, entry["digest"].as_str()])),
                name: short(name),
                engine: Engine::Ollama,
                bytes: size(entry["size"].as_u64()),
                weights: None,
                resident_window: entry["context_length"]
                    .as_u64()
                    .filter(|n| matches!(*n, 4096 | 8192 | 16384 | 32768)),
                reason: (!local).then_some(Refusal::Unverified),
            })
        }
    }

    /// Missing process inspection is explicit. Never infer ownership from
    /// a model name, RSS size, or a responding loopback port alone.
    pub fn snapshot(&self, processes: Option<&[Process]>) -> Snapshot {
        let (llama, ollama) = std::thread::scope(|s| {
            let task = s.spawn(|| self.probe(&self.llama, "/v1/models", Some("data")));
            let models = self.probe(&self.ollama, "/api/ps", Some("models"));
            (task.join().unwrap_or(Err(Status::Unknown)), models)
        });
        let mut rows = vec![];
        self.llama_rows(
            llama.as_deref().unwrap_or_default(),
            processes.unwrap_or_default(),
            &mut rows,
        );
        Self::ollama_rows(ollama.as_deref().unwrap_or_default(), &mut rows);
        Snapshot {
            rows,
            processes: processes.is_some(),
            llama: llama.err().unwrap_or(Status::Online),
            ollama: ollama.err().unwrap_or(Status::Online),
        }
    }

    /// Call only after explicit owner confirmation under the exclusive
    /// model slot. Re-read all identities. Never retry a mutation.
    pub fn release(
        &self,
        id: &str,
        expected: &str,
        processes: Option<&[Process]>,
    ) -> Result<Release, Refusal> {
        if !valid_key(expected) {
            return Err(Refusal::Stale);
        }
        if id == "llama" {
            let process = owner(processes.unwrap_or_default())
                .filter(|p| p.trusted)
                .ok_or(Refusal::Unverified)?;
            let entries = self
                .probe(&self.llama, "/v1/models", Some("data"))
                .map_err(|_| Refusal::Unverified)?;
            let [model] = entries.as_slice() else {
                return Err(Refusal::Stale);
            };
            let raw = model["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 4096)
                .ok_or(Refusal::Unverified)?;
            if key(json!(["llama", process.identity, raw])) != expected {
                return Err(Refusal::Stale);
            }
            self.idle()?;
            return Ok(Release::StopLlama {
                identity: process.identity.clone(),
            });
        }
        let name = id
            .strip_prefix("ollama:")
            .filter(|s| catalog::valid_name(s))
            .ok_or(Refusal::Unverified)?;
        // A tag may point to a different checkpoint than the loaded runner.
        // Verify both, with the current resident entry as the final check.
        for path in ["/api/tags", "/api/ps"] {
            let entries = self
                .probe(&self.ollama, path, Some("models"))
                .map_err(|_| Refusal::Unverified)?;
            let mut matching = entries.iter().filter(|m| m["name"] == name);
            let row = matching.next().ok_or(Refusal::Stale)?;
            if matching.next().is_some() || catalog::installed(row).is_none() {
                return Err(Refusal::Unverified);
            }
            if key(json!(["ollama", name, row["digest"]])) != expected {
                return Err(Refusal::Stale);
            }
        }
        let request = post(
            self.client.post(format!("{}/api/generate", self.ollama)),
            &json!({"model":name,"keep_alive":0,"stream":false}),
        )
        .map_err(|_| Refusal::Unverified)?;
        let result = super::metadata(request).map_err(|_| Refusal::Unconfirmed)?;
        if result["done"] != true {
            return Err(Refusal::Unconfirmed);
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(250));
            if let Ok(rows) = self.probe(&self.ollama, "/api/ps", Some("models")) {
                if rows
                    .iter()
                    .any(|m| m["name"].as_str().is_none_or(str::is_empty))
                {
                    return Err(Refusal::Pending);
                }
                if !rows.iter().any(|m| m["name"] == name) {
                    return Ok(Release::Released);
                }
            }
        }
        Err(Refusal::Pending)
    }
}
