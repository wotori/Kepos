//! Single-use decoder for the local provider wire formats. The host chooses
//! the provider and delivers decoded UTF-8. Only the unfinished line is kept,
//! never a transcript or a provider error message.
use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_CHUNK: usize = 16 * 1024;
const MAX_LINE: usize = 192 * 1024;
const MAX_STREAM: usize = 32 * 1024 * 1024;
// A response can contain at most one carried line and one new chunk. Text
// already came from JSON strings, so re-encoding cannot expand their escapes.
// Allow 40 bytes per event for tags, punctuation and byte counts. The total
// stays below 256 KiB with room for the outcome and the transport envelope.
const MAX_EVENTS: usize = 1024;
const _: () = assert!(MAX_LINE + MAX_CHUNK + MAX_EVENTS * 40 + 1024 <= 256 * 1024);

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    Ollama,
    Llama,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    ProviderStart { provider: Provider, preview: bool },
    ProviderData { chunk: String },
    ProviderEnd {},
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    ProviderEvents {
        events: Vec<Event>,
        outcome: Option<Outcome>,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    Text { text: String },
    Preview { text: String },
    Hidden { bytes: usize },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome {
    Done {
        reason: Reason,
        prompt: Option<u64>,
        tokens: Option<u64>,
    },
    Error {
        code: Code,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Stop,
    Length,
}

impl Reason {
    fn parse(value: &Value) -> Result<Self, Code> {
        match value.as_str() {
            Some("stop") => Ok(Self::Stop),
            Some("length") => Ok(Self::Length),
            _ => Err(Code::Generation),
        }
    }
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Code {
    Interrupted,
    Compute,
    Generation,
    ThinkingOnly,
    StreamLimit,
}

#[derive(Default, Clone, Copy)]
enum Phase {
    #[default]
    Idle,
    Reading(Provider),
    Closed,
}

#[derive(Default)]
pub struct Stream {
    phase: Phase,
    pending: String,
    received: usize,
    completion: Completion,
}

#[derive(Default)]
struct Completion {
    preview: bool,
    previewed: bool,
    answered: bool,
    reason: Option<Reason>,
    prompt: Option<u64>,
    tokens: Option<u64>,
}

impl Stream {
    /// Only the bounded native loop can account for a length stop with
    /// auxiliary output alone. Keep the public decoder's error contract.
    #[cfg(feature = "local-http")]
    pub(crate) fn length_usage(&self) -> Option<Outcome> {
        let c = &self.completion;
        (c.reason == Some(Reason::Length)).then_some(Outcome::Done {
            reason: Reason::Length,
            prompt: c.prompt,
            tokens: c.tokens,
        })
    }

    /// A terminal outcome or a protocol violation closes this stream for good.
    pub fn handle(&mut self, req: Request) -> Option<Response> {
        use Request::*;
        let mut events = Vec::new();
        let result = match (self.phase, req) {
            (Phase::Idle, ProviderStart { provider, preview }) => {
                self.phase = Phase::Reading(provider);
                self.completion.preview = preview;
                Ok(false)
            }
            (Phase::Reading(provider), ProviderData { chunk }) => {
                self.data(provider, &chunk, &mut events)
            }
            (Phase::Reading(provider), ProviderEnd {}) => self
                .completion
                .record(provider, &self.pending, true, &mut events)
                .map(|_| true),
            _ => {
                self.phase = Phase::Closed;
                return None;
            }
        };
        let outcome = match result {
            Ok(false) => None,
            Ok(true) => Some(self.completion.finish()),
            Err(code) => Some(Outcome::Error { code }),
        };
        if outcome.is_some() {
            self.phase = Phase::Closed;
            self.pending.clear();
        }
        Some(Response::ProviderEvents { events, outcome })
    }

    fn data(
        &mut self,
        provider: Provider,
        chunk: &str,
        events: &mut Vec<Event>,
    ) -> Result<bool, Code> {
        if chunk.len() > MAX_CHUNK || chunk.len() > MAX_STREAM - self.received {
            return Err(Code::StreamLimit);
        }
        self.received += chunk.len();
        for part in chunk.split_inclusive('\n') {
            let line = part.strip_suffix('\n');
            let fragment = line.unwrap_or(part);
            if self.pending.len() + fragment.len() > MAX_LINE {
                return Err(Code::StreamLimit);
            }
            self.pending.push_str(fragment);
            if line.is_some() {
                let ended = self
                    .completion
                    .record(provider, &self.pending, false, events)?;
                self.pending.clear();
                if ended {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
}

fn count(value: &Value) -> Option<u64> {
    // All counters must survive an exact round trip through JS Number.
    value.as_u64().filter(|&n| n < (1 << 53))
}

impl Completion {
    fn finish(&self) -> Outcome {
        match self.reason {
            None => Outcome::Error {
                code: Code::Interrupted,
            },
            Some(_) if self.previewed && !self.answered => Outcome::Error {
                code: Code::ThinkingOnly,
            },
            Some(reason) => Outcome::Done {
                reason,
                prompt: self.prompt,
                tokens: self.tokens,
            },
        }
    }

    /// True means an explicit terminal record. A llama choice can finish
    /// before the stream does, leaving room for a final usage-only record.
    fn record(
        &mut self,
        provider: Provider,
        raw: &str,
        eof: bool,
        events: &mut Vec<Event>,
    ) -> Result<bool, Code> {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(':') {
            return Ok(false);
        }
        let line = match provider {
            Provider::Llama => match line.strip_prefix("data:").map(str::trim) {
                None | Some("") => return Ok(false),
                Some("[DONE]") => {
                    self.reason.get_or_insert(Reason::Stop);
                    return Ok(true);
                }
                Some(data) => data,
            },
            Provider::Ollama => line,
        };
        let row = match serde_json::from_str::<Value>(line) {
            Ok(row) if row.is_object() => row,
            _ if self.reason.is_some() => return Ok(false),
            Err(error) if eof && error.is_eof() => return Err(Code::Interrupted),
            _ => return Err(Code::Generation),
        };
        let error = &row["error"];
        if !error.is_null() && error != false {
            if self.reason.is_some() {
                return Ok(false);
            }
            return Err(if error["message"] == "Compute error." {
                Code::Compute
            } else {
                Code::Generation
            });
        }
        let choice = &row["choices"][0];
        let (delta, auxiliary, prompt, tokens) = match provider {
            Provider::Ollama => {
                let delta = &row["message"];
                (
                    delta,
                    delta["thinking"].as_str(),
                    count(&row["prompt_eval_count"]),
                    count(&row["eval_count"]),
                )
            }
            Provider::Llama => {
                let delta = &choice["delta"];
                (
                    delta,
                    delta["reasoning_content"]
                        .as_str()
                        .or_else(|| delta["reasoning"].as_str()),
                    count(&row["usage"]["prompt_tokens"])
                        .or_else(|| count(&row["timings"]["prompt_n"])),
                    count(&row["usage"]["completion_tokens"])
                        .or_else(|| count(&row["timings"]["predicted_n"])),
                )
            }
        };
        self.prompt = prompt.or(self.prompt);
        self.tokens = tokens.or(self.tokens);
        if self.reason.is_some() {
            // After finish_reason, only metadata may affect the result.
            return Ok(false);
        }
        if let Some(text) = auxiliary.filter(|s| !s.is_empty()) {
            if events.len() == MAX_EVENTS {
                return Err(Code::StreamLimit);
            }
            events.push(if self.preview {
                self.previewed = true;
                Event::Preview {
                    text: text.to_owned(),
                }
            } else {
                Event::Hidden { bytes: text.len() }
            });
        }
        let content = &delta["content"];
        if !content.is_null() {
            let text = content.as_str().ok_or(Code::Generation)?;
            if !text.is_empty() {
                if events.len() == MAX_EVENTS {
                    return Err(Code::StreamLimit);
                }
                self.answered |= !text.trim().is_empty();
                events.push(Event::Text {
                    text: text.to_owned(),
                });
            }
        }
        match provider {
            Provider::Ollama if row["done"] == true => {
                let reason = &row["done_reason"];
                self.reason = Some(if reason.is_null() {
                    Reason::Stop
                } else {
                    Reason::parse(reason)?
                });
                return Ok(true);
            }
            Provider::Llama if !choice["finish_reason"].is_null() => {
                self.reason = Some(Reason::parse(&choice["finish_reason"])?);
            }
            _ => {}
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Request::*;
    use serde_json::json;

    fn start(provider: Provider, preview: bool) -> Stream {
        let mut stream = Stream::default();
        let reply = stream.handle(ProviderStart { provider, preview }).unwrap();
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({"type":"provider_events","events":[],"outcome":null})
        );
        stream
    }

    fn send(stream: &mut Stream, req: Request) -> Value {
        serde_json::to_value(stream.handle(req).unwrap()).unwrap()
    }

    fn data(stream: &mut Stream, chunk: &str) -> Value {
        send(
            stream,
            ProviderData {
                chunk: chunk.into(),
            },
        )
    }

    #[test]
    fn strict_commands_and_single_use_session() {
        for req in [
            json!({"type":"provider_start","provider":"llama","preview":false}),
            json!({"type":"provider_data","chunk":"x"}),
            json!({"type":"provider_end"}),
        ] {
            let _: Request = serde_json::from_value(req.clone()).unwrap();
            let mut extra = req;
            extra["unexpected"] = json!(1);
            assert!(serde_json::from_value::<Request>(extra).is_err());
        }
        let wrong = json!({"type":"provider_start","provider":"other","preview":false});
        assert!(serde_json::from_value::<Request>(wrong).is_err());

        let mut stream = Stream::default();
        assert!(stream.handle(ProviderEnd {}).is_none());
        let again = || ProviderStart {
            provider: Provider::Ollama,
            preview: true,
        };
        assert!(stream.handle(again()).is_none());
        let mut stream = start(Provider::Llama, false);
        assert!(stream.handle(again()).is_none());
        assert!(
            stream
                .handle(ProviderData {
                    chunk: "data: [DONE]\n".into()
                })
                .is_none()
        );
    }

    #[test]
    fn llama_preserves_order_at_any_utf8_boundary_and_reads_late_usage() {
        let mut stream = start(Provider::Llama, true);
        let wire = concat!(
            ": ping\r\n\r\nevent: message\ndata:  \n",
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"aux\"}}]}\r\n",
            "data:{\"choices\":[{\"delta\":{\"reasoning_content\":\"…\",\"content\":\"Мир 🌱\"},\"finish_reason\":\"length\"}]}\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"late\"}}]}\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":37,\"completion_tokens\":9}}\n",
            "data: [DONE]"
        );
        let mut events = Vec::new();
        for ch in wire.chars() {
            let reply = data(&mut stream, &ch.to_string());
            assert!(reply["outcome"].is_null());
            events.extend_from_slice(reply["events"].as_array().unwrap());
        }
        assert_eq!(
            json!(events),
            json!([
                {"kind":"preview","text":"aux"},
                {"kind":"preview","text":"…"},
                {"kind":"text","text":"Мир 🌱"}
            ])
        );
        let reply = send(&mut stream, ProviderEnd {});
        assert_eq!(
            reply,
            json!({
                "type":"provider_events","events":[],
                "outcome":{"status":"done","reason":"length","prompt":37,"tokens":9}
            })
        );
        assert!(stream.handle(ProviderEnd {}).is_none());
    }

    #[test]
    fn llama_done_is_sufficient_and_finish_can_also_end_at_eof() {
        let mut stream = start(Provider::Llama, false);
        let reply = data(&mut stream, "data: [DONE]\ndata: {\"error\":true}\n");
        assert_eq!(
            reply["outcome"],
            json!({"status":"done","reason":"stop","prompt":null,"tokens":null})
        );
        assert!(stream.handle(ProviderEnd {}).is_none());

        let mut stream = start(Provider::Llama, false);
        data(
            &mut stream,
            "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n",
        );
        data(
            &mut stream,
            "data: {\"timings\":{\"prompt_n\":20,\"predicted_n\":0}}",
        );
        assert_eq!(
            send(&mut stream, ProviderEnd {})["outcome"],
            json!({"status":"done","reason":"stop","prompt":20,"tokens":0})
        );
    }

    #[test]
    fn late_errors_and_truncated_usage_cannot_overwrite_an_explicit_reason() {
        let mut stream = start(Provider::Llama, true);
        let reply = data(
            &mut stream,
            concat!(
                "data: {\"choices\":[{\"finish_reason\":\"length\"}]}\n",
                "data: {\"error\":{\"message\":\"Compute error.\"}}\n",
                "data: {\"choices\":[{\"finish_reason\":\"stop\",\"delta\":{\"reasoning\":\"late\",\"content\":\"ignored\"}}]}\n",
                "data: {\"usage\":{\"completion_tokens\":9}}\n",
                "data: {\"usage\":"
            ),
        );
        assert_eq!(reply["events"], json!([]));
        assert!(reply["outcome"].is_null());
        assert_eq!(
            send(&mut stream, ProviderEnd {})["outcome"],
            json!({"status":"done","reason":"length","prompt":null,"tokens":9})
        );

        let mut stream = start(Provider::Llama, true);
        data(&mut stream, "data: {\"choices\":[{\"finish_reason\":\"sto");
        assert_eq!(
            send(&mut stream, ProviderEnd {})["outcome"],
            json!({"status":"error","code":"interrupted"})
        );
    }

    #[test]
    fn ollama_counts_utf8_bytes_and_hides_unrequested_auxiliary_text() {
        let mut stream = start(Provider::Ollama, false);
        let reply = data(
            &mut stream,
            "\r\n{\"message\":{\"thinking\":\"ё🌱\",\"content\":\"x\"}}\r\n{\"done\":tr",
        );
        assert_eq!(
            reply,
            json!({
                "type":"provider_events",
                "events":[{"kind":"hidden","bytes":6},{"kind":"text","text":"x"}],
                "outcome":null
            })
        );
        let reply = data(
            &mut stream,
            "ue,\"done_reason\":\"length\",\"eval_count\":3,\"prompt_eval_count\":5}\n{\"message\":{\"content\":\"late\"}}\n",
        );
        assert_eq!(
            reply,
            json!({
                "type":"provider_events","events":[],
                "outcome":{"status":"done","reason":"length","prompt":5,"tokens":3}
            })
        );
        assert!(stream.handle(ProviderEnd {}).is_none());
    }

    #[test]
    fn ollama_final_record_without_lf_can_contain_content() {
        let mut stream = start(Provider::Ollama, false);
        data(
            &mut stream,
            r#"{"message":{"content":"ok"},"done":true,"eval_count":-4,"prompt_eval_count":9007199254740992}"#,
        );
        assert_eq!(
            send(&mut stream, ProviderEnd {}),
            json!({
                "type":"provider_events","events":[{"kind":"text","text":"ok"}],
                "outcome":{"status":"done","reason":"stop","tokens":null,"prompt":null}
            })
        );
    }

    #[test]
    fn interrupted_and_empty_preview_answers_are_distinct() {
        for (provider, line) in [
            (
                Provider::Llama,
                "data: {\"choices\":[{\"delta\":{\"content\":\"x\"}}]}",
            ),
            (Provider::Ollama, "{\"message\":{\"content\":\"x\"}}"),
        ] {
            let mut stream = start(provider, true);
            data(&mut stream, line);
            assert_eq!(
                send(&mut stream, ProviderEnd {}),
                json!({
                    "type":"provider_events","events":[{"kind":"text","text":"x"}],
                    "outcome":{"status":"error","code":"interrupted"}
                })
            );
        }
        let mut stream = start(Provider::Ollama, true);
        let reply = data(
            &mut stream,
            "{\"message\":{\"thinking\":\"aux\",\"content\":\" \"},\"done\":true,\"done_reason\":\"length\"}\n",
        );
        assert_eq!(
            reply["outcome"],
            json!({"status":"error","code":"thinking_only"})
        );
    }

    #[test]
    fn errors_keep_earlier_events_without_exposing_provider_payloads() {
        for (line, code) in [
            (
                r#"{"error":{"message":"Compute error.","extra":"private"}}"#,
                "compute",
            ),
            (
                r#"{"error":"private","message":{"content":"private"}}"#,
                "generation",
            ),
            (r#"{"done":true,"done_reason":"private"}"#, "generation"),
            ("[DONE]", "generation"),
            ("{private", "generation"),
        ] {
            let mut stream = start(Provider::Ollama, false);
            let wire = format!("{{\"message\":{{\"content\":\"ok\"}}}}\n{line}\n");
            let reply = data(&mut stream, &wire);
            assert_eq!(
                reply,
                json!({
                    "type":"provider_events","events":[{"kind":"text","text":"ok"}],
                    "outcome":{"status":"error","code":code}
                })
            );
            assert!(stream.handle(ProviderEnd {}).is_none());
        }
    }

    #[test]
    fn byte_limits_are_terminal_and_measured_across_fragments() {
        let mut stream = start(Provider::Ollama, false);
        let error = json!({"status":"error","code":"stream_limit"});
        assert_eq!(
            data(&mut stream, &"а".repeat(MAX_CHUNK / 2 + 1))["outcome"],
            error
        );
        let mut stream = start(Provider::Ollama, false);
        for _ in 0..MAX_LINE / MAX_CHUNK {
            assert!(data(&mut stream, &"x".repeat(MAX_CHUNK))["outcome"].is_null());
        }
        assert_eq!(data(&mut stream, "x")["outcome"], error);
        assert!(stream.handle(ProviderEnd {}).is_none());
        let mut stream = start(Provider::Llama, false);
        stream.received = MAX_STREAM - 1;
        assert!(data(&mut stream, "\n")["outcome"].is_null());
        assert_eq!(data(&mut stream, "\n")["outcome"], error);
    }

    #[test]
    fn carry_and_many_tiny_events_still_fit_one_response_frame() {
        let mut stream = start(Provider::Ollama, true);
        let prefix = r#"{"message":{"content":""#;
        let suffix = r#""}}"#;
        let line = format!(
            "{}{}{}",
            prefix,
            "x".repeat(MAX_LINE - prefix.len() - suffix.len()),
            suffix
        );
        for chunk in line.as_bytes().chunks(MAX_CHUNK) {
            assert!(data(&mut stream, std::str::from_utf8(chunk).unwrap())["outcome"].is_null());
        }
        let tiny = "{\"message\":{\"thinking\":\"x\",\"content\":\"y\"}}\n";
        let n = (MAX_CHUNK - 1) / tiny.len();
        let reply = data(&mut stream, &format!("\n{}", tiny.repeat(n)));
        assert_eq!(reply["events"].as_array().unwrap().len(), 1 + 2 * n);
        assert!(reply["outcome"].is_null());
        assert!(serde_json::to_vec(&reply).unwrap().len() + 1024 < 256 * 1024);
    }
}
