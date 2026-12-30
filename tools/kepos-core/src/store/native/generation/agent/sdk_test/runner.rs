//! Fixed commands only. Neither compiler settings nor shell commands nor
//! npm lifecycle scripts are supplied by the model or the project.
use super::{Failure, Stream, check, sdk, send};
use crate::store::native::uuid;
use serde_json::{Value, json};
use std::{
    fs, io,
    os::unix::fs::{DirBuilderExt, symlink},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const FILE: &str = "tests/kepos-sdk.test.ts";
const COMPILE: &[&str] = &[
    "node_modules/typescript/bin/tsc",
    "--noEmit",
    "--skipLibCheck",
    "--esModuleInterop",
    "--allowImportingTsExtensions",
    "--module",
    "esnext",
    "--moduleResolution",
    "bundler",
    "--resolveJsonModule",
    "--target",
    "es2022",
    "--types",
    "mocha,node",
    FILE,
];
const RUN: &[&str] = &[
    "node_modules/mocha/bin/_mocha",
    "--no-config",
    "--no-package",
    "--reporter",
    "json",
    FILE,
];

struct Case(PathBuf);
impl Drop for Case {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Case {
    fn new(snapshot: &sdk::Snapshot, source: &str) -> io::Result<Self> {
        let dir = Path::new("/private/tmp").join(format!(
            "kepos-sdk-{}",
            uuid().map_err(|_| io::ErrorKind::Other)?
        ));
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let case = Case(dir);
        for (path, bytes) in &snapshot.files {
            let target = case.0.join(path);
            fs::create_dir_all(target.parent().unwrap())?;
            fs::write(target, bytes)?;
        }
        fs::create_dir(case.0.join("tests"))?;
        fs::write(case.0.join(FILE), source)?;
        symlink(&snapshot.deps, case.0.join("node_modules"))?;
        Ok(case)
    }

    fn invoke(&self, deps: &Path, argv: &[&str]) -> io::Result<check::Evidence> {
        let bin = check::node().ok_or(io::ErrorKind::NotFound)?;
        let mut command = Command::new("/usr/bin/sandbox-exec");
        command
            .current_dir(&self.0)
            .env_clear()
            .env("HOME", &self.0)
            .env("TMPDIR", &self.0)
            .env("LANG", "en_US.UTF-8")
            .stdin(Stdio::null());
        let mut policy = String::from(check::BASE);
        // Node resolves each path component before loading a dependency.
        // Parameterize names, allowing only stat on exact ancestors.
        for (i, p) in deps.ancestors().skip(1).enumerate() {
            command.arg("-D").arg(format!("P{i}={}", p.display()));
            policy.push_str(&format!(
                "\n(allow file-read-metadata (literal (param \"P{i}\")))"
            ));
        }
        for (key, value) in [
            ("BIN", bin.as_path()),
            ("RT", deps),
            ("TMP", self.0.as_path()),
        ] {
            command.arg("-D").arg(format!("{key}={}", value.display()));
        }
        command
            .arg("-p")
            .arg(policy)
            .arg(bin)
            .arg("--permission")
            .arg(format!("--allow-fs-read={}", self.0.display()))
            .arg(format!("--allow-fs-read={}", deps.display()))
            .args(["--no-addons", "--max-old-space-size=164"])
            .args(argv);
        // TypeScript also maps the SDK's declaration files outside the V8 heap.
        check::monitor_with_limit(command, 12, None, if argv == COMPILE { 384 } else { 256 })
    }
}

pub(super) enum ResultKind {
    Passed,
    Compile(String),
    Failed(&'static str),
}

fn passed(value: &Value, title: &str) -> bool {
    let stats = &value["stats"];
    stats["passes"] == 1
        && stats["tests"] == 1
        && stats["pending"] == 0
        && stats["failures"] == 0
        && value["passes"][0]["title"] == title
}

pub(super) fn verify(
    snapshot: &sdk::Snapshot,
    source: &str,
    title: &str,
    emit: &mut Stream<'_>,
) -> Result<ResultKind, Failure> {
    use ResultKind::*;
    let unavailable = || {
        Failed(
            "Не удалось запустить изолированную проверку. Нужны macOS, Node.js 24+ и зависимости проекта.",
        )
    };
    let Ok(case) = Case::new(snapshot, source) else {
        return Ok(unavailable());
    };
    for args in [COMPILE, RUN] {
        let compiling = args == COMPILE;
        send(
            emit,
            json!({"stage":if compiling {"Проверяю типы TypeScript…"}else{"Запускаю тест Mocha…"}}),
        )?;
        let Ok(result) = case.invoke(&snapshot.deps, args) else {
            return Ok(unavailable());
        };
        if result.timeout || result.exceeded {
            return Ok(Failed(
                "Проверка остановлена по лимиту времени, памяти или вывода.",
            ));
        }
        if compiling {
            if !result.ok {
                let stdout = String::from_utf8_lossy(&result.out);
                // Only a bounded diagnostic at the generated file can guide a repair.
                return Ok(
                    if let Some(line) = stdout
                        .lines()
                        .find(|line| line.starts_with(FILE) && line.contains("error TS"))
                    {
                        Compile(
                            line.chars()
                                .filter(|c| !c.is_control() && *c != '\u{60}')
                                .take(240)
                                .collect(),
                        )
                    } else if stdout.contains("error TS") {
                        Failed(
                            "TypeScript обнаружил ошибку в SDK или его зависимостях. Тест не запущен.",
                        )
                    } else {
                        unavailable()
                    },
                );
            }
        } else {
            let Ok(report) = serde_json::from_slice::<Value>(&result.out) else {
                return Ok(Failed(
                    "Проверка типов прошла. Mocha не вернула отчёт. Проверьте Node.js и импорты SDK.",
                ));
            };
            if !result.ok || !passed(&report, title) {
                return Ok(Failed(
                    "Проверка типов прошла, но тест не прошёл. Ожидаемый результат не подгонялся под фактический.",
                ));
            }
        }
    }
    Ok(Passed)
}

#[test]
fn no_empty_skipped_or_different_test_can_pass() {
    let mut report = json!({"stats":{"passes":1,"tests":1,"pending":0,"failures":0},"passes":[{"title":"boundary"}]});
    assert!(passed(&report, "boundary"));
    assert!(!passed(&report, "other"));
    report["stats"]["pending"] = json!(1);
    assert!(!passed(&report, "boundary"));
    assert!(!passed(&json!({}), "boundary"));
}
