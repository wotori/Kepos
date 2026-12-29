//! Incremental reflection for any host. The model sees only numbered new
//! questions, previous titles and one-based hints. Only this module resolves
//! the ordinals back to actual IDs, labels and source memberships.
use super::{CONTROL, InvalidDocument, RULES, clean, condensed, ideas::unfence, tree};
use crate::reflection::{Group, Request, Response, decide};
use serde::{Deserialize, Serialize, de::IgnoredAny};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

/// User-selected goals must come from the catalog. Custom subject labels
/// are allowed. Keep the first spelling unless the catalog has a canonical one.
pub fn directions(goals: &[String], areas: &[String]) -> Result<Value, InvalidDocument> {
    fn list(items: &[String], goals: bool) -> Result<Vec<String>, InvalidDocument> {
        if items.len() > 32 {
            return Err(InvalidDocument);
        }
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for item in items {
            let name = condensed(&item.nfc().collect::<String>());
            let key = name.to_lowercase().replace('ё', "е");
            if name.is_empty()
                || name.encode_utf16().count() > 48
                || CONTROL.is_match(&name)
                || key == "без области"
                || (goals && !RULES.goals.iter().any(|g| g.0 == name))
            {
                return Err(InvalidDocument);
            }
            if seen.insert(key.clone()) {
                let official = RULES.areas.iter().find(|a| a.0.to_lowercase() == key);
                out.push(official.map(|a| a.0.clone()).unwrap_or(name));
            }
        }
        Ok(out)
    }
    Ok(json!({"goals":list(goals,true)?,"areas":list(areas,false)?}))
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Plan {
    Cached {
        topics: Vec<Value>,
    },
    Pending {
        titles: Vec<String>,
        questions: Vec<String>,
        hints: Vec<Option<usize>>,
        limit: usize,
    },
}

struct Inputs<'a> {
    turns: &'a [Value],
    saved: &'a [Value],
    membership: Vec<Vec<usize>>,
    titles: Vec<String>,
}

impl<'a> Inputs<'a> {
    fn read(chat: &'a Value) -> Result<Self, InvalidDocument> {
        let turns = chat["turns"].as_array().ok_or(InvalidDocument)?;
        let saved = match chat.get("topics") {
            Some(v) => v.as_array().ok_or(InvalidDocument)?.as_slice(),
            None => &[],
        };
        if !(2..=200).contains(&turns.len()) || saved.len() > 12 {
            return Err(InvalidDocument);
        }
        let mut ids = HashMap::new();
        for (i, t) in turns.iter().enumerate() {
            let id = t["id"].as_str().ok_or(InvalidDocument)?;
            if id.is_empty() || ids.insert(id, i).is_some() || !t["question"].is_string() {
                return Err(InvalidDocument);
            }
        }
        let mut membership = vec![];
        let mut titles = vec![];
        for topic in saved {
            let title = topic["title"].as_str().ok_or(InvalidDocument)?;
            titles.push(title.to_owned());
            let mut members = vec![];
            for id in topic["turns"].as_array().ok_or(InvalidDocument)? {
                members.push(
                    *ids.get(id.as_str().ok_or(InvalidDocument)?)
                        .ok_or(InvalidDocument)?,
                );
            }
            membership.push(members);
        }
        Ok(Self {
            turns,
            saved,
            membership,
            titles,
        })
    }
}

pub fn prepare(chat: &Value) -> Result<Plan, InvalidDocument> {
    let input = Inputs::read(chat)?;
    let tree = tree::topology(chat, "root").map_err(|_| InvalidDocument)?;
    let Response::Reflected {
        pending,
        hints,
        limit,
    } = decide(Request::Reflect {
        tree,
        topics: input.membership,
    })
    else {
        return Err(InvalidDocument);
    };
    if pending.is_empty() {
        return Ok(Plan::Cached {
            topics: input.saved.to_vec(),
        });
    }
    let mut questions = Vec::with_capacity(pending.len());
    for i in pending {
        let q = input.turns[i]["question"].as_str().ok_or(InvalidDocument)?;
        let mut units = 0;
        let mut whitespace = false;
        let mut text = String::new();
        for c in q.chars() {
            let space = super::space(c);
            if space && whitespace {
                continue;
            }
            whitespace = space;
            units += c.len_utf16();
            if units > limit {
                break;
            }
            text.push(if space { ' ' } else { c });
        }
        questions.push(text);
    }
    Ok(Plan::Pending {
        titles: input.titles,
        questions,
        hints,
        limit,
    })
}

