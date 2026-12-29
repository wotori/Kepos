//! Declarative lookups on a single authorized draft. A pack is configuration,
//! never executable code or prompt text. Install it once, before Start, on
//! the channel that owns the draft. Every attempt consumes one normal step
//! and one local call, including misses. A repair never refreshes the quota.
use super::{BUILTINS, Call};
use crate::context::{Window, range};
use crate::edit::{EditError, FILE_UNITS};
use crate::search::QUERY_UNITS;
use serde::Deserialize;
use serde_json::{Value, json};

pub const MAX_BYTES: usize = 8192;
const MARK: &str = "{query}";

#[derive(Deserialize)]
#[serde(tag = "format", deny_unknown_fields)]
enum Document {
    #[serde(rename = "kepos.readers/v1")]
    Pack { skills: Vec<Definition> },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition {
    id: String,
    version: u8,
    access: String,
    patterns: Vec<String>,
    before: u8,
    after: u8,
    calls: u8,
}

#[derive(Clone, Debug, Default)]
pub struct ReaderPack {
    definitions: Vec<Definition>,
    used: [u8; 8],
}

fn valid_pattern(pattern: &str) -> bool {
    pattern.split_once(MARK).is_some_and(|(prefix, suffix)| {
        !prefix.trim().is_empty()
            && prefix.trim_start() == prefix
            && !suffix.contains(MARK)
            && pattern.encode_utf16().count() <= 64
            && !pattern.chars().any(char::is_control)
    })
}

impl ReaderPack {
    /// Validate the complete UTF-8 document before installing any definitions.
    /// Errors never include the manifest, a path or the user's source text.
    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        const INVALID: &str = "invalid_reader_pack";
        if raw.len() > MAX_BYTES {
            return Err(INVALID);
        }
        // serde structs otherwise accept positional arrays as well as objects.
        let shape: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if !shape["skills"].as_array().is_some_and(|items| {
            (1..=8).contains(&items.len()) && items.iter().all(Value::is_object)
        }) {
            return Err(INVALID);
        }
        let Document::Pack { skills } = serde_json::from_str(raw).map_err(|_| INVALID)?;
        for (i, def) in skills.iter().enumerate() {
            if def.version != 1
                || def.access != "read"
                || !def.id.starts_with("read_")
                || !(6..=40).contains(&def.id.len())
                || !def
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                || BUILTINS.iter().any(|entry| entry.id == def.id)
                || skills[..i].iter().any(|entry| entry.id == def.id)
                || !(1..=4).contains(&def.calls)
                || def.before > 16
                || def.after > 63
                || !(1..=8).contains(&def.patterns.len())
                || !def.patterns.iter().all(|pattern| valid_pattern(pattern))
            {
                return Err(INVALID);
            }
        }
        Ok(Self {
            definitions: skills,
            used: [0; 8],
        })
    }

    /// The model sees only the identifier and a generated usage statement.
    /// Literal match patterns are data for the Rust scanner alone.
    pub fn catalog(&self) -> Value {
        let mut catalog = super::catalog();
        for def in &self.definitions {
            catalog["input"]["properties"]["action"]["enum"]
                .as_array_mut()
                .unwrap()
                .push(json!(def.id));
            catalog["skills"].as_array_mut().unwrap().push(json!({
                "id":def.id, "version":1, "access":"read", "success":"observe",
                "limits":{"calls":def.calls,"before":def.before,"after":def.after},
                "usage":format!("Поиск по шаблону {}. В old только точное имя, start — первая строка поиска или 0, end=0, new пустое. До {} вызовов.", def.id, def.calls)
            }));
        }
        super::attach_prompts(&mut catalog);
        catalog
    }

    pub(crate) fn contains(&self, id: &str) -> bool {
        self.definitions.iter().any(|d| d.id == id)
    }

    /// Only a single matching definition across all readers may move the
    /// initial view. A duplicate line or an overlapping reader is ambiguous.
    pub(crate) fn unique(&self, source: &str, name: &str) -> Option<Call> {
        if name.is_empty()
            || name.encode_utf16().count() > QUERY_UNITS
            || !name.chars().all(|c| c == '_' || c.is_alphanumeric())
        {
            return None;
        }
        let mut found = None;
        for def in &self.definitions {
            let mut matches = def.hits(source, name);
            if let Some(line) = matches.next() {
                if found.is_some() || matches.next().is_some() || def.view(source, line).is_err() {
                    return None;
                }
                found = Some(Call {
                    action: def.id.clone(),
                    start: 1,
                    end: 0,
                    old: name.to_owned(),
                    new: String::new(),
                });
            }
        }
        found
    }

    pub(crate) fn read(
        &mut self,
        source: &str,
        call: &Call,
    ) -> Result<Result<(usize, Window), EditError>, &'static str> {
        let index = self
            .definitions
            .iter()
            .position(|d| d.id == call.action)
            .ok_or("invalid_skill")?;
        let def = &self.definitions[index];
        if call.start > FILE_UNITS
            || call.end != 0
            || !call.new.is_empty()
            || call.old.trim().is_empty()
            || call.old.contains(['\r', '\n', '\0'])
            || call.old.encode_utf16().take(QUERY_UNITS + 1).count() > QUERY_UNITS
        {
            return Err("invalid_skill");
        }
        if self.used[index] >= def.calls {
            return Err("skill_limit");
        }
        self.used[index] += 1;
        if call.start > source.split_inclusive('\n').count() {
            return Ok(Err(EditError::InvalidRange));
        }
        Ok(def
            .hits(source, &call.old)
            .find(|n| *n >= call.start)
            .ok_or(EditError::NotFound)
            .and_then(|line| def.view(source, line)))
    }
}

impl Definition {
    fn hits<'a>(&'a self, source: &'a str, query: &'a str) -> impl Iterator<Item = usize> + 'a {
        // Pattern order cannot override the earliest match in the source.
        let shapes: Vec<_> = self
            .patterns
            .iter()
            .filter_map(|s| s.split_once(MARK))
            .collect();
        source
            .lines()
            .enumerate()
            .filter(move |(_, line)| {
                shapes.iter().any(|&(prefix, suffix)| {
                    line.trim()
                        .strip_prefix(prefix)
                        .and_then(|tail| tail.strip_prefix(query))
                        .is_some_and(|rest| {
                            if suffix.is_empty() {
                                rest.is_empty()
                            } else {
                                rest.starts_with(suffix)
                            }
                        })
                })
            })
            .map(|(index, _)| index + 1)
    }

    fn view(&self, source: &str, anchor: usize) -> Result<(usize, Window), EditError> {
        let first = anchor.saturating_sub(usize::from(self.before)).max(1);
        let last = anchor + usize::from(self.after);
        let mut view = range(source, first, last)?;
        view.outline.clear();
        Ok((anchor, view))
    }
}
