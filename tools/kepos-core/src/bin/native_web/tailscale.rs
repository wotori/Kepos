//! Foreground Serve only. No persistent Serve configuration, Funnel or DNS changes.
use super::{
    Value,
    personal::{Pairing, unique},
};
use hyper::HeaderMap;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    time::timeout,
};

pub(super) struct Access {
    scheme: &'static str,
    login: String,
    host: String,
    pub pairing: Pairing,
}
type Result<T> = std::result::Result<T, &'static str>;
const READ: &str = "Не удалось прочитать состояние Tailscale. Проверьте tailscale status.";
const LIMIT: u64 = 8 * 1024 * 1024;

fn binary() -> &'static str {
    [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/local/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
    ]
    .into_iter()
    .find(|p| Path::new(p).is_file())
    .unwrap_or("tailscale")
}

async fn read(program: &str, args: &[&str]) -> Result<Value> {
    timeout(Duration::from_secs(8), async {
        let mut child = Command::new(program)
            .args(args)
            .arg("--json")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| READ)?;
        let mut bytes = Vec::new();
        if child
            .stdout
            .take()
            .ok_or(READ)?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| READ)?
            > LIMIT as usize
            || !child.wait().await.map_err(|_| READ)?.success()
        {
            return Err(READ);
        }
        serde_json::from_slice(&bytes).map_err(|_| READ)
    })
    .await
    .map_err(|_| READ)?
}

impl Access {
    fn config(status: &Value, existing: &Value) -> Result<Self> {
        let node = &status["Self"];
        if status["BackendState"] != "Running" || node["Online"] != true {
            return Err("Подключите этот компьютер к Tailscale и повторите запуск.");
        }
        let account = "Нужна личная учётная запись Tailscale на устройстве без тегов.";
        let user = node["UserID"].as_u64().filter(|n| *n > 0).ok_or(account)?;
        if !node["Tags"].is_null() && !node["Tags"].as_array().is_some_and(Vec::is_empty) {
            return Err(account);
        }
        let login = status["User"][user.to_string()]["LoginName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(account)?;
        let name = node["DNSName"].as_str().unwrap_or_default();
        let name = name.strip_suffix('.').unwrap_or(name).to_ascii_lowercase();
        let valid = |s: &str| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        };
        if status["CurrentTailnet"]["MagicDNSEnabled"] != true
            || !matches!(name.split('.').collect::<Vec<_>>().as_slice(), [a,b,"ts","net"] if valid(a) && valid(b))
        {
            return Err("Включите MagicDNS в Tailscale.");
        }
        let busy = |v: &Value| {
            v["TCP"].get("8787").is_some() || v["AllowFunnel"][format!("{name}:8787")] == true
        };
        if !existing.is_object()
            || busy(existing)
            || existing["Foreground"]
                .as_object()
                .is_some_and(|o| o.values().any(busy))
        {
            return Err(
                "Проверьте порт 8787 через tailscale serve status. Действующие настройки сохранены.",
            );
        }
        let scheme = if status["CertDomains"]
            .as_array()
            .is_some_and(|a| a.iter().any(|d| d == &name))
        {
            "https"
        } else {
            "http"
        };
        Ok(Self {
            scheme,
            login: login.into(),
            host: format!("{name}:8787"),
            pairing: Pairing::new().map_err(|_| "Не удалось создать код.")?,
        })
    }
    pub fn origin(&self) -> String {
        format!("{}://{}", self.scheme, self.host)
    }
    pub fn accepts(&self, headers: &HeaderMap, listener: &str) -> bool {
        let h = |key: &str| unique(headers, key);
        let host = h("host");
        (host == Some(&self.host) || host == Some(listener))
            && !headers.contains_key("tailscale-funnel-request")
            && h("tailscale-user-login") == Some(&self.login)
            && h("x-forwarded-host") == Some(&self.host)
            && (h("x-forwarded-proto") == Some(self.scheme)
                || (self.scheme == "http"
                    && !headers.contains_key("x-forwarded-proto")
                    && host == Some(&self.host)))
    }
}

pub(super) async fn launch(listener: &str) -> Result<(Access, Child)> {
    let program = binary();
    let access = Access::config(
        &read(program, &["status"]).await?,
        &read(program, &["serve", "status"]).await?,
    )?;
    let child = Command::new(program)
        .arg("serve")
        .arg(format!("--{}=8787", access.scheme))
        .arg(format!("http://{listener}"))
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "Не удалось запустить Tailscale Serve.")?;
    println!(
        "Дождитесь подтверждения Tailscale Serve и откройте ссылку под своей учётной записью."
    );
    access.pairing.show(&access.origin());
    Ok((access, child))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn status() -> Value {
        json!({"BackendState":"Running","Self":{"UserID":42,"Online":true,"DNSName":"home.a.ts.net."},
            "User":{"42":{"LoginName":"me"}},"CurrentTailnet":{"MagicDNSEnabled":true},"CertDomains":["home.a.ts.net"]})
    }
    #[test]
    fn refuses_tagged_or_busy() {
        let mut s = status();
        for existing in [
            json!({"TCP":{"8787":{}}}),
            json!({"Foreground":{"a":{"TCP":{"8787":{}}}}}),
            json!({"AllowFunnel":{"home.a.ts.net:8787":true}}),
        ] {
            assert!(Access::config(&s, &existing).is_err());
        }
        s["Self"]["Tags"] = json!(["tag:x"]);
        assert!(Access::config(&s, &json!({})).is_err());
    }
    #[test]
    fn serve_owner_and_single_authority() {
        let a = Access::config(&status(), &json!({})).unwrap();
        let listener = "127.0.0.1:1234";
        let mut h = HeaderMap::new();
        for (k, v) in [
            ("host", "home.a.ts.net:8787"),
            ("tailscale-user-login", "me"),
            ("x-forwarded-host", "home.a.ts.net:8787"),
            ("x-forwarded-proto", "https"),
        ] {
            h.insert(k, v.parse().unwrap());
        }
        assert!(a.accepts(&h, listener));
        for key in [
            "host",
            "tailscale-user-login",
            "x-forwarded-host",
            "x-forwarded-proto",
            "tailscale-funnel-request",
        ] {
            let mut more = h.clone();
            more.append(key, "wrong".parse().unwrap());
            assert!(!a.accepts(&more, listener));
            more.insert(key, "wrong".parse().unwrap());
            assert!(!a.accepts(&more, listener));
        }
        h.remove("x-forwarded-proto");
        assert!(!a.accepts(&h, listener));
        let mut s = status();
        s["CertDomains"] = json!([]);
        let plain = Access::config(&s, &json!({})).unwrap();
        assert!(plain.accepts(&h, listener));
        h.insert("host", listener.parse().unwrap());
        assert!(!plain.accepts(&h, listener));
    }
}
