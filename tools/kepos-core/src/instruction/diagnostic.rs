//! Parse one Python failure. Library frames, source and exception text
//! never supply instructions. Only the entry script may be selected.
use super::space;
use serde::Serialize;

pub(super) const HEADER: &str = "Traceback (most recent call last):";

#[derive(Debug, Serialize)]
pub struct Frame {
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub function: Option<String>,
    pub source: String,
}
#[derive(Debug, Serialize)]
pub struct Diagnostic {
    pub error: String,
    pub frames: Vec<Frame>,
}
pub(super) struct Trace {
    pub name: String,
    pub instruction: String,
    pub diagnostic: Diagnostic,
}

fn bounded(value: &str, limit: usize) -> String {
    let mut remaining = limit;
    value
        .chars()
        .take_while(|c| {
            if let Some(next) = remaining.checked_sub(c.len_utf16()) {
                remaining = next;
                true
            } else {
                false
            }
        })
        .collect()
}

pub(super) fn parse(text: &str) -> Option<Trace> {
    let lines: Vec<_> = text
        .trim_matches(space)
        .lines()
        .map(|s| s.trim_end_matches(space))
        .collect();
    let mut headers = lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.trim_matches(space) == HEADER);
    let start = headers.next()?.0;
    if headers.next().is_some() {
        return None;
    }
    let frame = rx!(r#"^\s*File "([^"\r\n]+)", line ([0-9]{1,8})(?:, in ([^\r\n]+))?\s*$"#);
    let mut end = start + 1;
    let mut frames = Vec::new();
    let mut entry = "";
    while let Some(row) = frame.captures(lines.get(end)?) {
        let path = row.get(1)?.as_str();
        if entry.is_empty() {
            entry = path
        }
        end += 1;
        let next = lines.get(end)?;
        let source = if rx!(r#"^(?: {4}|\t)"#).is_match(next) && !frame.is_match(next) {
            end += 1;
            next.trim_matches(space)
        } else {
            ""
        };
        if rx!(r#"^\s+[~^]+$"#).is_match(lines.get(end)?) {
            end += 1
        }
        if path == entry {
            frames.push(Frame {
                line: row[2].parse().ok()?,
                function: row.get(3).map(|s| bounded(s.as_str(), 100)),
                source: bounded(source, 200),
            });
        }
    }
    if !entry.ends_with(".py")
        || !rx!(
            r#"^(?:[a-zA-Z0-9_]+\.)*[a-zA-Z0-9_]*(?:Error|Exception|Interrupt|Exit|"#,
            r#"Warning)(?::.*)?$"#,
        )
        .is_match(lines.get(end)?)
    {
        return None;
    }
    let error = bounded(lines[end], 512);
    let mut before: Vec<_> = lines[..start]
        .iter()
        .map(|s| s.trim_matches(space))
        .filter(|s| !s.is_empty())
        .collect();
    let mut after = lines[end + 1..]
        .iter()
        .map(|s| s.trim_matches(space))
        .filter(|s| !s.is_empty())
        .peekable();
    let prompt =
        rx!(r#"^(?:[➜❯]\s*(?:[a-zA-Z0-9_.@:~/-]+\s*)?|(?:[a-zA-Z0-9_.@:~/-]+\s*)?[$%]\s*)$"#);
    let mut name = entry;
    if let Some(command) = before.last().and_then(|line| {
        rx!(r#"(?i)^(.*?)(?-u:\b)python(?:3(?:\.[0-9]+)?)?\s+(?:'([^']+)'|"([^"]+)"|(\S+))$"#)
            .captures(line)
    }) {
        name = (2..=4).find_map(|i| command.get(i))?.as_str();
        if !command[1].is_empty() && !prompt.is_match(&command[1]) {
            return None;
        }
        if name != entry
            && !(name.starts_with("~/")
                && name == rx!(r#"^/(?:Users|home)/[^/]+/"#).replace(entry, "~/"))
        {
            return None;
        }
        before.pop();
    }
    if super::files::target(name)? != name {
        return None;
    }
    if before.last().is_some_and(|s| {
        rx!(r#"^Last login: [A-Za-z]{3} [A-Za-z]{3} +[0-9]+ [0-9:]+ on [a-zA-Z0-9_]+$"#).is_match(s)
    }) {
        before.pop();
    }
    if after.peek().is_some_and(|s| prompt.is_match(s)) {
        after.next();
    }
    if before.last().is_some_and(|s| {
        rx!(r#"(?i)^\x60{3}(?:python|py|text|console|shell|zsh|bash)?$"#).is_match(s)
    }) {
        if after.next() != Some("\x60\x60\x60") {
            return None;
        }
        before.pop();
    }
    before.extend(after);
    let instruction = before.join(" ");
    if instruction.is_empty() {
        return None;
    }
    let skip = frames.len().saturating_sub(8);
    Some(Trace {
        name: name.to_owned(),
        instruction,
        diagnostic: Diagnostic {
            error,
            frames: frames.into_iter().skip(skip).collect(),
        },
    })
}

pub(super) fn normalize(text: &str) -> String {
    let text = rx!(r#"(?i)^(?:и|а)\s+(?:(?:ещ[её]|также)\s+)?"#).replace(text, "");
    let text = rx!(r#"(?i)^я бы [дж]обавила?([\s,])"#).replace(&text, "Добавь$1");
    let text =
        rx!(r#"(?i)^я (?:бы хотела?|хотела? бы),? чтобы "#).replace(&text, "Сделай так, чтобы ");
    rx!(r#"(?i)^(исправь|поправь|почини|fix)[.!?]*$"#)
        .replace(&text, "$1 ошибку")
        .to_string()
}
