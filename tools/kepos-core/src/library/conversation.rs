//! Compile a branch into private model messages. A later tokenization pass
//! decides which recent pairs fit. Keep recall positions relative to this
//! path so evicting more pairs never crosses into a sibling conversation.
use super::{
    space,
    tree::{self, Error},
};
use crate::{
    chat::{Message, Role},
    lineage::Selection,
    recall,
};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, Serialize)]
pub struct Prepared {
    /// Alternating user/assistant pairs followed by the new user message.
    /// The caller supplies the system instruction and any new attachment.
    pub messages: Vec<Message>,
    pub memory: Option<Memory>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Memory {
    query: Vec<u16>,
    candidates: Vec<Hint>,
}

#[derive(Debug, Clone, Serialize)]
struct Hint {
    position: usize,
    text: String,
    cost: u16,
    terms: Vec<u16>,
}

// Heuristics for relevance, not secret detection or sanitization.
static SKIP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)[\p{C}\p{Zl}\p{Zp}/\\<>{}@=\x60]|[0-9]{6}|\S{40}|парол|секрет|токен|ключ доступа|password|token|secret|api[-_ ]?key"
).unwrap()
});
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]{3,}").unwrap());
const IGNORE: &str = "это что как мне еще ещё можешь можно было для какой какие такая почему объясни расскажи the and what how why";

#[derive(Default)]
struct Dictionary(HashMap<String, u16>);

impl Dictionary {
    fn terms(&mut self, text: &str) -> Vec<u16> {
        let normalized = text.nfkc().collect::<String>().to_lowercase();
        let mut ids = Vec::new();
        for word in WORD.find_iter(&normalized).map(|m| m.as_str()) {
            if IGNORE.split_whitespace().any(|w| w == word) {
                continue;
            }
            // At most 24 new terms per question on a path of at most 200.
            let next = self.0.len() as u16 + 1;
            let id = *self.0.entry(word.to_owned()).or_insert(next);
            if !ids.contains(&id) {
                ids.push(id);
                if ids.len() == 24 {
                    break;
                }
            }
        }
        ids
    }
}

impl Memory {
    fn collect(chat: &Value, path: &[usize], question: &str) -> Self {
        let mut dictionary = Dictionary::default();
        let mut seen = HashSet::new();
        let mut candidates = Vec::new();
        for (position, &index) in path.iter().enumerate() {
            let turn = &chat["turns"][index];
            let Some(raw) = turn["question"].as_str() else {
                continue;
            };
            if turn["execution"]["mode"] == "agent"
                || raw.encode_utf16().take(241).count() > 240
                || SKIP.is_match(raw)
            {
                continue;
            }
            let text = raw.trim_matches(space);
            if text.is_empty() || !seen.insert(text) {
                continue;
            }
            let cost = (serde_json::to_string(text).unwrap().len() + 1).div_ceil(3);
            if cost <= 256 {
                candidates.push(Hint {
                    position,
                    text: text.to_owned(),
                    cost: cost as u16,
                    terms: dictionary.terms(text),
                });
            }
        }
        Self {
            query: dictionary.terms(question),
            candidates,
        }
    }

    /// Only omitted pairs are eligible. Budget excludes framing. The caller
    /// must still tokenize the final request and drop the extract if too large.
    pub fn select(&self, omitted: usize, budget: u16) -> Vec<&str> {
        let eligible: Vec<_> = self
            .candidates
            .iter()
            .filter(|c| c.position < omitted && c.cost <= budget)
            .collect();
        let probe = recall::Probe {
            query: self.query.clone(),
            budget,
            candidates: eligible
                .iter()
                .map(|c| recall::Candidate {
                    cost: c.cost,
                    terms: c.terms.clone(),
                })
                .collect(),
        };
        match recall::select(probe) {
            recall::Selection::Recalled { indices } => {
                indices.iter().map(|&i| eligible[i].text.as_str()).collect()
            }
            _ => Vec::new(),
        }
    }
}

/// Compile an in-memory normalized conversation, independently of SQLite.
/// Enable recall only for plain chat, never for actions or attachments.
pub fn prepare(
    chat: &Value,
    branch: &str,
    question: &str,
    recall: bool,
) -> Result<Prepared, Error> {
    let selection = tree::selection(chat, branch)?;
    compile(chat, branch, question, recall, &selection)
}

