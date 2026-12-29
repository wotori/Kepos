//! Fixed configuration under the current user's home. Never accept a path
//! from a browser or put a tunnel secret in an argument or generated config.
use super::{Result, command, prepare, program};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, IsTerminal, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const BAD: &str =
    "Проверьте host, team, email владельца, AUD и UUID туннеля в ~/.cloudflared/kepos.json.";
const PRIVATE: &str = "Проверьте UUID, владельца и права 600 у ~/.cloudflared/<UUID>.json.";
const CANCEL: &str = "Настройка отменена.";

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_config_before_running_connector() {
        let valid = json!({"host":"HOME.Example.org","team":"demo","email":"a+b@example.org","aud":"a".repeat(64),"tunnel":"12345678-1234-1234-1234-1234567890ab"});
        let parse = |v: Value| serde_json::from_value::<Config>(v).unwrap().validate();
        assert_eq!(parse(valid.clone()).unwrap().host, "home.example.org");
        for (k, v) in [
            ("host", "test.trycloudflare.com"),
            ("host", "example.org"),
            ("host", "home.example.org:9"),
            ("team", "team.org/path"),
            ("aud", "a"),
            ("tunnel", "../name"),
            ("email", "*@example.org"),
            ("email", "me@host.com,other@host.com"),
        ] {
            let mut item = valid.clone();
            item[k] = json!(v);
            assert!(parse(item).is_err());
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Config {
    pub host: String,
    pub team: String,
    pub email: String,
    pub aud: String,
    pub tunnel: String,
}

pub(super) fn email(s: &str) -> bool {
    s.len() <= 254
        && regex::Regex::new(r"(?i-u)^[a-z0-9][a-z0-9._+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$")
            .unwrap()
            .is_match(s)
}

fn read(path: &Path, private: bool) -> Option<Value> {
    use rustix::fs::OFlags;
    let file = File::options()
        .read(true)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .ok()?;
    let st = file.metadata().ok()?;
    if !st.is_file()
        || st.uid() != rustix::process::getuid().as_raw()
        || st.mode() & (if private { 0o077 } else { 0o022 }) != 0
        || st.len() > 65536
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

impl Config {
    pub fn issuer(&self) -> String {
        format!("https://{}.cloudflareaccess.com", self.team)
    }
    pub fn path(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.json", self.tunnel))
    }

    fn validate(mut self) -> Result<Self> {
        self.host = self.host.trim().to_ascii_lowercase();
        self.team = self.team.trim().to_ascii_lowercase();
        self.email = self.email.trim().to_ascii_lowercase();
        self.aud = self.aud.trim().into();
        self.tunnel = self.tunnel.trim().into();
        let label = regex::Regex::new("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$").unwrap();
        let uuid = regex::Regex::new("^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$").unwrap();
        if self.host.len() > 253
            || self.host.split('.').count() < 3
            || !self.host.split('.').all(|s| label.is_match(s))
            || !self
                .host
                .rsplit('.')
                .next()
                .is_some_and(|s| s.len() >= 2 && s.bytes().all(|c| c.is_ascii_alphabetic()))
            || self.host.ends_with(".trycloudflare.com")
            || !label.is_match(&self.team)
            || !email(&self.email)
            || self.aud.len() != 64
            || !self
                .aud
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            || !uuid.is_match(&self.tunnel)
        {
            return Err(BAD);
        }
        Ok(self)
    }
    fn credentials(&self, dir: &Path) -> Result<()> {
        let c = read(&self.path(dir), true).ok_or(PRIVATE)?;
        if c["TunnelID"] != self.tunnel
            || ["TunnelSecret", "AccountTag"]
                .iter()
                .any(|k| c[*k].as_str().is_none_or(str::is_empty))
        {
            return Err(PRIVATE);
        }
        Ok(())
    }
    pub fn load(dir: &Path) -> Result<Self> {
        let raw = read(&dir.join("kepos.json"), false)
            .ok_or("Запустите make kepos-public-setup или проверьте ~/.cloudflared/kepos.json.")?;
        let config = serde_json::from_value::<Self>(raw)
            .map_err(|_| BAD)?
            .validate()?;
        config.credentials(dir)?;
        Ok(config)
    }
    pub fn ingress(&self, dir: &Path, listener: &str) -> Value {
        json!({"tunnel":self.tunnel,"credentials-file":self.path(dir),"ingress":[
            {"hostname":self.host,"service":format!("http://{listener}"),
             "originRequest":{"access":{"required":true,"teamName":self.team,"audTag":[self.aud]}}},
            {"service":"http_status:404"}]})
    }
}

fn ask(text: &str) -> Result<String> {
    print!("{text} > ");
    io::stdout().flush().map_err(|_| CANCEL)?;
    let mut input = String::new();
    if io::stdin().read_line(&mut input).map_err(|_| CANCEL)? == 0 {
        return Err(CANCEL);
    }
    Ok(input.trim().into())
}

pub(super) async fn check(setup: bool) -> Result<()> {
    let home = super::home()?;
    let dir = home.join(".cloudflared");
    let file = dir.join("kepos.json");
    let binary = program()?;
    if setup {
        if !io::stdin().is_terminal() || file.symlink_metadata().is_ok() {
            return Err(
                "Нужен интерактивный терминал и новый профиль Cloudflare без kepos.json. Для проверки запустите make kepos-public-check.",
            );
        }
        println!(
            "В Cloudflare Zero Trust → Access защитите весь поддомен. Разрешите вход только своему email, включите MFA. Пароли и токены не вводите."
        );
        let host = ask("Поддомен без https://")?;
        let team = ask("Имя команды перед .cloudflareaccess.com")?;
        let email = ask("Email владельца")?;
        let aud = ask("Application Audience (AUD)")?;
        let mut tunnel = ask("UUID отдельного локального туннеля или Enter для создания")?;
        let create = tunnel.is_empty();
        if create {
            tunnel = "00000000-0000-0000-0000-000000000000".into()
        }
        let mut config = Config {
            host,
            team,
            email,
            aud,
            tunnel,
        }
        .validate()?;
        let route = create || ask("DNS уже указывает на этот туннель? (y/N)")? != "y";
        async fn run(program: &Path, home: &Path, args: &[&str]) -> Result<()> {
            if command(program, home)
                .stdin(std::process::Stdio::inherit())
                .arg("tunnel")
                .args(args)
                .status()
                .await
                .is_ok_and(|s| s.success())
            {
                Ok(())
            } else {
                Err("Ошибка cloudflared. Проверьте вывод клиента и настройки DNS.")
            }
        }
        if route {
            println!(
                "При необходимости cloudflared сохранит сертификат управления. Будет добавлена DNS-запись для {} без перезаписи. Создать новый туннель kepos — {}.",
                config.host,
                if create { "да" } else { "нет" }
            );
            if ask("Подтвердите настройку Access и разрешение изменений словом yes")? != "yes"
            {
                return Err(CANCEL);
            }
            if !dir.join("cert.pem").is_file() {
                run(binary, &home, &["login"]).await?
            }
            if create {
                run(binary, &home, &["create", "kepos"]).await?;
                config.tunnel = ask("UUID из строки Created tunnel")?;
                config = config.validate()?;
            }
        }
        config.credentials(&dir)?;
        let bytes = serde_json::to_vec_pretty(&config).map_err(|_| BAD)?;
        let mut out = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(file)
            .map_err(|_| BAD)?;
        out.write_all(&bytes)
            .and_then(|_| out.sync_all())
            .map_err(|_| BAD)?;
        if route {
            run(
                binary,
                &home,
                &["route", "dns", &config.tunnel, &config.host],
            )
            .await?
        }
    }
    prepare(&dir).await?;
    println!("Проверены файлы, перенаправление Access и ключи команды. Туннель не запускался.");
    Ok(())
}