// Ignore unknown fields, including model-supplied IDs, sources and metadata.
// A valid partition remains usable if optional classification fields are bad.
#[derive(Deserialize, Default)]
#[serde(untagged)]
enum Label {
    Text(String),
    Other(IgnoredAny),
    #[default]
    Missing,
}
impl Label {
    fn normalized(&self) -> Option<String> {
        match self {
            Self::Text(s) => clean(s),
            _ => None,
        }
    }
}
#[derive(Deserialize, Default)]
#[serde(untagged)]
enum Tags {
    Items(Vec<Label>),
    Other(IgnoredAny),
    #[default]
    Missing,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Proposal {
    Object {
        title: String,
        questions: Vec<f64>,
        #[serde(default)]
        category: Label,
        #[serde(rename = "type", default)]
        kind: Label,
        #[serde(default)]
        tags: Tags,
    },
}

#[cfg(feature = "sqlite")]
pub(crate) fn kinds() -> &'static [String] {
    &RULES.kinds
}

/// Progress is advisory. Count only complete groups with distinct in-range
/// ordinals. The final partition must still pass merge before publication.
#[cfg(feature = "sqlite")]
pub(crate) fn partial_count(raw: &str, total: usize) -> usize {
    let text = unfence(raw);
    let Some(end) = text.rfind('}') else { return 0 };
    let Ok(items) = serde_json::from_str::<Vec<Proposal>>(&format!("{}]", &text[..=end])) else {
        return 0;
    };
    let mut seen = HashSet::new();
    for Proposal::Object { questions, .. } in items {
        for n in questions {
            if n.fract() != 0.0 || !(1..=total).contains(&(n as usize)) || !seen.insert(n as usize)
            {
                return 0;
            }
        }
    }
    seen.len()
}

/// Validate a complete assignment of pending questions. A later addition to
/// a topic must never replace its original classification or source IDs.
pub fn merge(chat: &Value, raw: &str) -> Result<Vec<Value>, InvalidDocument> {
    if raw.encode_utf16().take(12001).count() > 12000 {
        return Err(InvalidDocument);
    }
    let input = Inputs::read(chat)?;
    let proposals: Vec<Proposal> =
        serde_json::from_str(unfence(raw)).map_err(|_| InvalidDocument)?;
    let mut names = HashSet::new();
    let mut groups = Vec::new();
    let mut labels = Vec::new();
    for Proposal::Object {
        title,
        questions,
        category,
        kind,
        tags,
    } in proposals
    {
        let title = condensed(&title);
        let key = title.to_lowercase();
        if title.is_empty() || title.encode_utf16().count() > 72 || !names.insert(key.clone()) {
            return Err(InvalidDocument);
        }
        let existing = input.titles.iter().position(|t| t.to_lowercase() == key);
        let mut numbers = Vec::new();
        for n in questions {
            if !(1.0..=200.0).contains(&n) || n.fract() != 0.0 {
                return Err(InvalidDocument);
            }
            numbers.push(n as usize);
        }
        groups.push(Group { numbers, existing });
        let mut item = json!({"title":title});
        if let Some(value) = category.normalized() {
            item["category"] = json!(value);
        }
        if let Some(kind) = kind.normalized()
            && let Some(value) = RULES
                .kinds
                .iter()
                .find(|s| s.to_lowercase() == kind.to_lowercase())
        {
            item["type"] = json!(value);
        }
        if let Tags::Items(items) = tags {
            let tags: Vec<_> = items.iter().filter_map(Label::normalized).take(3).collect();
            if !tags.is_empty() {
                item["tags"] = json!(tags);
            }
        }
        labels.push(item);
    }
    let Response::Partitioned { buckets } = decide(Request::Partition {
        total: input.turns.len(),
        topics: input.membership,
        groups,
    }) else {
        return Err(InvalidDocument);
    };
    let mut topics = Vec::new();
    for bucket in buckets {
        let mut topic = if let Some(i) = bucket.saved {
            let original = &input.saved[i];
            if original["turns"]
                .as_array()
                .is_some_and(|t| t.len() == bucket.turns.len())
            {
                topics.push(original.clone());
                continue;
            }
            let mut topic = original.clone();
            if topic["sources"].is_null() {
                topic["sources"] = original["turns"].clone();
            }
            topic
        } else {
            labels[bucket.group.ok_or(InvalidDocument)?].take()
        };
        topic["turns"] = Value::Array(
            bucket
                .turns
                .iter()
                .map(|&i| input.turns[i]["id"].clone())
                .collect(),
        );
        topics.push(topic);
    }
    Ok(topics)
}
