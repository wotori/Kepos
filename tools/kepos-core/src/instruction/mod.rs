//! Parse only the current user instruction. This module has no file, model
//! or conversation access. Its result describes an upper bound on a task.
//! Pass the typed action to intent::resolve with independently checked scope.
//! A filename, even from a traceback, is never proof of permission.
use crate::intent::{Action, Reply};
use crate::workflow::Condition;
use serde::Serialize;

// Patterns are static and lazy. Each worker compiles only the rules it uses.
macro_rules! rx {
    ($($expression:literal),+ $(,)?) => {{
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(concat!($($expression),+)).expect("constant instruction rule")
        });
        &*RE
    }};
}

mod conditional;
mod diagnostic;
mod direct;
mod files;
#[cfg(all(feature = "sqlite", feature = "local-http"))]
pub(crate) use files::supported_leaf;

pub use diagnostic::{Diagnostic, Frame};

#[derive(Debug, Serialize)]
pub struct FileTask {
    pub name: String,
    pub explicit: bool,
    pub run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub condition: Option<Condition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<Reply>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traceback: Option<Diagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
}

impl FileTask {
    fn new(name: &str, explicit: bool, run: bool) -> Self {
        Self {
            name: name.to_owned(),
            explicit,
            run,
            condition: None,
            reply: None,
            instruction: None,
            traceback: None,
            expected: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum Clause {
    List,
    Repeat { run: bool },
    Edit(FileTask),
    Create(FileTask),
    Run(FileTask),
}

impl Clause {
    pub fn action(&self) -> Action {
        match self {
            Self::List => Action::List {},
            Self::Repeat { run } => Action::Repeat { check: *run },
            Self::Run(file) => Action::Run {
                named: !file.name.is_empty(),
            },
            Self::Create(file) => Action::Create {
                check: file.run,
                reply: file.reply.unwrap_or(Reply::Standard),
            },
            Self::Edit(file) => {
                let named = !file.name.is_empty();
                let reply = file.reply.unwrap_or(Reply::Standard);
                if file.traceback.is_some() {
                    Action::Diagnostic {
                        check: file.run,
                        reply,
                    }
                } else if file.condition.is_some() {
                    Action::Conditional { named }
                } else {
                    Action::Edit {
                        named,
                        check: file.run,
                        reply,
                    }
                }
            }
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Instruction {
        intent: Option<Clause>,
        action: Action,
    },
}

pub fn inspect(question: &str) -> Response {
    let intent = parse(question);
    let action = intent.as_ref().map_or(Action::Unclear {}, Clause::action);
    Response::Instruction { intent, action }
}

// Match the composer's ECMAScript whitespace, including a BOM pasted from
// a log. The Unicode NEL control character is not an ECMAScript separator.
fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn compact(text: &str) -> String {
    rx!(r"[\t-\r\p{Zs}\x{2028}\x{2029}\x{feff}]+")
        .replace_all(text, " ")
        .trim_matches(space)
        .to_owned()
}

fn courtesy(text: &str) -> (&str, &str) {
    text.split_at(
        rx!(
            r#"(?i)^(?:(?:а|ну|ты|вы|давай(?:те)?|пожалуйста|можешь|можете|сможешь|"#,
            r#"сможете|можно|мне|сразу|теперь|ещ[ёе]|please|now|let['’]s|(?:can|could|"#,
            r#"would) you)[,\s]+)+"#,
        )
        .find(text)
        .map_or(0, |m| m.end()),
    )
}

fn runnable(name: &str) -> bool {
    rx!(r#"(?i)\.(?:py|m?js)$"#).is_match(name)
}

/// A reply preference may narrow presentation, never the action's scope.
fn split_request(text: &str) -> Option<(String, Option<Reply>)> {
    let input = compact(text);
    let Some(join) = rx!(
        r#"(?i)(,? и )(?:(?:скажи|покажи|расскажи|объясни)(?:те)?|"#,
        r#"дай(?:те)? (?:мне )?команду)(?:$|\P{L})"#,
    )
    .captures(&input) else {
        return Some((text.to_owned(), None));
    };
    if rx!(r#"[\r\n;&|]"#).is_match(text) {
        return None;
    }
    let join = join.get(1)?;
    let suffix = rx!(r#"(?i)(?:,? пожалуйста)?[.!?]*$"#).replace(&input[join.end()..], "");
    let reply = if rx!(r#"(?i)^(?:дай|покажи|скажи)(?:те)? (?:мне )?команду (?:для )?запуска$"#)
        .is_match(&suffix)
        || rx!(r#"(?i)^(?:скажи|расскажи|объясни|покажи)(?:те)?,? как (?:его |е[её] )?запустить$"#)
            .is_match(&suffix)
    {
        Reply::Launch
    } else if rx!(r#"(?i)^объясни(?:те)? причину(?: ошибки)?$"#).is_match(&suffix)
    {
        Reply::Cause
    } else if rx!(r#"(?i)^(?:расскажи|объясни)(?:те)?,? как (?:он|она|оно|это) работает$"#)
        .is_match(&suffix)
    {
        Reply::Overview
    } else {
        return None;
    };
    let instruction = &input[..join.start()];
    let unquoted = rx!(r#""[^"\s]+"|'[^'\s]+'|«[^«»\s]+»|“[^“”\s]+”|\x60[^\x60\s]+\x60"#)
        .replace_all(instruction, "");
    if rx!(r#"["'«»“”\x60]"#).is_match(&unquoted) {
        return None;
    }
    Some((instruction.to_owned(), Some(reply)))
}

/// Unknown and ambiguous requests are deliberately indistinguishable.
/// No model calls, filesystem lookups or retries for an unrecognized action.
pub fn parse(question: &str) -> Option<Clause> {
    if question.encode_utf16().count() > 8000 || question.contains('\0') {
        return None;
    }
    // The declaration is data, never a verb, path or permission. Only one
    // ordinary instruction may precede the final line. A rejected declaration
    // must not fall through to a plain launch or a less strict publication.
    let marker = rx!(r"(?im)^[ \t]*(?:ожидаемый вывод|expected output)[ \t]*:");
    if let Some(label) = marker.find(question) {
        let task = question[..label.start()].trim_matches(space);
        let expected = question[label.end()..].trim_matches(space);
        if task.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
            || !crate::output::valid_expected(expected)
            || question[label.end()..]
                .trim_end_matches(space)
                .contains(['\r', '\n'])
        {
            return None;
        }
        let mut clause = parse_action(task)?;
        let (Clause::Create(file) | Clause::Edit(file) | Clause::Run(file)) = &mut clause else {
            return None;
        };
        if !file.run || file.condition.is_some() || file.traceback.is_some() {
            return None;
        }
        file.expected = Some(expected.to_owned());
        return Some(clause);
    }
    parse_action(question)
}

fn parse_action(question: &str) -> Option<Clause> {
    let text = question.trim_matches(space);
    if rx!(
        r#"(?i)^(?:покажи|перечисли|какие|список) (?:мне )?файл(?:ы|"#,
        r#"ов)(?: есть)? (?:в (?:этой |текущей )?(?:ветке|папке чата)|этой ветки|"#,
        r#"чата)[?.!]?$"#,
    )
    .is_match(text)
        || rx!(r#"(?i)^(?:list|show)(?: the)? files in this (?:branch|chat)[?.!]?$"#).is_match(text)
    {
        return Some(Clause::List);
    }
    if let Some(repeat) = rx!(
        r#"(?i)^(?:попробуй(?:те)? (?:ещ[её] раз|снова)|"#,
        r#"повтори(?:те)?(?: ещ[её] раз)?|давай ещ[её] раз|try again|"#,
        r#"retry)(?:,? (?:но |but )?(без запуска|без выполнения|"#,
        r#"не запускай(?:те)?|without running|do not run|don['’]t run))?[!.?]*$"#,
    )
    .captures(text)
    {
        return Some(Clause::Repeat {
            run: repeat.get(1).is_none(),
        });
    }
    if conditional::marker(question).is_some() {
        let input = compact(question);
        let input = rx!(r#"(?i)^(?:сначала|first),? "#).replace(courtesy(&input).1, "");
        let probe = courtesy(&input).1;
        if let Some(verb) = conditional::verb(probe) {
            // A rejected probe can never become an unconditional edit.
            if rx!(r#"[\p{Cc}\x{2028}\x{2029}]"#).is_match(question) {
                return None;
            }
            return conditional::parse(
                &rx!(r#"(?i)(?:,? (?:пожалуйста|please))?[.!?]*$"#).replace(probe, ""),
                verb,
            );
        }
    }
    let trace = if question.contains(diagnostic::HEADER) {
        Some(diagnostic::parse(question)?)
    } else {
        None
    };
    let (mut instruction, reply) =
        split_request(trace.as_ref().map_or(question, |t| &t.instruction))?;
    if trace.is_some() {
        instruction = diagnostic::normalize(&instruction)
    }
    let mut clause = direct::parse(&instruction)?;
    if let Some(trace) = trace {
        let Clause::Edit(file) = &mut clause else {
            return None;
        };
        if !file.name.is_empty() && file.name != trace.name {
            return None;
        }
        file.name = trace.name;
        file.explicit = true;
        file.traceback = Some(trace.diagnostic);
        file.instruction = Some(instruction);
        file.reply = reply;
    } else if reply.is_some() {
        let (Clause::Create(file) | Clause::Edit(file)) = &mut clause else {
            return None;
        };
        file.instruction = Some(instruction);
        file.reply = reply;
    }
    Some(clause)
}
