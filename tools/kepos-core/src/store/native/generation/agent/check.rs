//! Run a private copy only through the supported OS sandbox. A deadline,
//! resource stop or missing interpreter cannot authorize conditional editing.
use crate::workflow::CheckResult;
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

pub(super) const BASE: &str = include_str!("../../../../../sandbox/base.sb");
const TTY: &str = include_str!("../../../../../sandbox/tty.sb");
const PTY: &str = include_str!("../../../../../sandbox/pty.py");
const PYTHON: &str = include_str!("../../../../../sandbox/runner.py");
const LIMIT: usize = 128 * 1024;

pub(super) struct Report {
    pub result: CheckResult,
    pub detail: Option<String>,
    pub stdout: Option<String>,
}
impl Default for Report {
    fn default() -> Self {
        Self {
            result: CheckResult::Unavailable,
            detail: None,
            stdout: None,
        }
    }
}
pub(super) fn failure(reason: &str) -> Report {
    Report {
        result: CheckResult::Failed,
        detail: Some(reason.into()),
        stdout: None,
    }
}
fn inconclusive(reason: &str) -> Report {
    Report {
        result: CheckResult::Inconclusive,
        ..failure(reason)
    }
}

pub(super) fn node() -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("node"))
        .find(|p| p.is_file())?
        .canonicalize()
        .ok()
}
pub(super) fn ext(name: &str) -> String {
    name.rsplit('.').next().unwrap_or("").to_ascii_lowercase()
}

pub(super) fn validate(name: &str, source: Option<&str>) -> Report {
    let Some(source) =
        source.filter(|s| !s.trim().is_empty() && crate::edit::checked_units(s).is_ok())
    else {
        return failure("Не удалось собрать полный файл.");
    };
    let cmd = match ext(name).as_str() {
        "py" => Some((
            PathBuf::from("/usr/bin/python3"),
            vec![
                "-ISB",
                "-c",
                "import sys;compile(sys.stdin.buffer.read().decode('utf-8'), 'main.py', 'exec')",
            ],
        )),
        "js" | "mjs" => node().map(|bin| (bin, vec!["--check", "--input-type=module"])),
        "json" if serde_json::from_str::<serde_json::Value>(source).is_err() => {
            return failure("Некорректный JSON.");
        }
        _ => return Report::default(),
    };
    let Some((bin, args)) = cmd else {
        return failure("Интерпретатор для проверки синтаксиса недоступен.");
    };
    let mut command = Command::new(bin);
    command
        .args(args)
        .current_dir("/")
        .env_clear()
        .env("LANG", "en_US.UTF-8")
        .stdin(Stdio::piped());
    let Ok(result) = monitor(command, 5, Some(source)) else {
        return failure("Не удалось проверить синтаксис.");
    };
    if !result.ok {
        return failure(&diagnostic(&result.error, "Ошибка синтаксиса."));
    }
    Report::default()
}

fn diagnostic(bytes: &[u8], fallback: &str) -> String {
    let errors = String::from_utf8_lossy(bytes);
    let kind = errors
        .lines()
        .rev()
        .filter_map(|line| line.split(':').next())
        .find(|s| {
            s.ends_with("Error") && s.len() < 64 && s.bytes().all(|b| b.is_ascii_alphabetic())
        });
    let line = errors.lines().rev().find_map(|l| {
        l.split_once("main.py\", line ")
            .and_then(|(_, n)| n.split(',').next()?.parse::<u32>().ok())
    });
    let mut msg = kind.unwrap_or(fallback).to_owned();
    if let Some(line) = line {
        msg.push_str(&format!(" Строка {line}."))
    }
    msg
}

struct Copy(PathBuf);
impl Drop for Copy {
    fn drop(&mut self) {
        if let Some(dir) = self.0.parent() {
            let _ = fs::remove_file(&self.0);
            let _ = fs::remove_dir(dir);
        }
    }
}

pub(super) fn python_runtime() -> Option<(PathBuf, PathBuf)> {
    [
        "/Library/Developer/CommandLineTools",
        "/Applications/Xcode.app/Contents/Developer",
    ]
    .into_iter()
    .find_map(|root| {
        let lib = Path::new(root)
            .join("Library/Frameworks/Python3.framework/Versions/Current")
            .canonicalize()
            .ok()?;
        Some((
            lib.join("Resources/Python.app/Contents/MacOS/Python")
                .canonicalize()
                .ok()?,
            lib,
        ))
    })
}

pub(super) fn run(
    name: &str,
    source: &str,
    seconds: u8,
    capture: bool,
    probe: bool,
    method: Option<&str>,
) -> Report {
    if !cfg!(target_os = "macos")
        || !matches!(seconds, 1 | 2 | 3 | 5)
        || (probe && (capture || ext(name) != "py"))
    {
        return Report::default();
    }
    sandbox(&ext(name), source, seconds, capture, probe, method).unwrap_or_default()
}

