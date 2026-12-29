//! Only explicit --quick / --public commands may launch cloudflared.
//! No tunnel settings, credentials or identity are ever served to the UI.
mod access;
mod config;
mod quick;
use super::personal::{Pairing, unique};
use access::Identity;
use config::Config;
use hyper::HeaderMap;
use reqwest::{Client, Url};
use std::{
    fs::File,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    process::{Child, Command},
    time::{Instant, timeout},
};

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "Не удалось запустить Cloudflare. Проверьте cloudflared и UUID туннеля.";
const DENIED: &str =
    "Вход Cloudflare Access не подтверждён. Проверьте DNS, team и защиту всего поддомена.";

pub(super) struct Access {
    pub gate: Gate,
    pub child: Child,
    pub expires: Option<Instant>,
    pub dir: TempDir,
}
pub(super) struct Gate {
    host: String,
    pub pairing: Pairing,
    identity: Option<Identity>,
}
impl Gate {
    pub fn origin(&self) -> String {
        format!("https://{}", self.host)
    }
    pub async fn accepts(&self, h: &HeaderMap) -> bool {
        if unique(h, "host") != Some(&self.host) || unique(h, "x-forwarded-proto") != Some("https")
        {
            return false;
        }
        match &self.identity {
            None => true, // Only for the verified protected Quick connector.
            Some(identity) => match unique(h, "cf-access-jwt-assertion") {
                Some(token) => identity.accepts(token).await,
                None => false,
            },
        }
    }
}
impl Access {
    fn new(
        host: String,
        identity: Option<Identity>,
        dir: TempDir,
        child: Child,
        expires: Option<Instant>,
    ) -> Result<Self> {
        let pairing = Pairing::new().map_err(|_| FAILED)?;
        let gate = Gate {
            host,
            pairing,
            identity,
        };
        gate.pairing.show(&gate.origin());
        Ok(Self {
            gate,
            child,
            expires,
            dir,
        })
    }
}

fn temp() -> Result<TempDir> {
    tempfile::Builder::new()
        .prefix("kepos-cloud-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .map_err(|_| FAILED)
}
fn home() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or(FAILED)
}
fn program() -> Result<&'static Path> {
    [
        "/opt/homebrew/bin/cloudflared",
        "/usr/local/bin/cloudflared",
        "/usr/bin/cloudflared",
    ]
    .into_iter()
    .map(Path::new)
    .find(|p| p.is_file())
    .ok_or("Не найден cloudflared. Установите cloudflared и повторите запуск.")
}
fn command(program: &Path, home: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    cmd
}
fn client() -> Result<Client> {
    Client::builder()
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| DENIED)
}

fn login(code: u16, to: &str, issuer: Option<&str>) -> bool {
    let Ok(url) = Url::parse(to) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let origin = url.origin().ascii_serialization();
    if let Some(team) = issuer {
        matches!(code, 302 | 303 | 307)
            && origin == team
            && url.path().starts_with("/cdn-cgi/access/login/")
    } else {
        code == 302 && origin == "https://login.trycloudflare.com" && url.path() == "/authorize"
    }
}

async fn redirected(client: &Client, host: &str, issuer: Option<&str>) -> bool {
    let Ok(res) = client.get(format!("https://{host}/")).send().await else {
        return false;
    };
    unique(res.headers(), "location").is_some_and(|s| login(res.status().as_u16(), s, issuer))
}

async fn prepare(dir: &Path) -> Result<Identity> {
    let config = Config::load(dir)?;
    let client = client()?;
    if !redirected(&client, &config.host, Some(&config.issuer())).await {
        return Err(DENIED);
    }
    Identity::prepare(client, config).await
}

pub(super) async fn check(setup: bool) -> Result<()> {
    config::check(setup).await
}
pub(super) async fn launch(listener: &str, quick: bool) -> Result<Access> {
    if quick {
        return quick::launch(listener).await;
    }
    let binary = program()?;
    let home = home()?;
    let root = home.join(".cloudflared");
    let id = prepare(&root).await?;
    let dir = temp()?;
    let path = dir.path().join("config.yml");
    let data = serde_json::to_vec(&id.config.ingress(&root, listener)).map_err(|_| FAILED)?;
    File::options()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut file| file.write_all(&data))
        .map_err(|_| FAILED)?;
    let tunnel = || {
        let mut cmd = command(binary, &home);
        cmd.args(["tunnel", "--config"]).arg(&path);
        cmd
    };
    if !timeout(
        Duration::from_secs(8),
        tunnel()
            .args(["ingress", "validate"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await
    .is_ok_and(|r| r.is_ok_and(|s| s.success()))
    {
        return Err(FAILED);
    }
    let child = tunnel()
        .args(["--no-autoupdate", "run", &id.config.tunnel])
        .spawn()
        .map_err(|_| FAILED)?;
    println!("Дождитесь Registered tunnel connection и войдите в Cloudflare Access.");
    Access::new(id.config.host.clone(), Some(id), dir, child, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_login_only() {
        let login_url = "https://login.trycloudflare.com/authorize?state=abc";
        assert!(login(302, login_url, None));
        for url in [
            "https://login.trycloudflare.com.example.org/authorize",
            "https://login.trycloudflare.com:8443/authorize",
            "http://login.trycloudflare.com/authorize",
            "/authorize",
            "https://login.trycloudflare.com/other",
        ] {
            assert!(!login(302, url, None))
        }
        assert!(!login(200, login_url, None));
        let issuer = Some("https://team.cloudflareaccess.com");
        assert!(!login(302, login_url, issuer));
        assert!(login(
            303,
            "https://team.cloudflareaccess.com/cdn-cgi/access/login/home.example.org",
            issuer
        ));
        assert!(!login(
            303,
            "https://wrong.cloudflareaccess.com/cdn-cgi/access/login/home.example.org",
            issuer
        ));
    }
}
