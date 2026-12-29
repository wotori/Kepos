//! Private writer protocol, one transaction at a time. This binary is never
//! started by the model or the read-only adapter. A command failure consumes
//! the active transaction. A lost acknowledgement must never trigger replay.
#![forbid(unsafe_code)]
#[path = "../framing.rs"]
mod framing;

use kepos_core::store::writer::{Change, Job, Writer};
use kepos_core::store::{Identity, MAX_BYTES, SCHEMA};
use serde::Deserialize;
use serde_json::json;
use std::io;
use std::path::Path;
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    v: u8,
    seq: u32,
    command: Command,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Describe {},
    Begin {},
    Rollback {},
    Commit {
        change: Option<Change>,
        receipt: Option<Job>,
    },
    Job {
        job: Job,
    },
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn run() -> io::Result<()> {
    let mut args = std::env::args().skip(1);
    let (Some(mode), Some(dev), Some(ino), None) =
        (args.next(), args.next(), args.next(), args.next())
    else {
        return Err(invalid());
    };
    if mode != "serve" {
        return Err(invalid());
    }
    let writer = Writer::open(Path::new("."), Identity { dev, ino }).map_err(|_| invalid())?;
    let mut pending = None;
    framing::exchange(
        MAX_BYTES as u64,
        512,
        io::stdin().lock(),
        io::stdout().lock(),
        |seq, raw| {
            let Input {
                v,
                seq: actual,
                command,
            } = serde_json::from_slice(raw).map_err(|_| invalid())?;
            if v != 1 || seq != actual {
                return Err(invalid());
            }
            let outcome = match (seq, command, pending.take()) {
                (1, Command::Describe {}, None) => Ok(("ready", SCHEMA as usize)),
                (1, _, _) => return Err(invalid()),
                (_, Command::Begin {}, None) => writer.begin().map(|guard| {
                    pending = Some(guard);
                    ("locked", 0)
                }),
                (_, Command::Rollback {}, Some(tx)) => tx.rollback().map(|()| ("rolled_back", 0)),
                (_, Command::Commit { change, receipt }, Some(tx)) => {
                    tx.commit(change, receipt).map(|()| ("committed", 0))
                }
                (_, Command::Job { job }, None) => writer.job(job).map(|n| ("changed", n)),
                _ => return Err(invalid()),
            };
            let (status, value) = outcome.unwrap_or(("problem", 0));
            Ok(serde_json::to_vec(
                &json!({"v":1,"seq":seq,"status":status,"value":value}),
            )?)
        },
    )
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("Kepos Writer: unavailable or invalid stream");
        ExitCode::FAILURE
    }
}
