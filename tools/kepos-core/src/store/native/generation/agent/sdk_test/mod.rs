//! Foreground SDK check strategy. The model describes a concrete unit test.
//! Rust renders only literal inputs and an independent expected value. Tests
//! stay private until a separate, adjacent /save-test authorizes one new file.
mod runner;
use super::{
    Artifact, Error, Failure, Input, Output, Scope, Stream, Task, check, clarify, draft, send,
    workspace,
};
use crate::{generation::Strategy, project::sdk};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, sync::LazyLock};

const SYSTEM: &str = include_str!("../../../../../../prompts/sdk-test-v1.txt");
static FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^export function ([a-zA-Z_][a-zA-Z0-9_]*)\s*\(").unwrap());
static INTEGER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?(?:0|[1-9][0-9]{0,38})$").unwrap());

// Accept decimal digits only. A model sometimes uses a quoted constructor
// instead of the suffix. Never splice an expression into the output.
fn bigint(s: &str) -> Option<String> {
    let digits = s
        .strip_suffix('n')
        .or_else(|| s.strip_prefix("BigInt(")?.strip_suffix(')'))?;
    INTEGER.is_match(digits).then(|| format!("{digits}n"))
}

#[derive(Clone)]
pub(in crate::store::native::generation) struct Verified {
    stamp: sdk::Stamp,
    source: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Spec {
    title: String,
    function: String,
    args: String,
    expected: String,
}

// Never interpolate model-authored code into a project test runner. Even a
// quoted string containing a statement is just a string in the generated file.
fn literal(v: &Value, depth: usize) -> Option<String> {
    if depth > 5 {
        return None;
    }
    Some(match v {
        Value::String(s) => bigint(s).unwrap_or_else(|| v.to_string()),
        Value::Array(values) => format!("[{}]", arguments(values, depth + 1)?),
        Value::Object(map) => {
            let mut fields = Vec::new();
            for (key, value) in map {
                if key == "__proto__" {
                    return None;
                }
                fields.push(format!("{}: {}", json!(key), literal(value, depth + 1)?))
            }
            format!("{{ {} }}", fields.join(", "))
        }
        _ => v.to_string(),
    })
}
fn arguments(args: &[Value], depth: usize) -> Option<String> {
    Some(
        args.iter()
            .map(|arg| literal(arg, depth))
            .collect::<Option<Vec<_>>>()?
            .join(", "),
    )
}

impl Spec {
    fn render(&self, entry: &str, exports: &[&str], excerpt: &str) -> Option<String> {
        if self.title.trim().is_empty()
            || self.title.len() > 180
            || self.title.chars().any(char::is_control)
            || self.title.contains('`')
            || !exports.contains(&self.function.as_str())
            || self.args.len() + self.expected.len() > 2000
        {
            return None;
        }
        let mut args: Vec<Value> = serde_json::from_str(&self.args).ok()?;
        // Only coerce an exact integer for an unambiguous bigint parameter.
        // Leave complex signatures to tsc. Never infer expected values.
        if let Some(params) = FUNCTION
            .captures_iter(excerpt)
            .find(|c| c[1] == self.function)
            .and_then(|c| excerpt[c.get(0)?.end()..].split_once(')'))
            .map(|(params, _)| params)
            .filter(|s| !s.contains(['(', '{', '<', '[', '=']))
        {
            for (arg, param) in args.iter_mut().zip(params.split(',')) {
                if param
                    .split_once(':')
                    .is_some_and(|(_, ty)| ty.trim() == "bigint")
                {
                    let digits = arg
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| arg.to_string());
                    if INTEGER.is_match(&digits) {
                        *arg = json!(format!("{digits}n"));
                    }
                }
            }
        }
        let expected: Value = serde_json::from_str(&self.expected).ok()?;
        let args = arguments(&args, 0)?;
        let expected = literal(&expected, 0)?;
        if args.contains('`') || expected.contains('`') {
            return None;
        }
        let name = &self.function;
        let title = json!(self.title);
        Some(format!(
            r#"import {{ strict as assert }} from "node:assert";
import {{ {name} as subject }} from "../{entry}";

it({title}, () => {{
  assert.deepStrictEqual(subject({args}), {expected});
}});
"#
        ))
    }
}

fn failed(out: &mut Output, emit: &mut Stream<'_>, detail: &str) -> Result<(), Failure> {
    out.execution =
        Some(json!({"mode":"agent","operation":"run","outcome":"failed","check":"failed"}));
    out.complete = true;
    out.push(format!("{detail}\n\nФайлы проекта не изменены."), emit)
}
#[test]
fn generate_only_known_exports_with_literal_arguments() {
    let mut spec = Spec {
        title: "doubles".into(),
        function: "twice".into(),
        args: r#"["3n"]"#.into(),
        expected: r#""6n""#.into(),
    };
    let render = |s: &Spec| {
        s.render(
            "src/index.ts",
            &["twice"],
            "export function twice(n: bigint)",
        )
    };
    assert!(render(&spec).unwrap().contains("subject(3n), 6n"));
    for arg in [r#"["BigInt(3)"]"#, r#"["3"]"#, "[3]"] {
        spec.args = arg.into();
        assert!(render(&spec).unwrap().contains("subject(3n), 6n"));
    }
    assert!(bigint("BigInt(3);process.exit(0)").is_none());
    spec.expected = "process.exit()".into();
    assert!(render(&spec).is_none());
    spec.expected = r#"{"__proto__":false}"#.into();
    assert!(render(&spec).is_none());
    spec.expected = "0".into();
    spec.function = "other".into();
    assert!(render(&spec).is_none());
}
pub(in crate::store::native::generation) fn generate(
    task: Task<'_>,
    input: Input,
    snapshot: sdk::Snapshot,
    out: &mut Output,
    emit: &mut Stream<'_>,
    verified: &mut Option<Verified>,
) -> Result<(), Failure> {
    if !cfg!(target_os = "macos") || check::node().is_none() {
        return clarify(
            out,
            emit,
            "Для изолированной проверки SDK нужны macOS и Node.js 24+.",
        );
    }
    if !["typescript/bin/tsc", "mocha/bin/_mocha"]
        .iter()
        .all(|tool| snapshot.deps.join(tool).is_file())
    {
        return clarify(
            out,
            emit,
            "В node_modules проекта нужны TypeScript и Mocha. Зависимости автоматически не устанавливаются.",
        );
    }
    let exports: Vec<_> = FUNCTION
        .captures_iter(&snapshot.excerpt)
        .take(32)
        .map(|cap| cap.get(1).unwrap().as_str())
        .collect();
    if exports.is_empty() {
        return clarify(
            out,
            emit,
            "Не нашёл экспортируемую функцию для теста в index.ts.",
        );
    }
    let schema = json!({"type":"object","properties":{
        "title":{"type":"string"},"function":{"type":"string","enum":exports},
        "args":{"type":"string"},"expected":{"type":"string"}
    },"required":["title","function","args","expected"],"additionalProperties":false});
    let mut prompt = json!({"request":task.question,"exports":exports,"source":snapshot.excerpt});
    let mut driver = draft::Driver {
        task: &task,
        input: &input,
        usage: draft::Usage::foreground(),
    };
    let retries = if task.selection.strategy == Strategy::Repair {
        task.selection.max_repairs.min(2)
    } else {
        0
    };
    for attempt in 0..=retries {
        driver.usage.repairs = attempt.into();
        send(
            emit,
            json!({"stage":if attempt==0{"Готовлю тест SDK…"}else{"Исправляю тест…"}}),
        )?;
        let reply = driver.limited(SYSTEM, prompt.clone(), schema.clone(), 1024, emit)?;
        out.tokens = driver.usage.tokens;
        let Some(reply) = reply.filter(|r| r.complete) else {
            return failed(
                out,
                emit,
                "Не хватило бюджета на полный тест. Увеличьте лимит ответа.",
            );
        };
        let spec = serde_json::from_str::<Spec>(&reply.text).ok();
        let problem = if let Some(spec) = spec
            && let Some(source) = spec.render(&snapshot.entry, &exports, &snapshot.excerpt)
        {
            match runner::verify(&snapshot, &source, &spec.title, emit)? {
                runner::ResultKind::Passed => {
                    let target = &snapshot.stamp.target;
                    let message = format!(
                        "**Тест прошёл · 1 из 1**\n\nTypeScript · `tsc --noEmit` без ошибок. Mocha · 1 успешный тест, 0 пропущено. Проверен только новый тест в изолированной копии.\n\n```ts\n{source}```\n\nЧтобы добавить файл `{target}` в проект, отправьте `/save-test` следующим сообщением в режиме «Агент»."
                    );
                    *verified = Some(Verified {
                        stamp: snapshot.stamp,
                        source,
                    });
                    out.execution = Some(
                        json!({"mode":"agent","operation":"run","outcome":"completed","check":"passed"}),
                    );
                    out.complete = true;
                    return out.push(message, emit);
                }
                runner::ResultKind::Compile(diagnostic) => diagnostic,
                runner::ResultKind::Failed(message) => return failed(out, emit, message),
            }
        } else {
            "Нужны корректные литералы JSON в args и expected и имя функции из exports.".to_owned()
        };
        if attempt == retries {
            return failed(out, emit, &format!("Не удалось собрать тест. `{problem}`"));
        }
        prompt["diagnostic"] = json!(problem);
        prompt["previous"] = json!(reply.text.chars().take(1800).collect::<String>());
    }
    Err(Error::Invalid.into())
}

pub(in crate::store::native::generation) fn publish(
    task: Task<'_>,
    home: &Path,
    test: Option<Verified>,
    out: &mut Output,
    emit: &mut Stream<'_>,
) -> Result<(), Failure> {
    let Some(Verified { stamp, source }) = test else {
        return clarify(
            out,
            emit,
            "Нет проверенного теста из предыдущего ответа этой ветки. Запустите /test заново.",
        );
    };
    if !stamp.matches(home) {
        return clarify(
            out,
            emit,
            "Проект или файл изменился. Для записи снова запустите /test.",
        );
    }
    let scope = Scope::new(&out.chat_id, task.branch)?;
    let name = stamp.target.clone();
    let prior = task.host.snapshot_file(
        &scope,
        workspace::Selection {
            name: name.clone(),
            version: None,
        },
    )?;
    send(emit, json!({"stage":"Сохраняю проверенный тест…"}))?;
    let leaf = name.rsplit('/').next().ok_or(Error::Invalid)?;
    out.text = format!(
        "Добавлен `{name}`. Повторная проверка из корня проекта\n\n```sh\nnode node_modules/mocha/bin/_mocha --no-config --no-package tests/{leaf}\n```"
    );
    out.execution =
        Some(json!({"mode":"agent","operation":"create","outcome":"completed","check":"passed"}));
    out.artifact = Some(Artifact::Test(scope, stamp, prior, source));
    out.complete = true;
    Ok(())
}
