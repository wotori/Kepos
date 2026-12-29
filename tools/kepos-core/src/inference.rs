//! Configure a local inference from host-verified capabilities. Endpoints,
//! model identities, prompts, files and structured schemas stay with the host.
use crate::provider::Provider;
use serde::{Deserialize, Serialize};

const MAX_COUNTER: u64 = (1 << 53) - 1;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub provider: Provider,
    pub capacity: u64,
    pub limit: u64,
    pub structured: bool,
    pub preview: bool,
    pub supported: bool,
    pub threads: Option<u32>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Inference { settings: Settings },
}

/// The host maps these fields onto its provider's fixed request template.
/// A missing toggle means this model has no switch for auxiliary output.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    InferenceReady {
        limit: u64,
        structured: bool,
        thinking: Option<bool>,
        threads: Option<u32>,
    },
}

pub fn configure(settings: Settings) -> Option<Response> {
    let Settings {
        provider,
        capacity,
        limit,
        structured,
        preview,
        supported,
        threads,
    } = settings;
    if limit == 0 || limit > capacity || capacity > MAX_COUNTER || threads == Some(0) {
        return None;
    }
    let thinking = supported.then_some(
        preview && !structured && limit >= u64::from(crate::chat::min_thinking_tokens()),
    );
    let threads = match provider {
        Provider::Ollama => threads,
        Provider::Llama => None,
    };
    Some(Response::InferenceReady {
        limit,
        structured,
        thinking,
        threads,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn settings() -> Settings {
        Settings {
            provider: Provider::Ollama,
            capacity: 8192,
            limit: 1024,
            structured: false,
            preview: true,
            supported: true,
            threads: Some(2),
        }
    }

    #[test]
    fn generation_controls_follow_verified_capabilities_and_remaining_capacity() {
        for provider in [Provider::Llama, Provider::Ollama] {
            for supported in [true, false] {
                for preview in [true, false] {
                    for structured in [true, false] {
                        for limit in [1, 1023, 1024, 2048] {
                            let result = configure(Settings {
                                provider,
                                supported,
                                preview,
                                structured,
                                limit,
                                ..settings()
                            });
                            assert_eq!(
                                result,
                                Some(Response::InferenceReady {
                                    limit,
                                    structured,
                                    thinking: supported
                                        .then_some(!structured && preview && limit >= 1024),
                                    threads: (provider == Provider::Ollama).then_some(2),
                                })
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn invalid_counts_and_untrusted_fields_cannot_start_a_stream() {
        for bad in [
            Settings {
                limit: 0,
                ..settings()
            },
            Settings {
                capacity: 1023,
                ..settings()
            },
            Settings {
                capacity: MAX_COUNTER + 1,
                ..settings()
            },
            Settings {
                threads: Some(0),
                ..settings()
            },
        ] {
            assert_eq!(configure(bad), None);
        }
        let raw = r#"{"type":"inference","settings":{"provider":"llama","capacity":2048,"limit":128,
          "preview":true,"structured":false,"supported":true,"url":"https://example.invalid"}}"#;
        assert!(serde_json::from_str::<Request>(raw).is_err());
    }
}
