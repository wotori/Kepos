//! Ephemeral, per-turn credentials for an explicitly selected cloud model.
//! There is no user-provided origin, implicit fallback, retry or persistence.
//! The caller is the local Studio owner. Reuse SDK prompts and output checks.
use super::{Deserialize, Failure, Host, Value, json};
use kepos_companion::Source;
use kepos_npc::Prompt;
use reqwest::{blocking::Client, redirect::Policy};
use std::{io::Read, time::Duration};

type Reply = (String, Source);

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in super::super) struct Access {
    token: String,
}

impl Access {
    pub(super) fn valid_for(&self, model: &str) -> bool {
        (12..=512).contains(&self.token.len())
            && self.token.bytes().all(|b| b.is_ascii_graphic())
            && !model.contains(self.token.as_str())
            && valid_model(model).is_some()
    }
}
const URL: &str = "https://openrouter.ai/api/v1/chat/completions";

fn valid_model(model: &str) -> Option<&str> {
    let name = model.strip_prefix("openrouter:")?;
    if name.len() > 160
        || name.contains("sk-")
        || name.contains("://")
        || !name
            .split_once('/')
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty())
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
    {
        return None;
    }
    Some(name)
}

fn body(model: &str, prompt: &Prompt) -> Option<Value> {
    let name = valid_model(model)?;
    Some(json!({
        "model": name,
        "messages":[{"role":"system","content":prompt.system},{"role":"user","content":prompt.user}],
        "max_tokens": 640,
        "response_format":{"type":"json_schema","json_schema":{
            "name":"decision","strict":true,"schema":prompt.schema
        }},
        "provider":{"require_parameters":true,"allow_fallbacks":false}
    }))
}

fn decode(reader: impl Read, requested: &str, access: &Access) -> Result<Reply, &'static str> {
    const MAX: u64 = 128 * 1024;
    let mut buf = vec![];
    reader
        .take(MAX + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "provider")?;
    if buf.len() as u64 > MAX {
        return Err("provider");
    }
    let data: Value = serde_json::from_slice(&buf).map_err(|_| "provider")?;
    let text = data
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .ok_or("provider")?;
    if text.len() > 16384 {
        return Err("model");
    }
    // Provider metadata only. The generated JSON cannot claim a different source.
    let reported = data["model"]
        .as_str()
        .map(|name| format!("openrouter:{name}"))
        .filter(|id| access.valid_for(id));
    let source = Source::inference(
        reported.as_deref().unwrap_or(requested),
        None,
        reported.is_none(),
    )
    .map_err(|_| "provider")?;
    Ok((text.to_owned(), source))
}

fn send(
    access: Access,
    model: &str,
    prompt: &Prompt,
    timeout: Duration,
) -> Result<Reply, &'static str> {
    let body = body(model, prompt).ok_or("provider")?;
    if !access.valid_for(model) {
        return Err("credential");
    }
    let client = Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(Policy::none())
        .connect_timeout(timeout.min(Duration::from_secs(8)))
        .timeout(timeout.min(Duration::from_secs(60)))
        .build()
        .map_err(|_| "provider")?;
    complete(client.post(URL), access, body)
}

fn complete(
    request: reqwest::blocking::RequestBuilder,
    access: Access,
    body: Value,
) -> Result<Reply, &'static str> {
    let response = request
        .bearer_auth(&access.token)
        .header("Content-Type", "application/json")
        .body(body.to_string())
        .send()
        .map_err(|_| "provider")?;
    match response.status().as_u16() {
        200 => {
            let name = body["model"].as_str().ok_or("provider")?;
            decode(response, &format!("openrouter:{name}"), &access)
        }
        401 | 403 => Err("credential"),
        402 | 429 => Err("quota"),
        _ => Err("provider"),
    }
}

