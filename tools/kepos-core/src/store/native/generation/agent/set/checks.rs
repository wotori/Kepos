//! Only parse private copies. No user program or package is evaluated.
use super::super::check::{ext, monitor, node};
use super::{Error, Member, uuid};
use regex::Regex;
use serde_json::Value;
use std::{
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    process::{Command, Stdio},
    sync::LazyLock,
};

const PYTHON: &str = include_str!("../../../../../../sandbox/check-set.py");
const JS: &str = include_str!("../../../../../../sandbox/check-set.js");
static HTML: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)<(?:script|link)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']"#).unwrap()
});
static CSS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)@import\s+(?:url\(\s*)?["']([^"']+)["']"#).unwrap());

struct Copies(PathBuf, Vec<PathBuf>);
impl Drop for Copies {
    fn drop(&mut self) {
        for path in &self.1 {
            let _ = fs::remove_file(path);
        }
        let _ = fs::remove_dir(&self.0);
    }
}
type Problem = (u8, String);
impl Copies {
    fn parse(&self, rows: &[Member], python: bool) -> Result<Option<Problem>, Error> {
        let mut command = if python {
            let mut py = Command::new("/usr/bin/python3");
            py.args(["-ISB", "-X", "utf8", "-c", PYTHON]);
            py
        } else {
            let mut js = Command::new(node().ok_or(Error::Unavailable)?);
            js.args(["--no-warnings", "--experimental-vm-modules", "-e", JS]);
            js
        };
        command
            .args(
                rows.iter()
                    .map(|r| &r.prior.name)
                    .filter(|n| !python || ext(n) == "py"),
            )
            .stdin(Stdio::null())
            .current_dir(&self.0)
            .env_clear()
            .env("LANG", "en_US.UTF-8")
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &self.0)
            .env("TMPDIR", &self.0);
        let evidence = monitor(command, 3, None).map_err(|_| Error::Unavailable)?;
        if !evidence.ok {
            return Err(Error::Unavailable);
        }
        let result =
            serde_json::from_slice::<Vec<Value>>(&evidence.out).map_err(|_| Error::Unavailable)?;
        if result.is_empty() {
            return Ok(None);
        }
        let i = rows
            .iter()
            .position(|row| result[0] == row.prior.name)
            .ok_or(Error::Invalid)?;
        let mut detail = match result.get(1).and_then(|v| v.as_str()) {
            Some("dependency") => "Импорт требует отсутствующий файл или модуль.".to_owned(),
            Some("syntax") => "Ошибка синтаксиса.".to_owned(),
            _ => return Err(Error::Invalid),
        };
        if let Some(line) = result.get(2).and_then(|v| v.as_u64()) {
            detail.push_str(&format!(" Строка {line}."))
        }
        Ok(Some((i as u8, detail)))
    }
}
pub(super) fn inspect(rows: &[Member]) -> Result<Result<Vec<&'static str>, Problem>, Error> {
    let mut checks = vec![];
    let mut py = false;
    let mut js = false;
    let mut links = false;
    let mut json = false;
    for (i, row) in rows.iter().enumerate() {
        let text = &row.after;
        if text.trim().is_empty() || crate::edit::checked_units(text).is_err() {
            return Ok(Err((
                i as u8,
                "Нужен непустой текстовый файл до 16 384 символов.".into(),
            )));
        }
        let suffix = ext(&row.prior.name);
        match suffix.as_str() {
            "py" => py = true,
            "js" | "mjs" => js = true,
            "json" => {
                json = true;
                if serde_json::from_str::<Value>(text).is_err() {
                    return Ok(Err((i as u8, "Ошибка синтаксиса JSON.".into())));
                }
            }
            "css" | "html" | "htm" => {
                links = true;
                let re = if suffix == "css" { &CSS } else { &HTML };
                for hit in re.captures_iter(text) {
                    let url = &hit[1];
                    if url.starts_with("//") || url.starts_with('#') || url.contains(':') {
                        continue;
                    }
                    let name = url.split(['?', '#']).next().unwrap_or("");
                    let name = name.strip_prefix("./").unwrap_or(name);
                    if !rows.iter().any(|r| r.prior.name == name) {
                        return Ok(Err((
                            i as u8,
                            "Локальная ссылка ведёт за пределы набора.".into(),
                        )));
                    }
                }
            }
            _ => {}
        }
    }
    if py || js {
        let dir = std::env::temp_dir().join(format!("kepos-set-{}", uuid()?));
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&dir)
            .map_err(|_| Error::Unavailable)?;
        let mut copies = Copies(dir, vec![]);
        for row in rows {
            let path = copies.0.join(&row.prior.name);
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o400)
                .open(&path)
                .map_err(|_| Error::Unavailable)?;
            copies.1.push(path);
            file.write_all(row.after.as_bytes())
                .map_err(|_| Error::Unavailable)?;
        }
        for (enabled, python, label) in [
            (py, true, "Python · синтаксис и имена модулей"),
            (
                js,
                false,
                "JavaScript · синтаксис и статические локальные импорты",
            ),
        ] {
            if enabled {
                if let Some(problem) = copies.parse(rows, python)? {
                    return Ok(Err(problem));
                }
                checks.push(label);
            }
        }
    }
    if json {
        checks.push("JSON · синтаксис")
    }
    if links {
        checks.push("HTML и CSS · локальные ссылки скриптов и стилей")
    }
    checks.push("Все файлы · имена, формат текста и размер. Код не запускался.");
    Ok(Ok(checks))
}
