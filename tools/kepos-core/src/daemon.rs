//! Multiplexed stdio v2. Each channel owns a v1 engine or one slot request
//! until close, cancel, rejection or EOF. No state survives the input pipe.
use crate::{MAX_FRAME, exchange, slot::ModelSlot};
use kepos_core::protocol::{Engine, Request, Response};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};

const VERSION: u8 = 2;
const CHANNELS: usize = 32;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    v: u8,
    seq: u32,
    channel: u32,
    op: Operation,
    #[serde(default)]
    event: Payload,
}

// Accept operation strings only, including for unit variants.
#[derive(Deserialize)]
#[serde(field_identifier, rename_all = "snake_case")]
enum Operation {
    Open,
    Call,
    Close,
    Cancel,
}

// Keep the typed event's duplicate-key checks. A well-framed but invalid
// payload belongs to one channel, unlike a malformed outer envelope. Explicit
// null is an invalid event, not an omitted field on close or cancel.
#[derive(Default, Deserialize)]
#[serde(untagged)]
enum Payload {
    Event(Request),
    Slot(SlotRequest),
    Invalid(IgnoredAny),
    #[default]
    #[serde(skip)]
    Missing,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum SlotRequest {
    AcquireSlot {},
    ProbeSlot {},
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum SlotResponse {
    #[serde(rename = "slot_acquired")]
    Acquired {},
    #[serde(rename = "slot_free")]
    Free {},
    #[serde(rename = "slot_busy")]
    Busy {},
}

#[derive(Serialize)]
#[serde(untagged)]
enum Event {
    Core(Response),
    Slot(SlotResponse),
}

#[derive(Serialize)]
struct Output {
    v: u8,
    seq: u32,
    channel: u32,
    #[serde(flatten)]
    reply: Reply,
}

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Reply {
    Result { event: Event },
    Closed {},
    Cancelled {},
    Rejected {},
}

enum Channel {
    Task(Engine),
    Slot,
}

#[derive(Default)]
struct Sessions {
    live: BTreeMap<u32, Channel>,
    slot: Option<ModelSlot>,
}

impl Sessions {
    fn remove(&mut self, channel: u32) -> io::Result<Option<Channel>> {
        let prior = self.live.remove(&channel);
        if let Some(slot) = self.slot.as_mut() {
            slot.release(channel)?;
        }
        Ok(prior)
    }

    fn dispatch(&mut self, input: Input) -> io::Result<Reply> {
        let channel = input.channel;
        // Remove first: a rejected operation, including a duplicate open,
        // consumes that channel alone. Only a successful step restores it.
        let prior = self.remove(channel)?;
        let can_open = channel == input.seq && self.live.len() < CHANNELS;
        let (mut engine, event) = match (input.op, prior, input.event) {
            (Operation::Open, None, Payload::Slot(operation)) if can_open => {
                let Some(slot) = self.slot.as_mut() else {
                    return Ok(Reply::Rejected {});
                };
                let result = match operation {
                    SlotRequest::ProbeSlot {} if slot.available()? => SlotResponse::Free {},
                    SlotRequest::AcquireSlot {} if slot.acquire(channel)? => {
                        SlotResponse::Acquired {}
                    }
                    _ => SlotResponse::Busy {},
                };
                // A busy request is not a waiter. It cannot later acquire
                // the slot through call, nor release a different owner's lock.
                self.live.insert(channel, Channel::Slot);
                return Ok(Reply::Result {
                    event: Event::Slot(result),
                });
            }
            (Operation::Open, None, Payload::Event(event)) if can_open => {
                (Engine::default(), event)
            }
            (Operation::Call, Some(Channel::Task(engine)), Payload::Event(event)) => {
                (engine, event)
            }
            (Operation::Close, Some(_), Payload::Missing) => return Ok(Reply::Closed {}),
            (Operation::Cancel, Some(_), Payload::Missing) => return Ok(Reply::Cancelled {}),
            _ => return Ok(Reply::Rejected {}),
        };
        let Some(event) = engine.handle(event) else {
            return Ok(Reply::Rejected {});
        };
        self.live.insert(channel, Channel::Task(engine));
        Ok(Reply::Result {
            event: Event::Core(event),
        })
    }

    fn encode(&mut self, mut output: Output) -> io::Result<Vec<u8>> {
        let encoded = serde_json::to_vec(&output)?;
        if encoded.len() as u64 <= MAX_FRAME {
            return Ok(encoded);
        }
        // Never send a partial response or keep an engine that advanced
        // without its caller receiving the corresponding result.
        self.remove(output.channel)?;
        output.reply = Reply::Rejected {};
        Ok(serde_json::to_vec(&output)?)
    }

    fn process(&mut self, seq: u32, frame: &[u8]) -> io::Result<Vec<u8>> {
        let input: Input = serde_json::from_slice(frame).map_err(|_| io::ErrorKind::InvalidData)?;
        if input.v != VERSION || input.seq != seq {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let channel = input.channel;
        let reply = self.dispatch(input)?;
        self.encode(Output {
            v: VERSION,
            seq,
            channel,
            reply,
        })
    }

    fn run(mut self, input: impl BufRead, output: impl Write) -> io::Result<()> {
        let result = exchange(input, output, |seq, frame| self.process(seq, frame));
        if let Some(slot) = self.slot.as_mut() {
            slot.shutdown()?;
        }
        result
    }
}

pub(super) fn serve(input: impl BufRead, output: impl Write, model_slot: bool) -> io::Result<()> {
    Sessions {
        slot: model_slot.then(ModelSlot::inherited).transpose()?,
        ..Default::default()
    }
    .run(input, output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use kepos_core::session;

    #[test]
    fn oversized_result_discards_only_its_channel_before_any_write() {
        let mut sessions = Sessions::default();
        for channel in [1, 2] {
            sessions
                .live
                .insert(channel, Channel::Task(Engine::default()));
        }
        let event = Response::Edit(session::Response::Verify {
            revision: 1,
            source: "x".repeat(MAX_FRAME as usize),
        });
        let reply = sessions
            .encode(Output {
                v: VERSION,
                seq: 3,
                channel: 1,
                reply: Reply::Result {
                    event: Event::Core(event),
                },
            })
            .unwrap();
        assert_eq!(reply, br#"{"v":2,"seq":3,"channel":1,"op":"rejected"}"#);
        assert!(!sessions.live.contains_key(&1));
        assert!(sessions.live.contains_key(&2));
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod lock_tests {
    use super::*;
    use serde_json::{Value, json};
    use std::fs::{File, create_dir, remove_dir};

    fn with_directory(name: &str, test: impl FnOnce(File, ModelSlot)) {
        let path = std::env::temp_dir().join(format!("kepos-slot-{}-{name}", std::process::id()));
        create_dir(&path).unwrap();
        let other = ModelSlot::new(File::open(&path).unwrap()).unwrap();
        test(File::open(&path).unwrap(), other);
        remove_dir(path).unwrap();
    }

    fn sessions(directory: &File) -> Sessions {
        Sessions {
            slot: Some(ModelSlot::new(directory.try_clone().unwrap()).unwrap()),
            ..Default::default()
        }
    }

    #[test]
    fn rejects_non_directory_handles() {
        let file = File::open(std::env::current_exe().unwrap()).unwrap();
        assert!(ModelSlot::new(file).is_err());
    }

    #[test]
    fn only_ending_the_owner_releases_the_lock() {
        with_directory("channels", |directory, mut other| {
            let mut server = sessions(&directory);
            let mut seq = 0;
            let mut step = |channel: u32, op: &str, event: Option<Value>, expected: &str| {
                seq += 1;
                let mut input = json!({"v":2,"seq":seq,"channel":channel,"op":op});
                if let Some(value) = event {
                    input["event"] = value;
                }
                let reply = server.process(seq, input.to_string().as_bytes()).unwrap();
                let mut wanted = json!({"v":2,"seq":seq,"channel":channel,"op":expected});
                if expected.starts_with("slot_") {
                    wanted["op"] = json!("result");
                    wanted["event"] = json!({"type":expected});
                }
                assert_eq!(serde_json::from_slice::<Value>(&reply).unwrap(), wanted);
            };
            let acquire = || Some(json!({"type":"acquire_slot"}));
            step(1, "open", acquire(), "slot_acquired");
            step(2, "open", acquire(), "slot_busy");
            step(2, "close", None, "closed");
            step(4, "open", acquire(), "slot_busy");
            step(4, "call", acquire(), "rejected");
            step(
                6,
                "open",
                Some(json!({"type":"acquire_slot","path":"private"})),
                "rejected",
            );
            assert!(!other.acquire(1).unwrap());
            step(1, "cancel", None, "cancelled");
            assert!(other.acquire(1).unwrap());
            step(8, "open", acquire(), "slot_busy");
            other.release(1).unwrap();
            step(9, "open", acquire(), "slot_acquired");
            step(8, "cancel", None, "cancelled");
            assert!(!other.acquire(1).unwrap());
            step(9, "call", Some(json!({"type":"ping"})), "rejected");
            step(12, "open", acquire(), "slot_acquired");
            step(12, "open", acquire(), "rejected");
            step(14, "open", acquire(), "slot_acquired");
            step(14, "close", None, "closed");
            assert!(other.acquire(1).unwrap());
            other.shutdown().unwrap();
        });
    }

    #[test]
    fn eof_and_broken_envelopes_unlock_even_with_the_original_fd_open() {
        with_directory("shutdown", |directory, mut other| {
            for tail in ["", "broken\n"] {
                let input = format!(
                    "{{\"v\":2,\"seq\":1,\"channel\":1,\"op\":\"open\",\"event\":{{\"type\":\"acquire_slot\"}}}}\n{tail}"
                );
                let mut output = Vec::new();
                let status = sessions(&directory).run(input.as_bytes(), &mut output);
                assert_eq!(status.is_ok(), tail.is_empty());
                assert_eq!(
                    serde_json::from_slice::<Value>(&output).unwrap()["event"]["type"],
                    "slot_acquired"
                );
                assert!(other.acquire(1).unwrap());
                other.shutdown().unwrap();
            }
        });
    }
}
