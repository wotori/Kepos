//! The local library index is a projection, never a copy of the conversation.
//! Select only the fields needed for navigation. In particular, answers,
//! execution traces and the text of notes do not participate in classification.
//! The rules are bundled with the crate and shared with the static web client.
pub mod conversation;
pub mod ideas;
#[cfg(feature = "sqlite")]
pub(crate) mod projection;
pub mod title;
pub mod topics;
pub mod transfer;
pub mod tree;
pub mod view;
pub mod window;
pub use title::short_title;

use regex::{Regex, RegexSet};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

#[derive(Deserialize)]
struct Rules {
    goals: Vec<(String, String)>,
    areas: Vec<(String, String, String)>,
    filler: HashSet<String>,
    kinds: Vec<String>,
}

static RULES: LazyLock<Rules> =
    LazyLock::new(|| serde_json::from_str(include_str!("rules.json")).unwrap());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    id: String,
    created_at: Option<serde_json::Number>,
    estimated_date: Option<bool>,
    title: Option<String>,
    project: Option<String>,
    directions: Option<Directions>,
    #[serde(default)]
    turns: Vec<Turn>,
    #[serde(default)]
    branches: Vec<Branch>,
    #[serde(default)]
    notes: Vec<Note>,
    #[serde(default)]
    topics: Vec<Topic>,
}

#[derive(Deserialize)]
struct Turn {
    id: String,
    branch: String,
    question: String,
}

