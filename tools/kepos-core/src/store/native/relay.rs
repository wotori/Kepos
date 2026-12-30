//! A trusted launcher supplies one device and a private history directory at
//! startup. HTTP, user identity and pairing stay at the transport boundary.
//! Every request gets a fresh connection to the pinned SQLite file, and only
//! the injected GPU can serve it. No client input can select a device or root.
use super::{Error, Failure, Host, Reader, browse, generation, media, workspace};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Device {
    pub model: String,
    #[serde(default)]
    pub alternatives: Vec<String>,
    pub context_size: u64,
    pub attachments: bool,
    pub branch_agent: bool,
    #[serde(default)]
    pub art_stream: bool,
}

impl Device {
    // The launcher pins the set at startup. No active-model state is shared
    // between tabs, and a continuation must keep the original model.
    pub(super) fn allows(&self, id: &str) -> bool {
        id.strip_prefix("ollama:")
            .is_some_and(|tag| self.has_tag(tag))
    }
    fn has_tag(&self, tag: &str) -> bool {
        self.model == tag || self.alternatives.iter().any(|m| m == tag)
    }
    fn valid(&self) -> bool {
        let mut seen = std::collections::HashSet::new();
        self.alternatives.len() < 16
            && std::iter::once(&self.model)
                .chain(&self.alternatives)
                .all(|name| {
                    !name.is_empty()
                        && name.len() <= 200
                        && !name.chars().any(char::is_control)
                        && seen.insert(name)
                })
    }
}

/// Metadata and prepared inference only. No shell, path or transport secrets.
pub trait Adapter: Send + Sync {
    fn call(
        &self,
        query: Value,
        deadline: Instant,
        delta: &mut dyn FnMut(String) -> bool,
    ) -> Result<Value, Failure>;
}

#[derive(Clone)]
pub(super) struct Peer {
    pub device: Arc<Device>,
    pub provider: Arc<dyn Adapter>,
}
impl Peer {
    fn query(&self, op: &str) -> Result<Value, Failure> {
        self.provider.call(
            json!({"op":op}),
            Instant::now() + Duration::from_secs(8),
            &mut |_| false,
        )
    }
    fn entries(&self, reply: &Value) -> Result<Vec<Value>, Failure> {
        let items = reply["models"].as_array().ok_or(Failure::Forbidden)?;
        let mut rows = Vec::new();
        for entry in items {
            let tag = entry["model"]
                .as_str()
                .filter(|tag| self.device.has_tag(tag))
                .ok_or(Failure::Forbidden)?;
            let label = entry["label"].as_str().unwrap_or(tag);
            let mut row = json!({"id":format!("ollama:{tag}"),"name":label});
            if entry["thinking"] == false {
                row["thinking"] = json!(false);
            }
            if let Some(bytes) = entry["bytes"].as_u64() {
                row["bytes"] = json!(bytes);
            }
            rows.push(row);
        }
        Ok(rows)
    }
    pub fn catalog(&self) -> Result<Value, Failure> {
        let reply = self.query("check")?;
        let mut menu = json!({"models":self.entries(&reply)?,
            "replyThinking":true,"remoteCore":{"version":1,"engine":"rust","treeShape":1}});
        if let Some(computer) = reply["computer"].as_str() {
            menu["remoteCore"]["computer"] = json!(computer);
        }
        if cfg!(feature = "web-host") && self.device.art_stream {
            menu["remoteCore"]["art"] = json!(1);
        }
        if self.device.attachments {
            menu["attachments"] = json!({"version":1,"pdf":media::pdf()});
        }
        if self.device.branch_agent {
            menu["agentScope"] = json!("branch");
            menu["turnProtocol"] = json!(1);
            menu["agentAvailable"] = json!(true);
            menu["remoteCore"]["branch"] = json!({"draftProfiles":true,
                "editVariants":["classic-v1","precise-v1","memory-v1","plan-v1"]});
        }
        Ok(menu)
    }
    pub fn memory(&self) -> Result<Value, Failure> {
        let mut rows = self.entries(&self.query("loaded")?)?;
        for row in &mut rows {
            row["engine"] = json!("Ekza GPU");
            row["basis"] = json!("Ollama");
            row["reason"] = json!("Модель доступна другим приложениям на этом компьютере.");
        }
        Ok(json!({"rows":rows,"ollama":"online","llama":"unknown","processes":false}))
    }
}

pub struct Service {
    _lease: File,
    profile: Reader,
    device: Arc<Device>,
    projects: generation::Projects,
    analysis: generation::Analysis,
    files: workspace::Files,
}

