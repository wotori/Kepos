//! Multiplexed stdio v2. Each channel owns a v1 engine until close, cancel,
//! rejection or EOF. No channels or sequence numbers survive the input pipe.
use crate::{MAX_FRAME, exchange};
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
    Invalid(IgnoredAny),
    #[default]
    #[serde(skip)]
    Missing,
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
    Result { event: Response },
    Closed {},
    Cancelled {},
    Rejected {},
}

#[derive(Default)]
struct Sessions {
    live: BTreeMap<u32, Engine>,
}

impl Sessions {
    fn dispatch(&mut self, input: Input) -> Option<Reply> {
        let channel = input.channel;
        // Remove first: a rejected operation, including a duplicate open,
        // consumes that channel alone. Only a successful step restores it.
        let prior = self.live.remove(&channel);
        let (mut engine, event) = match (input.op, prior, input.event) {
            (Operation::Open, None, Payload::Event(event))
                if channel == input.seq && self.live.len() < CHANNELS =>
            {
                (Engine::default(), event)
            }
            (Operation::Call, Some(engine), Payload::Event(event)) => (engine, event),
            (Operation::Close, Some(_), Payload::Missing) => return Some(Reply::Closed {}),
            (Operation::Cancel, Some(_), Payload::Missing) => return Some(Reply::Cancelled {}),
            _ => return None,
        };
        let event = engine.handle(event)?;
        self.live.insert(channel, engine);
        Some(Reply::Result { event })
    }

    fn encode(&mut self, mut output: Output) -> io::Result<Vec<u8>> {
        let encoded = serde_json::to_vec(&output)?;
        if encoded.len() as u64 <= MAX_FRAME {
            return Ok(encoded);
        }
        // Never send a partial response or keep an engine that advanced
        // without its caller receiving the corresponding result.
        self.live.remove(&output.channel);
        output.reply = Reply::Rejected {};
        Ok(serde_json::to_vec(&output)?)
    }

    fn process(&mut self, seq: u32, frame: &[u8]) -> io::Result<Vec<u8>> {
        let input: Input = serde_json::from_slice(frame).map_err(|_| io::ErrorKind::InvalidData)?;
        if input.v != VERSION || input.seq != seq {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let channel = input.channel;
        let reply = self.dispatch(input).unwrap_or(Reply::Rejected {});
        self.encode(Output {
            v: VERSION,
            seq,
            channel,
            reply,
        })
    }
}

pub(super) fn serve(input: impl BufRead, output: impl Write) -> io::Result<()> {
    let mut sessions = Sessions::default();
    exchange(input, output, |seq, frame| sessions.process(seq, frame))
}

#[cfg(test)]
mod tests {
    use super::*;
    use kepos_core::session;

    #[test]
    fn oversized_result_discards_only_its_channel_before_any_write() {
        let mut sessions = Sessions::default();
        for channel in [1, 2] {
            sessions.live.insert(channel, Engine::default());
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
                reply: Reply::Result { event },
            })
            .unwrap();
        assert_eq!(reply, br#"{"v":2,"seq":3,"channel":1,"op":"rejected"}"#);
        assert!(!sessions.live.contains_key(&1));
        assert!(sessions.live.contains_key(&2));
    }
}
