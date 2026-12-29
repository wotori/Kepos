//! Stdio-only local host. The TUI owns its lifetime and terminates it on Esc.
#![forbid(unsafe_code)]
use std::process::ExitCode;

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn run() -> std::io::Result<()> {
    use kepos_core::store::native::{Failure, Host};
    use serde_json::{Value, json};
    use std::io::{self, BufRead, Read, Write};

    fn send(output: &mut impl Write, body: Value) -> io::Result<()> {
        let bytes = serde_json::to_vec(&body)?;
        if bytes.len() >= 24 * 1024 * 1024 {
            output.write_all(br#"{"body":{"status":413}}"#)?
        } else {
            output.write_all(&bytes)?
        }
        output.write_all(b"\n")?;
        output.flush()
    }

    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let host = Host::local();
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if input
            .by_ref()
            .take(256 * 1024 + 1)
            .read_until(b'\n', &mut bytes)?
            == 0
        {
            return Ok(());
        }
        if bytes.pop() != Some(b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let result = match &host {
            Ok(host) => host.request(&bytes, |event| {
                send(&mut output, json!({"event":event})).is_ok()
            }),
            Err(e) => Err(Failure::Store(*e)),
        };
        let body = result.unwrap_or_else(|e| json!({"status":e.status()}));
        send(&mut output, json!({"body":body}))?;
    }
}
fn main() -> ExitCode {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if std::env::args().skip(1).eq(["stdio"]) && run().is_ok() {
        return ExitCode::SUCCESS;
    }
    ExitCode::FAILURE
}