pub(crate) fn compile(
    chat: &Value,
    branch: &str,
    question: &str,
    recall: bool,
    selection: &Selection,
) -> Result<Prepared, Error> {
    let Selection::Selected {
        path,
        start,
        quotes,
    } = selection
    else {
        return Err(Error::Invalid);
    };
    if question.encode_utf16().take(8001).count() > 8000 {
        return Err(Error::Limit);
    }
    let memory = (recall && path.len() > 1).then(|| Memory::collect(chat, path, question));
    let branches = chat["branches"].as_array().ok_or(Error::Invalid)?;
    let user = |owner: &str, text: &str, first: bool| -> Result<Message, Error> {
        let content = if first {
            let quote = branches
                .iter()
                .find(|b| b["id"] == owner && b["variant"] != true)
                .and_then(|b| b["quote"].as_str())
                .ok_or(Error::Invalid)?;
            format!("Цитата из беседы для уточнения: «{quote}»\n\n{text}")
        } else {
            text.to_owned()
        };
        Ok(Message {
            role: Role::User,
            content,
            images: None,
        })
    };
    let recent = &path[*start..];
    let mut messages = Vec::with_capacity(recent.len() * 2 + 1);
    for (i, &index) in recent.iter().enumerate() {
        let turn = &chat["turns"][index];
        let field = |key: &str| turn[key].as_str().ok_or(Error::Invalid);
        messages.push(user(field("branch")?, field("question")?, quotes[i])?);
        messages.push(Message {
            role: Role::Assistant,
            content: field("answer")?.to_owned(),
            images: None,
        });
    }
    messages.push(user(branch, question, quotes[recent.len()])?);
    Ok(Prepared { messages, memory })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn in_memory_compilation_handles_empty_forks_and_variants() {
        let chat = json!({"turns":[
            {"id":"a","branch":"root","question":"Первый","answer":"Ссылка"},
            {"id":"b","branch":"root","question":"sibling","answer":"sibling"}],
            "branches":[
                {"id":"f","parent":"root","at":"a","quote":"Ссылка"},
                {"id":"v","parent":"root","at":"a","quote":"Ссылка","variant":true}]});
        for (id, expected) in [
            ("f", "Цитата из беседы для уточнения: «Ссылка»\n\n继续"),
            ("v", "继续"),
        ] {
            let frame = prepare(&chat, id, "继续", true).unwrap();
            assert_eq!(frame.messages.len(), 3);
            assert_eq!(frame.messages[1].role, Role::Assistant);
            assert_eq!(frame.messages[2].content, expected);
            assert!(frame.memory.is_none());
            assert!(!serde_json::to_string(&frame).unwrap().contains("sibling"));
        }
        assert!(matches!(
            prepare(&chat, "unknown", "q", false),
            Err(Error::Branch)
        ));
        assert!(matches!(
            prepare(&chat, "root", &"🌿".repeat(4001), false),
            Err(Error::Limit)
        ));
    }

    #[test]
    fn match_normalized_words_but_quote_original_questions_only_after_eviction() {
        let turns = [
            " ＲＳ４８５ сигнал ",
            "Режим работы",
            "Режим работы ",
            "ignored",
            "password value",
            "auth token",
            "Путь /tmp",
            "line\nbreak",
            "123456",
            "不包含秘密",
            "x",
            "Последний",
        ]
        .iter()
        .enumerate()
        .map(|(i, text)| {
            json!({"id":i.to_string(),"branch":"root","question":text,
                "execution":{"mode":if i==3 {"agent"} else {"chat"}},"answer":"never in memory"})
        })
        .collect::<Vec<_>>();
        let chat = json!({"turns":turns, "branches":[]});
        let query = "Почему rs485?";
        assert!(
            prepare(&chat, "root", query, false)
                .unwrap()
                .memory
                .is_none()
        );
        let memory = prepare(&chat, "root", query, true).unwrap().memory.unwrap();
        assert_eq!(memory.query, vec![1]);
        assert_eq!(
            memory
                .candidates
                .iter()
                .map(|c| c.position)
                .collect::<Vec<_>>(),
            [0, 1, 9, 10, 11]
        );
        assert!(memory.select(0, 200).is_empty());
        assert!(memory.select(1, 1).is_empty());
        assert_eq!(memory.select(9, 200), ["ＲＳ４８５ сигнал", "Режим работы"]);
        assert!(
            !serde_json::to_string(&memory)
                .unwrap()
                .contains("never in memory")
        );
    }
}
