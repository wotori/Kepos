//! Single read-only operation. No model invocation, release or arbitrary
//! URL. Local file paths are returned only for the explicit scan command.
#![forbid(unsafe_code)]
use kepos_core::local_http::catalog;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Read};
use std::process::ExitCode;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Discover {},
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    Scan {
        roots: Vec<String>,
    },
}

fn run() -> Option<Value> {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next()?;
    if args.next().is_some() {
        return None;
    }
    match mode.to_str()? {
        "probe" => Some(json!({"type":"catalog","v":1})),
        "stdio" => {
            let mut input = vec![];
            io::stdin()
                .lock()
                .take(131073)
                .read_to_end(&mut input)
                .ok()?;
            if input.len() > 131072 {
                return None;
            }
            match serde_json::from_slice(&input).ok()? {
                Request::Discover {} => {
                    Some(json!({"type":"ready","models":catalog::discover().ok()?}))
                }
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                Request::Scan { roots } => {
                    Some(json!({"type":"files","scan":catalog::scan(roots).ok()?}))
                }
            }
        }
        _ => None,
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
