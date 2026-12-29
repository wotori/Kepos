//! JSON Lines bridge for one TUI. A greeting is sent before accepting any
//! commands. Only an explicit zero permits startup of the standalone host.
use kepos_core::owner::{Client, Request, Route};
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};

fn write(out: &mut impl Write, value: Value) -> io::Result<()> {
    serde_json::to_writer(&mut *out, &value)?;
    writeln!(out)?;
    out.flush()
}

pub fn run() -> io::Result<()> {
    let home = std::env::home_dir().ok_or(io::ErrorKind::NotFound)?;
    let legacy = home.join("Library/Application Support/QwenRunner");
    let profile = if cfg!(target_os = "linux") && !legacy.join("conversations").try_exists()? {
        home.join(".local/share/kepos")
    } else {
        legacy
    };
    let mut out = io::stdout().lock();
    let Some(client) = Client::discover(&profile)? else {
        return write(&mut out, json!({"owner":0}));
    };
    write(&mut out, json!({"owner":1}))?;
    let mut input = io::stdin().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        // Python may escape every UTF-16 code unit as six ASCII characters.
        if input
            .by_ref()
            .take(256 * 1024 + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        if line.pop() != Some(b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let Ok(request) = serde_json::from_slice::<Request>(&line) else {
            write(&mut out, json!({"body":{"status":403}}))?;
            continue;
        };
        let response = client.call(&request, |text| {
            write(&mut out, json!({"event":{"text":text}}))
        });
        let body = match response {
            Ok(body) if request.route == Route::Live && body.get("turn").is_some() => {
                write(&mut out, json!({"event":body}))?;
                json!({})
            }
            Ok(body) => body,
            Err(_) => json!({"status":504}),
        };
        write(&mut out, json!({"body":body}))?;
    }
}
