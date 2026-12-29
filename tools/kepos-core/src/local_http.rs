//! Optional single-inference adapter for the two local Kepos endpoints.
//! The caller selects an installed model, verifies the returned identity,
//! reserves its context and consumes the prepared request exactly once.
//! No caller-supplied URL, header, redirect, proxy, retry or shell command.
use crate::{inference, provider};
use provider::{Provider, Request, Response, Stream};
use reqwest::blocking::{Client, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Read;
use std::time::{Duration, Instant};

pub mod catalog;
pub mod memory;

#[cfg(test)]
mod tests;

#[cfg(all(test, feature = "sqlite"))]
pub(crate) fn text_fixture(
    parts: &[&'static str],
) -> (Session, std::thread::JoinHandle<Vec<Value>>) {
    text_fixture_with(r#"{"capabilities":[]}"#, parts)
}

#[cfg(all(test, feature = "sqlite"))]
pub(crate) fn text_fixture_with(
    show: &'static str,
    parts: &[&'static str],
) -> (Session, std::thread::JoinHandle<Vec<Value>>) {
    let mut replies = vec![("GET /api/tags", tests::TAGS), ("POST /api/show", show)];
    for &part in parts {
        replies.extend([("GET /api/tags", tests::TAGS), ("POST /api/chat", part)]);
    }
    let (port, handle) = tests::fixture(replies);
    let target = Target::Ollama {
        name: "fixture".into(),
        vision: show.contains("\"vision\""),
    };
    (Session::connect(target, port).unwrap(), handle)
}

pub const MAX_INPUT: usize = 24 * 1024 * 1024;
const MAX_METADATA: u64 = 8 * 1024 * 1024;
const MAX_SAFE: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Invalid,
    NotInstalled,
    ModelChanged,
    Vision,
    Context,
    Interrupted,
    Generation,
    Api(u16),
}

impl Error {
    pub fn code(self) -> String {
        match self {
            Self::Invalid => "invalid",
            Self::NotInstalled => "not_installed",
            Self::ModelChanged => "model_changed",
            Self::Vision => "vision",
            Self::Context => "context",
            Self::Interrupted => "interrupted",
            Self::Generation => "generation",
            Self::Api(status) => return format!("api_{status}"),
        }
        .into()
    }
}

#[derive(Deserialize)]
#[serde(tag = "provider", rename_all = "snake_case", deny_unknown_fields)]
pub enum Target {
    Ollama { name: String, vision: bool },
    Llama {},
}

#[derive(Serialize, Clone)]
pub struct Identity {
    pub model: String,
    pub digest: Option<String>,
    pub supported: bool,
    pub capacity: u64,
    #[serde(skip)]
    advertised: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Options {
    pub limit: u64,
    pub structured: bool,
    pub preview: bool,
    pub threads: Option<u32>,
}

pub use crate::chat::{Message, Role};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Payload {
    pub messages: Vec<Message>,
    pub schema: Option<Value>,
}

#[derive(Clone)]
pub struct Session {
    client: Client,
    base: String,
    kind: Provider,
    vision: bool,
    identity: Identity,
}

pub struct Prepared {
    session: Session,
    plan: inference::Response,
}

fn request(builder: RequestBuilder) -> Result<reqwest::blocking::Response, Error> {
    checked_request(builder, false)
}

fn checked_request(
    builder: RequestBuilder,
    generation: bool,
) -> Result<reqwest::blocking::Response, Error> {
    let response = builder.send().map_err(|_| Error::Interrupted)?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        // Never retry generic API errors or classify by arbitrary prose.
        if generation
            && matches!(status, 400 | 422)
            && let Ok(body) = serde_json::from_reader::<_, Value>(response.take(8192))
            && (body["error"]["type"] == "exceed_context_size_error"
                || body["error"]["code"] == "context_length_exceeded")
        {
            return Err(Error::Api(413));
        }
        return Err(Error::Api(status));
    }
    Ok(response)
}

fn post(builder: RequestBuilder, value: &Value) -> Result<RequestBuilder, Error> {
    let bytes = serde_json::to_vec(value).map_err(|_| Error::Invalid)?;
    if bytes.len() > MAX_INPUT {
        return Err(Error::Context);
    }
    Ok(builder
        .header("Content-Type", "application/json")
        .body(bytes))
}

fn metadata(builder: RequestBuilder) -> Result<Value, Error> {
    metadata_with_timeout(builder, Duration::from_secs(15))
}

fn metadata_with_timeout(builder: RequestBuilder, timeout: Duration) -> Result<Value, Error> {
    read_metadata(request(builder.timeout(timeout))?)
}

fn read_metadata(response: reqwest::blocking::Response) -> Result<Value, Error> {
    let mut bytes = Vec::new();
    response
        .take(MAX_METADATA + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Interrupted)?;
    if bytes.len() as u64 > MAX_METADATA {
        return Err(Error::Invalid);
    }
    serde_json::from_slice(&bytes).map_err(|_| Error::Invalid)
}

fn raw_llama(client: &Client, base: &str) -> Result<String, Error> {
    let models =
        metadata(client.get(format!("{base}/v1/models"))).map_err(|_| Error::ModelChanged)?;
    catalog::llama_name(&models)
        .map(str::to_owned)
        .ok_or(Error::ModelChanged)
}

fn remote(info: &Value) -> bool {
    ["remote_model", "remote_host"].iter().any(|key| {
        let v = &info[key];
        !(v.is_null() || v == false || v == "")
    })
}

fn supports(info: &Value, name: &str) -> bool {
    info["capabilities"]
        .as_array()
        .is_some_and(|list| list.iter().any(|c| c == name))
}

fn ollama_digest(client: &Client, base: &str, name: &str) -> Result<String, Error> {
    if !catalog::valid_name(name) {
        return Err(Error::NotInstalled);
    }
    let tags = metadata(client.get(format!("{base}/api/tags"))).map_err(|_| Error::NotInstalled)?;
    let row = tags["models"]
        .as_array()
        .and_then(|list| list.iter().find(|row| row["name"] == name))
        .ok_or(Error::NotInstalled)?;
    if catalog::installed(row).is_none() {
        return Err(Error::NotInstalled);
    }
    row["digest"]
        .as_str()
        .map(str::to_owned)
        .ok_or(Error::NotInstalled)
}

fn ollama(client: &Client, base: &str, name: String, vision: bool) -> Result<Identity, Error> {
    let digest = ollama_digest(client, base, &name)?;
    let details = metadata(post(
        client.post(format!("{base}/api/show")),
        &json!({"model":name}),
    )?)?;
    if remote(&details) || remote(&details["details"]) {
        return Err(Error::NotInstalled);
    }
    if vision && !supports(&details, "vision") {
        return Err(Error::Vision);
    }
    let info = &details["model_info"];
    let advertised = info["general.architecture"]
        .as_str()
        .and_then(|arch| info[format!("{arch}.context_length")].as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(8192);
    Ok(Identity {
        model: name,
        digest: Some(digest),
        supported: supports(&details, "thinking"),
        capacity: advertised.min(8192),
        advertised,
    })
}

fn http_client() -> Result<Client, Error> {
    Client::builder()
        .http1_only()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_millis(2500))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|_| Error::Interrupted)
}

impl Session {
    pub fn open(target: Target) -> Result<Self, Error> {
        let port = match target {
            Target::Ollama { .. } => 11434,
            Target::Llama {} => 8080,
        };
        Self::connect(target, port)
    }

    fn connect(target: Target, port: u16) -> Result<Self, Error> {
        let client = http_client()?;
        let base = format!("http://127.0.0.1:{port}");
        let (kind, vision, identity) = match target {
            Target::Ollama { name, vision } => (
                Provider::Ollama,
                vision,
                ollama(&client, &base, name, vision)?,
            ),
            Target::Llama {} => {
                let model = raw_llama(&client, &base)?;
                let props = metadata(client.get(format!("{base}/props")))?;
                let capacity = props["default_generation_settings"]["n_ctx"]
                    .as_u64()
                    .filter(|n| (1..=MAX_SAFE).contains(n))
                    .ok_or(Error::Context)?;
                (
                    Provider::Llama,
                    false,
                    Identity {
                        model,
                        digest: None,
                        supported: true,
                        capacity,
                        advertised: capacity,
                    },
                )
            }
        };
        Ok(Self {
            client,
            base,
            kind,
            vision,
            identity,
        })
    }

    pub fn identity(&self) -> &Identity {
        &self.identity
    }

    /// Constrain both the planner and Ollama's allocation. A larger window
    /// needs an explicit choice and a provider-declared upper bound. An
    /// existing llama.cpp service keeps its original allocation.
    #[cfg(feature = "sqlite")]
    pub(crate) fn set_window(&mut self, requested: Option<u64>) {
        if let Some(window) = requested {
            self.identity.capacity = window.min(self.identity.advertised).min(32768);
        }
    }

    /// Match the llama.cpp host's allowance for role tags and the reply prefix.
    pub fn count(&self, parts: &[String]) -> Result<usize, Error> {
        if self.kind != Provider::Llama || parts.is_empty() || parts.len() > 128 {
            return Err(Error::Invalid);
        }
        let result = metadata(post(
            self.client.post(format!("{}/tokenize", self.base)),
            &json!({"content":parts.join("\n")}),
        )?)?;
        Ok(result["tokens"].as_array().ok_or(Error::Context)?.len() + parts.len() * 16 + 80)
    }

    pub fn prepare(self, options: Options) -> Result<Prepared, Error> {
        let plan = inference::configure(inference::Settings {
            provider: self.kind,
            capacity: self.identity.capacity,
            supported: self.identity.supported,
            limit: options.limit,
            structured: options.structured,
            threads: options.threads,
            preview: options.preview,
        })
        .ok_or(Error::Context)?;
        Ok(Prepared {
            session: self,
            plan,
        })
    }
}

impl Prepared {
    pub fn plan(&self) -> &inference::Response {
        &self.plan
    }

    fn body(&self, payload: Payload) -> Result<Value, Error> {
        let Payload { messages, schema } = payload;
        let inference::Response::InferenceReady {
            structured,
            limit,
            thinking,
            threads,
        } = self.plan;
        if messages.is_empty()
            || messages.len() > 128
            || structured != schema.is_some()
            || schema.as_ref().is_some_and(|s| !s.is_object())
            || messages.last().unwrap().role != Role::User
        {
            return Err(Error::Invalid);
        }
        for (i, m) in messages.iter().enumerate() {
            if let Some(frames) = &m.images
                && (!self.session.vision
                    || i + 1 != messages.len()
                    || !(1..=3).contains(&frames.len())
                    || frames.iter().any(|s| s.is_empty() || s.len() > 5_592_408))
            {
                return Err(Error::Vision);
            }
        }
        let mut body =
            json!({"model":self.session.identity.model,"stream":true,"messages":messages});
        match self.session.kind {
            Provider::Ollama => {
                body["options"] =
                    json!({"num_ctx":self.session.identity.capacity,"num_predict":limit});
                if let Some(flag) = thinking {
                    body["think"] = json!(flag)
                }
                if let Some(n) = threads {
                    body["options"]["num_thread"] = json!(n)
                }
                if let Some(format) = schema {
                    body["format"] = format;
                    body["options"]["temperature"] = json!(0);
                }
            }
            Provider::Llama => {
                body["max_tokens"] = json!(limit);
                body["chat_template_kwargs"] = json!({"enable_thinking":thinking});
                if thinking == Some(true) {
                    body["reasoning_format"] = json!("deepseek")
                }
                if let Some(schema) = schema {
                    body["response_format"] = json!({"type":"json_schema","json_schema":{"name":"kepos_action","strict":true,"schema":schema}});
                    body["temperature"] = json!(0);
                }
            }
        }
        Ok(body)
    }

    /// Publication and model authorization stay with the owner. Consuming
    /// self makes a silent retry with a second payload impossible.
    pub fn generate(
        self,
        payload: Payload,
        emit: impl FnMut(Response) -> Result<(), Error>,
    ) -> Result<(), Error> {
        self.generate_until(payload, None, emit)
    }

    pub(crate) fn generate_until(
        self,
        payload: Payload,
        deadline: Option<Instant>,
        emit: impl FnMut(Response) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let body = self.body(payload)?;
        let session = self.session;
        let suffix = match session.kind {
            Provider::Ollama => {
                let digest =
                    ollama_digest(&session.client, &session.base, &session.identity.model)?;
                if session.identity.digest.as_ref() != Some(&digest) {
                    return Err(Error::ModelChanged);
                }
                "/api/chat"
            }
            Provider::Llama => {
                // Token counting and history reduction may span a model switch.
                if raw_llama(&session.client, &session.base)? != session.identity.model {
                    return Err(Error::ModelChanged);
                }
                "/v1/chat/completions"
            }
        };
        let mut builder = post(
            session.client.post(format!("{}{suffix}", session.base)),
            &body,
        )?;
        if let Some(deadline) = deadline {
            let left = deadline
                .checked_duration_since(Instant::now())
                .ok_or(Error::Interrupted)?;
            builder = builder.timeout(left);
        }
        let res = checked_request(builder, deadline.is_some())?;
        drop(body);
        let inference::Response::InferenceReady { thinking, .. } = self.plan;
        decode(
            res,
            session.kind,
            thinking == Some(true),
            deadline.is_some(),
            emit,
        )
    }
}

fn decode(
    mut reader: impl Read,
    provider: Provider,
    preview: bool,
    account_length: bool,
    mut emit: impl FnMut(Response) -> Result<(), Error>,
) -> Result<(), Error> {
    let mut stream = Stream::default();
    stream
        .handle(Request::ProviderStart { provider, preview })
        .ok_or(Error::Invalid)?;
    let mut buf = [0u8; 16 * 1024];
    let mut carry = 0;
    loop {
        let count = reader
            .read(&mut buf[carry..])
            .map_err(|_| Error::Interrupted)?;
        let event = if count == 0 {
            if carry > 0 {
                return Err(Error::Generation);
            }
            Request::ProviderEnd {}
        } else {
            let bytes = &buf[..count + carry];
            let valid = match std::str::from_utf8(bytes) {
                Ok(s) => s.len(),
                Err(e) if e.error_len().is_none() => e.valid_up_to(),
                _ => return Err(Error::Generation),
            };
            let chunk =
                String::from_utf8(bytes[..valid].to_vec()).map_err(|_| Error::Generation)?;
            carry = bytes.len() - valid;
            buf.copy_within(valid..valid + carry, 0);
            if chunk.is_empty() {
                continue;
            }
            Request::ProviderData { chunk }
        };
        let mut reply = stream.handle(event).ok_or(Error::Invalid)?;
        let Response::ProviderEvents {
            ref mut outcome, ..
        } = reply;
        if account_length
            && matches!(
                outcome,
                Some(provider::Outcome::Error {
                    code: provider::Code::ThinkingOnly
                })
            )
            && let Some(usage) = stream.length_usage()
        {
            *outcome = Some(usage);
        }
        let Response::ProviderEvents {
            ref events,
            ref outcome,
        } = reply;
        let end = outcome.is_some();
        if end || !events.is_empty() {
            emit(reply)?
        }
        if end {
            return Ok(());
        }
    }
}
