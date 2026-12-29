//! Single-use local inference over private pipes. The host holds stdin open
//! for the lifetime of the request. Losing it also closes any pending POST.
#![forbid(unsafe_code)]
use kepos_core::local_http::{Error, MAX_INPUT, Options, Payload, Session, Target};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;
use std::sync::mpsc::{Receiver, sync_channel};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Select { id: String, vision: bool },
    Open { target: Target },
    Count { parts: Vec<String> },
    Prepare { options: Options },
    Generate { payload: Payload },
}

fn commands() -> Receiver<Command> {
    let (tx, rx) = sync_channel(0);
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = Vec::new();
            if input
                .by_ref()
                .take(MAX_INPUT as u64 + 1)
                .read_until(b'\n', &mut line)
                .is_err()
                || line.is_empty()
            {
                // In particular, never leave a model computing after the
                // launcher disappeared during a blocking network read.
                std::process::exit(1)
            }
            if line.pop() != Some(b'\n') {
                return;
            }
            let Ok(command) = serde_json::from_slice(&line) else {
                return;
            };
            drop(line);
            if tx.send(command).is_err() {
                return;
            }
        }
    });
    rx
}

fn write(value: impl Serialize) -> Result<(), Error> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &value).map_err(|_| Error::Interrupted)?;
    writeln!(output)
        .and_then(|_| output.flush())
        .map_err(|_| Error::Interrupted)
}

fn serve() -> Result<(), Error> {
    let rx = commands();
    let next = || rx.recv().map_err(|_| Error::Invalid);
    let session = match next()? {
        Command::Select { id, vision } => Session::open_selected(&id, vision)?,
        Command::Open { target } => Session::open(target)?,
        _ => return Err(Error::Invalid),
    };
    write(json!({"type":"connected","identity":session.identity()}))?;
    let mut remaining = 64;
    let prepared = loop {
        match next()? {
            Command::Count { parts } if remaining > 0 => {
                remaining -= 1;
                write(json!({"type":"counted","tokens":session.count(&parts)?}))?;
            }
            Command::Prepare { options } => break session.prepare(options)?,
            _ => return Err(Error::Invalid),
        }
    };
    write(prepared.plan())?;
    let Command::Generate { payload } = next()? else {
        return Err(Error::Invalid);
    };
    prepared.generate(payload, write)
}

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    if args.next().is_some() {
        return ExitCode::FAILURE;
    }
    let ready = json!({"type":"inference_worker","v":1});
    let result = match mode.as_deref().and_then(|s| s.to_str()) {
        Some("probe") => write(ready),
        Some("probe-select") => write(ready),
        Some("stdio") => write(ready).and_then(|_| serve()),
        _ => return ExitCode::FAILURE,
    };
    if let Err(e) = result {
        let _ = write(json!({"type":"failed","code":e.code()}));
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