#[derive(Deserialize)]
struct Note {
    at: Option<String>,
    insight: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Branch {
    id: String,
    parent: String,
    at: String,
    folder: Option<String>,
    quote: Option<String>,
    title: String,
    title_mode: Option<String>,
    original_title: Option<String>,
}

#[derive(Deserialize)]
struct Directions {
    goals: Vec<String>,
    areas: Vec<String>,
}

#[derive(Deserialize)]
struct Topic {
    title: Option<String>,
    category: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    tags: Option<Vec<String>>,
    turns: Vec<serde::de::IgnoredAny>,
}

fn directions(chat: &Chat) -> Value {
    if let Some(d) = &chat.directions {
        return json!({"goals":d.goals,"areas":d.areas,"manual":true});
    }
    static BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());
    static GOALS: LazyLock<RegexSet> =
        LazyLock::new(|| RegexSet::new(RULES.goals.iter().map(|(_, rule)| rule)).unwrap());
    static AREAS: LazyLock<RegexSet> =
        LazyLock::new(|| RegexSet::new(RULES.areas.iter().map(|(_, _, rule)| rule)).unwrap());
    let topics = chat.topics.iter().flat_map(|t| {
        t.title
            .iter()
            .chain(&t.kind)
            .chain(&t.category)
            .chain(t.tags.iter().flatten())
    });
    let parts = chat
        .title
        .iter()
        .chain(chat.branches.iter().map(|b| &b.title))
        .chain(topics)
        .chain(chat.turns.iter().map(|t| &t.question))
        .filter(|s| !s.is_empty())
        .map(String::as_str)
        .collect::<Vec<_>>();
    let normalized = parts.join(" ").to_lowercase().replace('ё', "е");
    let source = BREAK.replace_all(&normalized, " ");
    let goals: Vec<_> = GOALS
        .matches(&source)
        .iter()
        .map(|i| &RULES.goals[i].0)
        .collect();
    let areas: Vec<_> = AREAS
        .matches(&source)
        .iter()
        .map(|i| &RULES.areas[i].0)
        .collect();
    json!({"goals":goals,"areas":areas})
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// Never emit half a surrogate pair at a browser's UTF-16 limit.
pub(crate) fn prefix(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (i, c) in text.char_indices() {
        units += c.len_utf16();
        if units > limit {
            return &text[..i];
        }
    }
    text
}

fn condensed(text: &str) -> String {
    text.split(space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

static CONTROL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{C}").unwrap());

fn clean(text: &str) -> Option<String> {
    static HAS_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").unwrap());
    let normalized: String = text.nfc().collect();
    let condensed = condensed(&normalized);
    let s = condensed.trim_start_matches('#').trim_start_matches(' ');
    (s.encode_utf16().count() <= 40 && HAS_WORD.is_match(s) && !CONTROL.is_match(s))
        .then(|| s.to_owned())
}

fn labels(topics: &[Topic]) -> Value {
    let mut categories = vec![];
    let mut types = vec![];
    let mut tags = vec![];
    for t in topics {
        if let Some(label) = t.category.as_deref().and_then(clean) {
            categories.push(label);
        }
        if let Some(kind) = t.kind.as_deref().and_then(clean)
            && let Some(original) = RULES
                .kinds
                .iter()
                .find(|k| k.to_lowercase() == kind.to_lowercase())
        {
            types.push(original);
        }
        let prior = tags.len();
        tags.extend(t.tags.iter().flatten().filter_map(|s| clean(s)).take(3));
        if prior == tags.len()
            && let Some(title) = &t.title
        {
            tags.push(title.clone());
        }
    }
    json!({"categories":categories,"types":types,"tags":tags})
}

#[derive(Default)]
struct Counts {
    questions: usize,
    insights: usize,
}

/// Summarize one normalized history document without a database or model.
/// Errors are opaque so that malformed input cannot leak a snippet into logs.
#[derive(Debug, PartialEq, Eq)]
pub struct InvalidDocument;

pub fn index_chat(data: &str) -> Result<Value, InvalidDocument> {
    let chat: Chat = serde_json::from_str(data).map_err(|_| InvalidDocument)?;
    index(chat)
}

fn index(chat: Chat) -> Result<Value, InvalidDocument> {
    let first = chat.turns.first().ok_or(InvalidDocument)?;
    let mut stars = HashMap::new();
    for note in &chat.notes {
        if note.insight == Some(true)
            && let Some(id) = &note.at
        {
            *stars.entry(id).or_insert(0usize) += 1;
        }
    }
    let mut positions = HashMap::new();
    let mut questions = HashMap::new();
    let mut counts = HashMap::new();
    let mut total = 0;
    for turn in &chat.turns {
        let c = counts.entry(&turn.branch).or_insert_with(Counts::default);
        let n = stars.get(&turn.id).copied().unwrap_or_default();
        c.insights += n;
        total += n;
        c.questions += 1;
        positions.insert(&turn.id, (c.questions, turn.question.as_str()));
        questions
            .entry(&turn.branch)
            .or_insert(turn.question.as_str());
    }
    let mut branches = Vec::with_capacity(chat.branches.len());
    for b in &chat.branches {
        let parent = positions.get(&b.at);
        let c = counts.entry(&b.id).or_default();
        let mut item = json!({"id":b.id,"parent":b.parent,"title":b.title,"questions":c.questions});
        if let Some(folder) = &b.folder {
            item["folder"] = json!(folder);
        }
        if let Some(title) = &b.original_title {
            item["originalTitle"] = json!(title);
        }
        if let Some((n, _)) = parent {
            item["forkAt"] = json!(n);
        }
        if c.insights > 0 {
            item["insights"] = json!(c.insights);
        }
        if b.title_mode.as_deref().is_none_or(str::is_empty)
            && let Some(title) = title::legacy_title(
                &b.title,
                b.quote.as_deref().unwrap_or_default(),
                questions.get(&b.id).copied(),
                parent.map_or("", |(_, q)| *q),
            )
        {
            item["originalTitle"] = json!(b.title);
            item["title"] = json!(title);
        }
        branches.push(item);
    }
    let mut row = json!({"id":chat.id,"questions":chat.turns.len(),"branches":branches});
    if let Some(created) = &chat.created_at {
        row["createdAt"] = json!(created);
    }
    if let Some(project) = &chat.project
        && !project.is_empty()
    {
        row["project"] = json!(project);
    }
    if chat.estimated_date == Some(true) {
        row["estimatedDate"] = json!(true);
    }
    if total > 0 {
        row["insights"] = json!(total);
    }
    row["label"] = match chat.title.as_deref() {
        Some(s) if !s.is_empty() => json!(s),
        _ => json!(short_title(&first.question, "", "")),
    };
    let mut result = json!({"row":row,"directions":directions(&chat)});
    if !chat.topics.is_empty() {
        result["row"]["topicSizes"] = json!(
            chat.topics
                .iter()
                .map(|t| t.turns.len())
                .collect::<Vec<_>>()
        );
        result["labels"] = labels(&chat.topics);
    }
    Ok(result)
}