impl Service {
    pub fn open(dir: &Path, device: Device) -> Result<Self, Failure> {
        if !dir.is_absolute() || !device.valid() || !(1..=1_048_576).contains(&device.context_size)
        {
            return Err(Error::Invalid.into());
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|_| Error::Unavailable)?;
        let st = fs::symlink_metadata(dir).map_err(|_| Error::Unavailable)?;
        if !st.is_dir() || st.uid() != rustix::process::getuid().as_raw() || st.mode() & 0o022 != 0
        {
            return Err(Error::Unavailable.into());
        }
        let lease = Host::acquire_in(dir)?;
        let profile = Host::initialize(dir, || {
            let st =
                fs::symlink_metadata(dir.join("kepos.sqlite")).map_err(|_| Error::Unavailable)?;
            if st.uid() != rustix::process::getuid().as_raw() || st.mode() & 0o022 != 0 {
                return Err(Error::Unavailable);
            }
            Reader::open(dir, crate::store::identity(dir)?)
        })?
        .profile();
        Ok(Self {
            _lease: lease,
            profile,
            device: Arc::new(device),
            projects: Default::default(),
            analysis: Default::default(),
            files: Default::default(),
        })
    }

    /// The caller has already authenticated the peer. Keep the route
    /// allowlist here so additions to the desktop API stay local by default.
    pub fn request(
        &self,
        route: &str,
        raw: &str,
        provider: Arc<dyn Adapter>,
        emit: impl FnMut(Value) -> bool,
        connected: impl Fn() -> bool,
    ) -> Result<Value, Failure> {
        let branch = self.device.branch_agent;
        let art = cfg!(feature = "web-host")
            && self.device.art_stream
            && matches!(route, "/art/stream" | "/art/dialogues" | "/art/favorites");
        if !(art
            || matches!(
                route,
                "/sessions"
                    | "/catalog"
                    | "/read"
                    | "/memory"
                    | "/search"
                    | "/graph"
                    | "/projects"
                    | "/directions"
                    | "/branch"
                    | "/note"
                    | "/rename"
                    | "/delete"
                    | "/delete-turn"
                    | "/title"
                    | "/ideas"
                    | "/reflect"
                    | "/send"
                    | "/continue"
                    | "/temporary"
                    | "/tree/import"
                    | "/tree/export"
                    | "/receipt"
                    | "/session"
            )
            || branch && route == "/turn")
        {
            return Err(Failure::Forbidden);
        }
        if !connected() {
            return Err(Failure::Disconnected);
        }
        let mut host = Host::attach(self.profile.clone())?;
        host.terminal = false;
        host.relay = Some(Peer {
            device: self.device.clone(),
            provider,
        });
        host.analysis = self.analysis.clone();
        if branch {
            host.projects = Some(self.projects.clone());
            host.files = self.files.clone();
        }
        if route == "/tree/import" {
            return host.import_tree(raw.as_bytes());
        }
        let mut data: Value = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
        if !data.is_object() {
            return Err(Error::Invalid.into());
        }
        if route == "/session" {
            return Ok(json!({}));
        }
        if data.get("file").is_some()
            || data.get("activeFile").is_some()
            || data.get("agent").is_some()
            || (data.get("selection").is_some() && route != "/turn")
            || (data.get("fileTurn").is_some() && (!branch || route != "/read"))
            || (data.get("attachment").is_some() && (!self.device.attachments || route != "/send"))
            || (route == "/turn" && data["selection"]["mode"] != "agent")
            || data
                .get("model")
                .is_some_and(|m| !m.as_str().is_some_and(|id| self.device.allows(id)))
        {
            return Err(Failure::Forbidden);
        }
        if route == "/send" && data["turns"] == json!([]) {
            data.as_object_mut().unwrap().remove("turns");
        }
        if route == "/send" {
            let mut plain = data.clone();
            plain.as_object_mut().unwrap().remove("attachment");
            if plain.to_string().len() > 32000 {
                return Err(Error::Limit.into());
            }
        }
        let frame = json!({"route":route,"data":data}).to_string();
        host.request_connected(frame.as_bytes(), emit, connected)
    }
}

impl Host {
    /// Older mobile clients omit the path. Snapshot it before generation,
    /// after hashing the original request for repeat receipt verification.
    pub(super) fn fill_path(&self, data: &mut Value) -> Result<(), Failure> {
        if data.get("path").is_some() {
            return Ok(());
        }
        let id = data["id"].as_str().unwrap_or_default();
        let branch = data["branch"].as_str().unwrap_or("root");
        if id.is_empty() {
            data["path"] = json!([]);
            return Ok(());
        }
        let snapshot = self.reader.browse(browse::Request::Read {
            id: id.into(),
            branch: branch.into(),
        })?;
        data["path"] = Value::Array(
            snapshot["turns"]
                .as_array()
                .ok_or(Error::Invalid)?
                .iter()
                .map(|t| t["id"].clone())
                .collect(),
        );
        Ok(())
    }
}