fn sandbox(
    ext: &str,
    source: &str,
    seconds: u8,
    capture: bool,
    probe: bool,
    method: Option<&str>,
) -> Option<Report> {
    if !matches!(ext, "py" | "js" | "mjs") {
        return None;
    }
    let dir = Path::new("/private/tmp").join(format!("kepos-check-{}", super::super::uuid().ok()?));
    fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    let file = Copy(dir.join(format!("main.{ext}")));
    fs::OpenOptions::new()
        .create_new(true)
        .mode(0o400)
        .write(true)
        .open(&file.0)
        .ok()?
        .write_all(source.as_bytes())
        .ok()?;
    let (bin, lib) = if ext == "py" {
        python_runtime()?
    } else {
        (node()?, dir.clone())
    };
    let tty = ext == "py" && !capture;
    let mut relay = None;
    let mut command = if tty {
        let mut c = Command::new(&bin);
        c.args(["-ISB", "-c", PTY]);
        if probe {
            let (reader, writer) = std::io::pipe().ok()?;
            c.arg("--probe-stdin").stdin(writer);
            relay = Some(reader);
        }
        c
    } else {
        Command::new("/usr/bin/sandbox-exec")
    };
    command
        .current_dir(&dir)
        .env_clear()
        .env("HOME", &dir)
        .env("TMPDIR", &dir)
        .env("LANG", "en_US.UTF-8")
        .env("TERM", "xterm")
        .args([
            "-D",
            &format!("BIN={}", bin.display()),
            "-D",
            &format!("RT={}", lib.display()),
            "-D",
            &format!("TMP={}", dir.display()),
            "-p",
            &format!("{BASE}{}", if tty { TTY } else { "" }),
        ])
        .arg(&bin);
    if !probe {
        command.stdin(Stdio::null());
    }
    if ext == "py" {
        command.args([
            "-ISBu",
            "-c",
            PYTHON,
            method.unwrap_or(""),
            &seconds.to_string(),
        ]);
    } else {
        command.args([
            "--permission",
            &format!("--allow-fs-read={}", dir.display()),
            "--no-addons",
            "--max-old-space-size=96",
            "-e",
            &format!(r#"require("node:fs").writeSync(2,"KEPOS_READY\n");import("./main.{ext}")"#),
        ]);
    }
    let evidence = monitor(command, seconds, None).ok()?;
    if !evidence.error.starts_with(b"KEPOS_READY\n") {
        return None;
    }
    if evidence.exceeded {
        return Some(inconclusive("Проверка остановлена по лимиту ресурсов."));
    }
    if evidence.exit_error {
        return Some(failure(&diagnostic(
            &evidence.error,
            "Программа завершилась с ошибкой.",
        )));
    }
    if let Some(reader) = relay {
        if evidence.timeout {
            return Some(failure(
                "Игра не завершилась по Q. Ожидайте D и завершайте игровой цикл по Q.",
            ));
        }
        if !evidence.ok {
            return Some(inconclusive("Не удалось проверить управление."));
        }
        let offsets = drain(reader);
        if let Err(detail) = super::game::compare(&evidence.out, &offsets) {
            return Some(failure(detail));
        }
    }
    let frame = evidence.timeout && !capture && visible(&evidence.out);
    if !evidence.ok && !frame {
        return Some(inconclusive(
            "Не удалось подтвердить запуск за отведённое время.",
        ));
    }
    Some(Report {
        result: CheckResult::Passed,
        detail: None,
        stdout: if capture {
            String::from_utf8(evidence.out).ok()
        } else {
            None
        },
    })
}

fn visible(bytes: &[u8]) -> bool {
    let raw = String::from_utf8_lossy(bytes);
    regex::Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]")
        .unwrap()
        .replace_all(&raw, "")
        .chars()
        .any(|c| !c.is_whitespace() && !c.is_control())
}

pub(super) struct Evidence {
    pub(super) ok: bool,
    pub(super) timeout: bool,
    exit_error: bool,
    pub(super) exceeded: bool,
    pub(super) out: Vec<u8>,
    error: Vec<u8>,
}
fn drain(pipe: impl Read) -> Vec<u8> {
    let mut buf = vec![];
    let _ = pipe.take((LIMIT + 1) as u64).read_to_end(&mut buf);
    buf
}
pub(super) fn monitor(
    command: Command,
    seconds: u8,
    source: Option<&str>,
) -> std::io::Result<Evidence> {
    monitor_with_limit(command, seconds, source, 256)
}

pub(super) fn monitor_with_limit(
    mut command: Command,
    seconds: u8,
    source: Option<&str>,
    rss_mib: usize,
) -> std::io::Result<Evidence> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let stdout = std::thread::spawn(move || drain(out));
    let stderr = std::thread::spawn(move || drain(err));
    let input = source.map(|s| {
        let mut pipe = child.stdin.take().unwrap();
        let data = s.to_owned();
        std::thread::spawn(move || pipe.write_all(data.as_bytes()))
    });
    let started = Instant::now();
    let mut sample = Duration::from_millis(100);
    let mut timeout = false;
    let mut exceeded = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => (),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
        }
        let elapsed = started.elapsed();
        if elapsed >= sample {
            sample = elapsed + Duration::from_millis(100);
            let rss = Command::new("/bin/ps")
                .env_clear()
                .args(["-o", "rss=", "-p", &child.id().to_string()])
                .output()
                .ok()
                .and_then(|result| {
                    String::from_utf8(result.stdout)
                        .ok()?
                        .trim()
                        .parse::<usize>()
                        .ok()
                });
            if rss.is_none_or(|k| k > rss_mib * 1024) {
                if let Some(status) = child.try_wait()? {
                    break status;
                }
                exceeded = true;
            }
        }
        timeout = elapsed >= Duration::from_secs(seconds.into());
        if timeout || exceeded {
            let _ = child.kill();
            break child.wait()?;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let out = stdout.join().unwrap_or_default();
    let error = stderr.join().unwrap_or_default();
    if let Some(writer) = input
        && status.success()
    {
        writer
            .join()
            .map_err(|_| std::io::Error::other("stdin"))??;
    }
    exceeded |= out.len() + error.len() > LIMIT;
    Ok(Evidence {
        ok: status.success() && !exceeded,
        timeout,
        exit_error: !timeout && status.code().is_some_and(|c| c > 0),
        exceeded,
        out,
        error,
    })
}
