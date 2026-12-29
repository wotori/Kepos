//! Only the local native dialog can grant access. Re-derive the exact
//! script from the last turn, and recheck the file before reading any bytes.
use super::{Error, Failure, Grant, Host, Scope, browse, home_location};
use crate::instruction::{self, Clause};
use serde_json::{Value, json};
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const MESSAGE: &str = "Kepos · Выбор файла разрешает агенту этой ветки читать, изменять и проверять программу в изоляции до перезапуска сервера.";
const SCRIPT: &str = r#"on run arguments
  activate
  try
    set selectedFile to choose file with prompt (item 1 of arguments) default location (path to home folder)
    return POSIX path of selectedFile
  on error number -128
    return ""
  end try
end run"#;
fn tool() -> &'static str {
    if cfg!(target_os = "macos") {
        "/usr/bin/osascript"
    } else {
        "/usr/bin/zenity"
    }
}
pub(in crate::store::native) fn available() -> bool {
    Path::new(tool()).is_file()
}
pub(super) fn select(expected: &Path, connected: &impl Fn() -> bool) -> Result<PathBuf, Failure> {
    let mut command = Command::new(tool());
    if cfg!(target_os = "macos") {
        command.args(["-e", SCRIPT, &format!("{MESSAGE}\n{}", expected.display())]);
    } else {
        command.args([
            "--file-selection",
            &format!("--title={MESSAGE}"),
            &format!("--filename={}", expected.display()),
            "--file-filter=*.py",
        ]);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| Error::Unavailable)?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err(Error::Invalid.into()),
            Ok(None) if connected() && start.elapsed() < Duration::from_secs(120) => {
                std::thread::sleep(Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Failure::Disconnected);
            }
        }
    }
    let mut name = String::new();
    child
        .stdout
        .take()
        .ok_or(Error::Unavailable)?
        .take(8193)
        .read_to_string(&mut name)
        .map_err(|_| Error::Invalid)?;
    if name.len() > 8192 {
        return Err(Error::Invalid.into());
    }
    Ok(PathBuf::from(name.strip_suffix('\n').unwrap_or(&name)))
}

impl Host {
    fn candidate(&self, scope: &Scope, turn: &str) -> Result<(String, String, Vec<String>), Error> {
        let chat = self.reader.browse(browse::Request::Read {
            id: scope.id.clone(),
            branch: scope.branch.clone(),
        })?;
        let turns = chat["turns"].as_array().ok_or(Error::Invalid)?;
        let last = turns.last().ok_or(Error::Stale)?;
        if last["id"] != turn
            || last["branch"] != scope.branch
            || last["execution"]["mode"] != "agent"
            || last["execution"]["outcome"] != "needs_input"
        {
            return Err(Error::Stale);
        }
        let question = last["question"].as_str().ok_or(Error::Invalid)?;
        let Some(Clause::Edit(file)) = instruction::parse(question) else {
            return Err(Error::Invalid);
        };
        if file.traceback.is_none() || !file.name.ends_with(".py") {
            return Err(Error::Invalid);
        }
        let path = turns
            .iter()
            .map(|t| t["id"].as_str().map(String::from).ok_or(Error::Invalid))
            .collect::<Result<Vec<_>, _>>()?;
        Ok((file.name, question.into(), path))
    }

    pub(in crate::store::native) fn choose_program(
        &self,
        scope: Scope,
        turn: &str,
        home: &Path,
        connected: &impl Fn() -> bool,
        pick: impl FnOnce(&Path) -> Result<PathBuf, Failure>,
    ) -> Result<Value, Failure> {
        let before = self.candidate(&scope, turn)?;
        let name = &before.0;
        let location = home_location(home, name)?;
        let expected = location.path.join(&location.leaf);
        let stamp = location.folder.ok_or(Error::Stale)?.stamp(&location.leaf)?;
        if !connected() {
            return Err(Failure::Disconnected);
        }
        if pick(&expected)?.as_os_str() != expected.as_os_str() {
            return Err(Error::Invalid.into());
        }
        if self.candidate(&scope, turn)? != before {
            return Err(Error::Stale.into());
        }
        let current = home_location(home, name)?;
        let folder = current.folder.ok_or(Error::Stale)?;
        if folder.stamp(&current.leaf)? != stamp {
            return Err(Error::Stale.into());
        }
        let snapshot = folder.read(name, &current.leaf)?;
        if !connected() {
            return Err(Failure::Disconnected);
        }
        if snapshot
            .source
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
            || snapshot.identity != Some((stamp.0, stamp.1))
            || folder.stamp(&current.leaf)? != stamp
        {
            return Err(Error::Stale.into());
        }
        let version = snapshot.version.ok_or(Error::Invalid)?;
        let grant = Grant {
            identity: (stamp.0, stamp.1),
            version: version.clone(),
            turn: None,
        };
        self.files
            .0
            .lock()
            .map_err(|_| Error::Unavailable)?
            .insert((scope, name.clone()), grant);
        Ok(json!({"file":{"name":name,"managed":true,"source":null,"version":version}}))
    }
}