pub(super) fn decide(
    host: &Host,
    model: String,
    access: Option<Access>,
    prompt: &Prompt,
    timeout: Duration,
    connected: &dyn Fn() -> bool,
) -> Result<Result<Reply, &'static str>, Failure> {
    if !host.studio_allowed() || !connected() {
        return Err(Failure::Disconnected);
    }
    match access {
        None if model.starts_with("openrouter:") => Ok(Err("credential")),
        None => host.companion_decision(model, prompt, connected).map(Ok),
        Some(access) => {
            let _slot = host.acquire_slot()?;
            Ok(send(access, &model, prompt, timeout))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_named_model_can_receive_a_structured_prompt() {
        let prompt = Prompt {
            system: "role".into(),
            user: "scene".into(),
            schema: json!({"type":"object"}),
        };
        for id in [
            "ollama:test",
            "openrouter:bad",
            "https://example.org",
            "openrouter:x/y?z",
            "openrouter:a/b\n",
        ] {
            assert!(body(id, &prompt).is_none());
        }
        let payload = body("openrouter:a/b:free", &prompt).unwrap();
        assert_eq!(payload["model"], "a/b:free");
        assert_eq!(
            payload["response_format"]["json_schema"]["schema"],
            prompt.schema
        );
        assert!(payload.get("token").is_none());
        let access = Access {
            token: "sample-not-a-key".into(),
        };
        let requested = "openrouter:a/b:free";
        let parse = |bytes: &[u8]| decode(bytes, requested, &access);
        for id in [
            "",
            "provider/sample-not-a-key",
            "https://private.org",
            "model",
        ] {
            let reply = json!({"model":id,"choices":[{"message":{"content":"{}"}}]});
            assert_eq!(
                parse(reply.to_string().as_bytes()),
                Ok((
                    "{}".into(),
                    Source::inference(requested, None, true).unwrap()
                ))
            );
        }
        let reply = json!({"model":"vendor/report","choices":[{"message":{"content":"{}"}}]});
        assert_eq!(
            parse(reply.to_string().as_bytes()),
            Ok((
                "{}".into(),
                Source::model("openrouter:vendor/report").unwrap()
            ))
        );
        assert_eq!(parse(&vec![0; 131073]), Err("provider"));
        assert_eq!(
            parse(br#"{"error":{"message":"private"}}"#),
            Err("provider")
        );
    }

    #[test]
    fn loopback_double_verifies_transport_and_redaction() {
        use std::{
            io::{BufRead, BufReader, Write},
            net::TcpListener,
        };
        for (status, expected) in [
            (
                200,
                Ok((
                    "{}".to_owned(),
                    Source::inference("openrouter:sample/test", None, true).unwrap(),
                )),
            ),
            (401, Err("credential")),
            (429, Err("quota")),
            (503, Err("provider")),
        ] {
            let socket = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!(
                "http://{}/api/v1/chat/completions",
                socket.local_addr().unwrap()
            );
            let server = std::thread::spawn(move || {
                let (mut stream, _) = socket.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut input = BufReader::new(&stream);
                let mut size = None;
                let mut authorized = false;
                for line in input.by_ref().lines() {
                    let line = line.unwrap().to_lowercase();
                    if line.is_empty() {
                        break;
                    }
                    if let Some(len) = line.strip_prefix("content-length: ") {
                        size = Some(len.parse::<usize>().unwrap())
                    }
                    authorized |= line == "authorization: bearer sample-not-a-key";
                }
                assert!(authorized);
                let mut buf = vec![0; size.unwrap()];
                input.read_exact(&mut buf).unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&buf).unwrap(),
                    json!({"model":"sample/test"})
                );
                let payload = if status == 200 {
                    r#"{"choices":[{"message":{"content":"{}"}}]}"#
                } else {
                    "sample-not-a-key"
                };
                write!(stream,"HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",payload.len()).unwrap();
            });
            let request = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap()
                .post(url);
            let result = complete(
                request,
                Access {
                    token: "sample-not-a-key".into(),
                },
                json!({"model":"sample/test"}),
            );
            server.join().unwrap();
            assert_eq!(result, expected);
        }
    }
}
