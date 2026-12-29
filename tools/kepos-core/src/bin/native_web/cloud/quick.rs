//! Two independent gates before the first request can reach the profile:
//! the connector must announce protected OTP mode, and an anonymous HTTPS
//! request to its assigned hostname must redirect to the OTP broker.
use super::{Access, Result, command, config, program, redirected, temp};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::mpsc,
    time::{Instant, sleep, timeout},
};

const OTP: &str =
    "Cloudflare не подтвердил режим One-Time PIN. Проверьте сеть и обновите cloudflared.";
const GATE: &str = "Вход по почте не подтверждён. Доступ к Kepos остался закрыт.";

#[derive(Default)]
struct Startup {
    host: Option<String>,
    otp: bool,
    protected: bool,
}
impl Startup {
    fn feed(&mut self, line: &str) -> Option<String> {
        self.otp |= line.contains("Authentication: One-Time PIN");
        self.protected |= line.contains("Your protected quick Tunnel has been created");
        for word in line.split_ascii_whitespace() {
            if let Some(host) = word.strip_prefix("https://")
                && let Some(label) = host.strip_suffix(".trycloudflare.com")
                && (2..=63).contains(&label.len())
                && label != "login"
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
            {
                self.host = Some(host.into())
            }
        }
        if self.otp && self.protected {
            self.host.take()
        } else {
            None
        }
    }
}

async fn drain(mut stream: impl AsyncRead + Unpin, sender: mpsc::Sender<String>) {
    let mut buffer = [0; 4096];
    let mut line = Vec::new();
    while let Ok(n) = stream.read(&mut buffer).await {
        if n == 0 {
            break;
        }
        if sender.is_closed() {
            continue;
        }
        for &c in &buffer[..n] {
            if c == b'\n' {
                if line.len() <= 8192
                    && let Ok(s) = std::str::from_utf8(&line)
                {
                    let _ = sender.send(s.into()).await;
                }
                line.clear();
            } else if line.len() <= 8192 {
                line.push(c)
            }
        }
    }
}

pub(super) async fn launch(listener: &str) -> Result<Access> {
    let email = std::env::var("KEPOS_EMAIL").unwrap_or_default();
    if !config::email(&email) {
        return Err("Укажите один адрес владельца в KEPOS_EMAIL. Группы и маски запрещены.");
    }
    let client = super::client()?;
    run(listener, &email, program()?, async |host| {
        redirected(&client, host, None).await
    })
    .await
}

async fn run(
    listener: &str,
    email: &str,
    binary: &std::path::Path,
    probe: impl AsyncFn(&str) -> bool,
) -> Result<Access> {
    let dir = temp()?;
    let expires = Instant::now() + Duration::from_secs(7200);
    let mut child = command(binary, dir.path())
        .args([
            "tunnel",
            "--no-autoupdate",
            "--url",
            &format!("http://{listener}"),
            "--allowed-mail",
            email,
        ])
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| OTP)?;
    let (tx, mut rx) = mpsc::channel(16);
    tokio::spawn(drain(child.stderr.take().ok_or(OTP)?, tx.clone()));
    tokio::spawn(drain(child.stdout.take().ok_or(OTP)?, tx));
    let ready = async {
        let mut startup = Startup::default();
        while let Some(line) = rx.recv().await {
            if let Some(host) = startup.feed(&line) {
                return Ok(host);
            }
        }
        Err(OTP)
    };
    let host = tokio::select! {
        result=timeout(Duration::from_secs(35),ready)=>result.map_err(|_|OTP)??,
        _=child.wait()=>return Err(OTP),
    };
    drop(rx);
    let probe = async {
        for _ in 0..30 {
            if probe(&host).await {
                return Ok(());
            }
            sleep(Duration::from_millis(1200)).await;
        }
        Err(GATE)
    };
    tokio::select! {
        result=probe=>result?,
        _=child.wait()=>return Err(GATE),
    }
    if child.try_wait().map_err(|_| GATE)?.is_some() {
        return Err(GATE);
    }
    println!(
        "Временный вход через Cloudflare на два часа. Сначала подтвердите почту, затем введите код Kepos."
    );
    Access::new(host, None, dir, child, Some(expires))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn temporary_connector_lives_only_under_verified_gate() {
        use std::{fs, os::unix::fs::PermissionsExt};
        let fixture = temp().unwrap();
        let script = fixture.path().join("connector");
        fs::write(&script,r#"#!/bin/sh
test "$*" = "tunnel --no-autoupdate --url http://127.0.0.1:42 --allowed-mail owner@example.invalid" || exit 1
echo 'Your protected quick Tunnel has been created'
echo 'https://test-name.trycloudflare.com' >&2
echo 'Authentication: One-Time PIN'
exec /bin/sleep 8
"#).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let before = Instant::now();
        let mut a = run(
            "127.0.0.1:42",
            "owner@example.invalid",
            &script,
            async |host| host == "test-name.trycloudflare.com",
        )
        .await
        .unwrap();
        let folder = a.dir.path().to_path_buf();
        assert_ne!(folder, fixture.path());
        assert!(a.expires.unwrap() >= before + Duration::from_secs(7200));
        let mut headers = hyper::HeaderMap::new();
        headers.insert("host", "test-name.trycloudflare.com".parse().unwrap());
        assert!(!a.gate.accepts(&headers).await);
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        assert!(a.gate.accepts(&headers).await);
        headers.append("host", "other.trycloudflare.com".parse().unwrap());
        assert!(!a.gate.accepts(&headers).await);
        a.child.kill().await.unwrap();
        drop(a);
        assert!(!folder.exists());
    }
    #[test]
    fn connector_alone_is_not_enough() {
        for url in [
            "https://login.trycloudflare.com",
            "https://home.trycloudflare.com.example.org",
            "https://home.trycloudflare.com/path",
            "http://home.trycloudflare.com",
        ] {
            let mut s = Startup::default();
            assert!(s.feed(url).is_none());
            assert!(s.feed("Authentication: One-Time PIN").is_none());
            assert!(
                s.feed("Your protected quick Tunnel has been created!")
                    .is_none()
            );
            assert_eq!(
                s.feed("| https://sample-123.trycloudflare.com |").unwrap(),
                "sample-123.trycloudflare.com"
            );
        }
    }
}
