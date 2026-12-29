//! Local JSON Lines transport. Only the opt-in v2 slot uses an inherited directory.
#![forbid(unsafe_code)]
mod daemon;
mod slot;

use kepos_core::protocol::{Engine, Request, Response};
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

const MAX_FRAME: u64 = 256 * 1024;
const VERSION: u8 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    v: u8,
    seq: u32,
    event: Request,
}

#[derive(Serialize)]
struct Output {
    v: u8,
    seq: u32,
    event: Response,
}

/// Both transports use the same bounded framing, global sequence and flush.
fn exchange(
    mut input: impl BufRead,
    mut output: impl Write,
    mut process: impl FnMut(u32, &[u8]) -> io::Result<Vec<u8>>,
) -> io::Result<()> {
    let mut frame = Vec::new();
    for seq in 1..=u32::MAX {
        frame.clear();
        let size = input
            .by_ref()
            .take(MAX_FRAME + 1)
            .read_until(b'\n', &mut frame)?;
        if size == 0 {
            return Ok(());
        }
        if frame.pop() != Some(b'\n') || frame.first() != Some(&b'{') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let encoded = process(seq, &frame)?;
        if encoded.len() as u64 > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&encoded)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Err(io::ErrorKind::InvalidData.into())
}

fn serve(input: impl BufRead, output: impl Write) -> io::Result<()> {
    let mut session = Engine::default();
    exchange(input, output, |seq, frame| {
        let request: Input =
            serde_json::from_slice(frame).map_err(|_| io::ErrorKind::InvalidData)?;
        if request.seq != seq || request.v != VERSION {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let response = Output {
            v: VERSION,
            seq,
            event: session
                .handle(request.event)
                .ok_or(io::ErrorKind::InvalidData)?,
        };
        Ok(serde_json::to_vec(&response)?)
    })
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    if mode.as_deref() == Some(std::ffi::OsStr::new("art")) {
        let mut number = || args.next()?.into_string().ok()?.parse::<u32>().ok();
        if let (Some(seed), Some(index), None) = (number(), number(), args.next()) {
            let card = kepos_core::art::card(seed, index);
            let mut out = io::stdout().lock();
            if serde_json::to_writer(&mut out, &card).is_ok() && writeln!(out).is_ok() {
                return ExitCode::SUCCESS;
            }
            return ExitCode::FAILURE;
        }
        eprintln!("Usage: kepos-core art SEED INDEX");
        return ExitCode::FAILURE;
    }
    let mut args = args.peekable();
    let model_slot = mode.as_deref() == Some(std::ffi::OsStr::new("serve"))
        && args.next_if(|arg| arg == "--model-slot").is_some();
    match (mode.as_deref().and_then(|s| s.to_str()), args.next()) {
        (Some(command @ ("stdio" | "serve")), None) => {
            let input = io::stdin().lock();
            let output = io::stdout().lock();
            let result = if command == "serve" {
                daemon::serve(input, output, model_slot)
            } else {
                serve(input, output)
            };
            if result.is_ok() {
                ExitCode::SUCCESS
            } else {
                // A failed request may contain private source. Never echo it.
                eprintln!("Kepos Core: invalid or interrupted stream");
                ExitCode::FAILURE
            }
        }
        (Some("skills"), None) => {
            let mut out = io::stdout().lock();
            if serde_json::to_writer(&mut out, &kepos_core::skills::catalog()).is_ok()
                && writeln!(out).is_ok()
            {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        (Some("--version"), None) => {
            println!(
                "kepos-core {} (stdio v{VERSION})",
                env!("CARGO_PKG_VERSION")
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!(
                "Usage: kepos-core stdio | serve [--model-slot] | skills | art SEED INDEX | --version"
            );
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const PING: &str = "{\"v\":1,\"seq\":1,\"event\":{\"type\":\"ping\"}}\n";

    #[test]
    fn one_line_per_request() {
        let mut out = vec![];
        serve(PING.as_bytes(), &mut out).unwrap();
        assert_eq!(out, b"{\"v\":1,\"seq\":1,\"event\":{\"type\":\"pong\"}}\n");
        assert!(serve(format!("{PING}{PING}").as_bytes(), Vec::new()).is_err());
    }

    #[test]
    fn protocol_errors_do_not_echo_input() {
        for bad in [
            PING.trim_end().to_owned(),
            PING.replace("1", "2"),
            PING.replace("\"v\":1", "\"v\":0"),
            PING.replace("\"type\"", "\"path\":\"private\",\"type\""),
            PING.replace("ping", "exec"),
            "[1,1,{\"type\":\"ping\"}]\n".to_string(),
            "x".repeat(MAX_FRAME as usize + 1) + "\n",
        ] {
            let mut out = vec![];
            assert!(serve(bad.as_bytes(), &mut out).is_err());
            assert!(out.is_empty());
        }
    }
}
