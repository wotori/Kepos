//! Private writer protocol, one transaction at a time. This binary is never
//! started by the model or the read-only adapter. A command failure consumes
//! the active transaction. A lost acknowledgement must never trigger replay.
#![forbid(unsafe_code)]
#[path = "../framing.rs"]
mod framing;

use kepos_core::queue;
use kepos_core::store::Error;
use kepos_core::store::bootstrap::{Bootstrap, Step};
use kepos_core::store::writer::{Binding, Change, Job, TurnTarget, Writer};
use kepos_core::store::{Identity, MAX_BYTES, SCHEMA};
use serde::Deserialize;
use serde_json::json;
use std::io;
use std::path::Path;
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input<T> {
    v: u8,
    seq: u32,
    command: T,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Describe {},
    QueueControl {
        input: queue::Command,
    },
    QueueBind {
        input: Binding,
    },
    QueueReselect {
        question: String,
    },
    CheckPath {
        id: String,
        branch: String,
        expected: Vec<String>,
    },
    Begin {},
    PrepareTurn {
        target: TurnTarget,
    },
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

fn queue_reply(seq: u32, decision: queue::Decision) -> io::Result<Vec<u8>> {
    Ok(serde_json::to_vec(&json!({
        "v":1, "seq":seq, "status":decision.action,
        "value":decision.previous.map_or(0, |index| index + 1)
    }))?)
}

fn run() -> io::Result<()> {
    let mut args = std::env::args().skip(1);
    let (Some(mode), Some(dev), Some(ino), None) =
        (args.next(), args.next(), args.next(), args.next())
    else {
        return Err(invalid());
    };
    if mode == "bootstrap" {
        return initialize(Identity { dev, ino });
    }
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
            }: Input<Command> = serde_json::from_slice(raw).map_err(|_| invalid())?;
            if v != 1 || seq != actual {
                return Err(invalid());
            }
            let outcome = match (seq, command, pending.take()) {
                (1, Command::Describe {}, None) => Ok(("ready", SCHEMA as usize)),
                (1, _, _) => return Err(invalid()),
                (_, Command::QueueReselect { question }, None) => {
                    if question.encode_utf16().count() > 8000 {
                        return Err(invalid());
                    }
                    Ok((
                        "reselect",
                        usize::from(kepos_core::queue_files::Plan::agent(&question).needs_file()),
                    ))
                }
                (_, Command::QueueControl { input }, None) => {
                    return queue_reply(seq, queue::decide(input).ok_or_else(invalid)?);
                }
                (_, Command::QueueBind { input }, None) => match writer.bind_queue(input) {
                    Ok(choice) => return queue_reply(seq, choice),
                    Err(Error::Stale) => Ok(("stale", 0)),
                    Err(error) => Err(error),
                },
                (
                    _,
                    Command::CheckPath {
                        id,
                        branch,
                        expected,
                    },
                    None,
                ) => writer
                    .matches_path(&id, &branch, &expected)
                    .map(|same| ("matched", usize::from(same))),
                (_, Command::Begin {}, None) => writer.begin().map(|guard| {
                    pending = Some(guard);
                    ("locked", 0)
                }),
                (_, Command::PrepareTurn { target }, Some(mut tx)) => {
                    // Negative checks are read-only. Retain the guard so the
                    // host can roll back or use its legacy encoder on code 1.
                    let code = match tx.prepare_turn(target) {
                        Ok(()) => 0,
                        Err(Error::Incompatible) => 1,
                        Err(Error::Missing) => 2,
                        Err(Error::Branch) => 3,
                        Err(Error::Invalid | Error::Limit | Error::Stale) => 4,
                        Err(Error::Unavailable) => return Err(invalid()),
                    };
                    pending = Some(tx);
                    Ok(("checked", code))
                }
                (_, Command::Rollback {}, Some(tx)) => tx.rollback().map(|()| ("rolled_back", 0)),
                (_, Command::Commit { change, receipt }, Some(tx)) => {
                    tx.commit(change, receipt).map(|()| ("committed", 0))
                }
                (_, Command::Job { job }, None) => writer.job(job).map(|n| ("changed", n)),
                _ => return Err(invalid()),
            };
            let (status, value) = match outcome {
                Ok(reply) => reply,
                Err(Error::Stale) => ("problem", 1),
                Err(_) => ("problem", 0),
            };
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

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Startup {
    Inspect {},
    Decode { id: Option<String> },
    Apply { step: Step },
    Finish {},
    Abort {},
}

// Separate process mode. A live history writer cannot re-enter migration,
// and a bootstrap stream cannot delete or edit an existing conversation.
fn initialize(expected: Identity) -> io::Result<()> {
    let profile = Bootstrap::open(Path::new("."), expected).map_err(|_| invalid())?;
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
            }: Input<Startup> = serde_json::from_slice(raw).map_err(|_| invalid())?;
            if v != 1 || seq != actual {
                return Err(invalid());
            }
            let (status, value) = match (seq, command, pending.take()) {
                (1, Startup::Inspect {}, None) => match profile.begin() {
                    Ok(tx) => {
                        let new = u8::from(tx.is_new());
                        pending = Some(tx);
                        ("profile", new)
                    }
                    Err(Error::Missing) => ("profile", 2),
                    Err(Error::Invalid) => ("profile", 3),
                    Err(_) => ("problem", 0),
                },
                (_, Startup::Decode { id }, Some(tx)) => match tx.decode(id.as_deref()) {
                    Ok(step) => match tx.apply(step) {
                        Ok(tx) => {
                            pending = Some(tx);
                            ("decoded", 0)
                        }
                        Err(_) => ("problem", 0),
                    },
                    Err(Error::Incompatible) if id.is_some() => {
                        pending = Some(tx);
                        ("decoded", 1)
                    }
                    Err(Error::Limit) if !tx.is_new() => {
                        pending = Some(tx);
                        ("decoded", 1)
                    }
                    Err(_) => ("problem", 0),
                },
                (_, Startup::Apply { step }, Some(tx)) => match tx.apply(step) {
                    Ok(tx) => {
                        pending = Some(tx);
                        ("applied", 0)
                    }
                    Err(_) => ("problem", 0),
                },
                (_, Startup::Abort {}, Some(tx)) => {
                    drop(tx);
                    ("aborted", 0)
                }
                (_, Startup::Finish {}, Some(tx)) => match tx.finish() {
                    Ok(()) => ("initialized", SCHEMA as u8),
                    Err(_) => ("problem", 0),
                },
                _ => return Err(invalid()),
            };
            Ok(serde_json::to_vec(
                &json!({"v":1,"seq":seq,"status":status,"value":value}),
            )?)
        },
    )
}
