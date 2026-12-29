//! Single command per invocation. Only the local authenticated owner
//! adapter may submit a confirmed release. OS signals stay with the host.
#![forbid(unsafe_code)]
use kepos_core::local_http::memory::{Manager, Process, Purpose};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Read};
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Snapshot {
        processes: Option<Vec<Process>>,
    },
    Admit {
        processes: Option<Vec<Process>>,
        model: String,
        purpose: Purpose,
        allow_multiple: bool,
    },
    Release {
        processes: Option<Vec<Process>>,
        id: String,
        key: String,
        confirm: bool,
    },
}

fn run() -> Option<Value> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next()?;
    if args.next().is_some() {
        return None;
    }
    if mode == "probe" {
        return Some(json!({"type":"memory","v":1}));
    }
    if mode != "stdio" {
        return None;
    }
    let mut input = vec![];
    io::stdin()
        .lock()
        .take(262145)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() > 262144 {
        return None;
    }
    let command = serde_json::from_slice(&input).ok()?;
    let manager = Manager::local().ok()?;
    match command {
        Request::Snapshot { processes } => {
            Some(json!({"type":"snapshot","state": manager.snapshot(processes.as_deref())}))
        }
        Request::Admit {
            processes,
            model,
            purpose,
            allow_multiple,
        } => {
            if model.is_empty() || model.encode_utf16().count() > 170 {
                return None;
            }
            let state = manager.snapshot(processes.as_deref());
            Some(json!({"type":"admission","decision":state.admit(&model,purpose,allow_multiple)}))
        }
        Request::Release {
            processes,
            id,
            key,
            confirm: true,
        } => Some(match manager.release(&id, &key, processes.as_deref()) {
            Ok(result) => json!(result),
            Err(reason) => json!({"type":"refused","reason":reason}),
        }),
        Request::Release { confirm: false, .. } => None,
    }
}

fn main() -> ExitCode {
    match run() {
        Some(output) if serde_json::to_writer(io::stdout().lock(), &output).is_ok() => {
            ExitCode::SUCCESS
        }
        _ => ExitCode::FAILURE,
    }
}
