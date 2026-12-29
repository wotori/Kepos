//! Private stdio v2 reader for a single owner profile. No generic core calls,
//! supplied paths, SQL, write commands or external listeners.
#![forbid(unsafe_code)]
#[path = "../framing.rs"]
mod framing;

use kepos_core::store::{Error, Identity, MAX_BYTES, Query, Reader, SCHEMA, Snapshot};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io;
use std::path::Path;
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    v: u8,
    seq: u32,
    channel: u32,
    op: String,
    #[serde(default, deserialize_with = "present")]
    event: Option<Request>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Request>, D::Error> {
    Request::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Describe {},
    History { query: Query },
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Event {
    HistoryReady { schema: i64 },
    Snapshot { value: Snapshot },
    Problem { code: Error },
}

#[derive(Serialize)]
struct Output {
    v: u8,
    seq: u32,
    channel: u32,
    op: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    event: Option<Event>,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

// Stdio only. A CLI reader owns neither a writer nor a model connection.
// Keep the TUI response below its line limit, including envelope and LF.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn browse() -> io::Result<()> {
    use serde_json::json;
    const LIMIT: usize = 24 * 1024 * 1024 - 1;
    let reader = Reader::local();
    framing::exchange(
        256 * 1024,
        LIMIT as u64,
        io::stdin().lock(),
        io::stdout().lock(),
        |_, frame| {
            let response = match serde_json::from_slice(frame) {
                Err(_) => Err(Error::Invalid),
                Ok(request) => reader
                    .as_ref()
                    .map_err(|e| *e)
                    .and_then(|db| db.browse(request)),
            };
            let body = match response {
                Ok(value) => value,
                Err(Error::Limit) => json!({"status":413}),
                Err(Error::Invalid) => json!({"status":400}),
                Err(Error::Branch | Error::Missing | Error::Stale) => json!({"status":409}),
                Err(Error::Incompatible) => json!({"status":415}),
                Err(Error::Unavailable) => json!({"status":503}),
            };
            let mut bytes = Vec::from(br#"{"body":"#);
            serde_json::to_writer(&mut bytes, &body)?;
            bytes.push(b'}');
            if bytes.len() > LIMIT {
                return Ok(br#"{"body":{"status":413}}"#.to_vec());
            }
            Ok(bytes)
        },
    )
}

fn run() -> io::Result<()> {
    // The launcher passes the profile as cwd, and only the pinned file
    // identity as two decimal arguments. Query data only travels over stdin.
    let mut args = std::env::args().skip(1);
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if args.len() == 1 && std::env::args().nth(1).as_deref() == Some("browse") {
        return browse();
    }
    let (Some(mode), Some(dev), Some(ino), None) =
        (args.next(), args.next(), args.next(), args.next())
    else {
        return Err(invalid());
    };
    if mode != "serve" {
        return Err(invalid());
    }
    let reader = Reader::open(Path::new("."), Identity { dev, ino }).map_err(|_| invalid())?;
    let mut live = BTreeSet::new();
    framing::exchange(
        256 * 1024,
        MAX_BYTES as u64,
        io::stdin().lock(),
        io::stdout().lock(),
        |seq, frame| {
            let input: Input = serde_json::from_slice(frame).map_err(|_| invalid())?;
            if input.v != 2 || input.seq != seq {
                return Err(invalid());
            }
            let channel = input.channel;
            let prior = live.remove(&channel);
            let mut reply = Output {
                v: 2,
                seq,
                channel,
                op: "rejected",
                event: None,
            };
            match (input.op.as_str(), input.event, prior) {
                ("open", Some(event), false) if channel == seq && live.len() < 32 => {
                    live.insert(channel);
                    reply.op = "result";
                    reply.event = Some(match event {
                        Request::Describe {} => Event::HistoryReady { schema: SCHEMA },
                        Request::History { query } => match reader.snapshot(query) {
                            Ok(value) => Event::Snapshot { value },
                            Err(code) => Event::Problem { code },
                        },
                    });
                }
                ("close", None, true) => reply.op = "closed",
                ("cancel", None, true) => reply.op = "cancelled",
                _ => {}
            }
            let bytes = serde_json::to_vec(&reply)?;
            if bytes.len() <= MAX_BYTES {
                return Ok(bytes);
            }
            reply.event = Some(Event::Problem { code: Error::Limit });
            Ok(serde_json::to_vec(&reply)?)
        },
    )
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("Kepos Store: unavailable or invalid stream");
        ExitCode::FAILURE
    }
}
