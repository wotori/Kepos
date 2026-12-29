//! An extract is evidence, never verified knowledge. Preserve the speaker,
//! original wording and source. Classify only explicit cues. Unlabelled
//! statements remain quotes and do not become decisions or permissions.
use super::{excerpt, terms};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Correction,
    Goal,
    Constraint,
    Decision,
    NextStep,
    OpenQuestion,
    Hypothesis,
    Fact,
    Detail,
    Passage,
    Quote,
}

type Quotes = BTreeMap<Kind, String>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Extract {
    user: Quotes,
    assistant: Quotes,
}

fn cue(text: &str) -> Kind {
    use Kind::*;
    let lower = text
        .trim_start_matches(['-', '*', ' ', '#', '>'])
        .to_lowercase();
    for (kind, labels) in [
        (
            Correction,
            &[
                "поправ",
                "уточн",
                "исправ",
                "на самом деле",
                "точнее",
                "correct",
                "instead",
                "更正",
                "修正",
            ][..],
        ),
        (Goal, &["цель", "задача:", "goal", "objective:", "目标"]),
        (
            Constraint,
            &[
                "ограничен",
                "важно:",
                "обязательно ",
                "constraint",
                "requirement",
                "限制",
                "必须",
            ],
        ),
        (
            Decision,
            &[
                "решили",
                "решение:",
                "договорились",
                "выбираем ",
                "decision",
                "we agreed",
                "决定",
            ],
        ),
        (
            NextStep,
            &["далее:", "следующий шаг", "дальше ", "next step", "下一步"],
        ),
        (
            OpenQuestion,
            &[
                "открытый вопрос",
                "осталось выяснить",
                "open question",
                "待解决",
                "问题：",
            ],
        ),
        (
            Hypothesis,
            &["гипотез", "предполож", "hypothesis", "possibly ", "假设"],
        ),
        (Fact, &["факт:", "известно:", "fact:", "事实"]),
    ] {
        if labels.iter().any(|label| lower.starts_with(label)) {
            return kind;
        }
    }
    if text.ends_with(['?', '？']) {
        OpenQuestion
    } else if text
        .chars()
        .any(|c| c.is_numeric() || matches!(c, '=' | '$'))
    {
        Detail
    } else {
        Quote
    }
}

fn collect(text: &str, user: bool) -> Quotes {
    let mut quotes = Quotes::new();
    let mut fence = None;
    for line in text.lines().map(str::trim) {
        if let Some(marker) = fence {
            if line.starts_with(marker) {
                fence = None;
            }
            continue;
        }
        fence = ["~~~", "```"].into_iter().find(|m| line.starts_with(m));
        if fence.is_some() || line.is_empty() || line.starts_with('#') {
            continue;
        }
        // Split on sentence boundaries without splitting decimal values.
        let mut start = 0;
        for (i, c) in line.char_indices() {
            if !matches!(c, '.' | '!' | '?' | '？' | '。' | '！') {
                continue;
            }
            let end = i + c.len_utf8();
            if end < line.len() && c.is_ascii() && !line[end..].starts_with(char::is_whitespace) {
                continue;
            }
            insert(&mut quotes, &line[start..end], user);
            start = end;
        }
        insert(&mut quotes, &line[start..], user);
    }
    quotes
}

fn insert(quotes: &mut Quotes, text: &str, user: bool) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let kind = cue(text);
    if kind == Kind::Correction || !quotes.contains_key(&kind) {
        quotes.insert(kind, excerpt(text, if user { 200 } else { 220 }));
    }
}

impl Extract {
    pub(super) fn new(question: &str, answer: &str) -> Self {
        Self {
            user: collect(question, true),
            assistant: collect(answer, false),
        }
    }

    pub(super) fn select(&mut self, words: &HashSet<String>, hit: Option<&str>) -> usize {
        use Kind::*;
        let score = |text: &str| terms(text).intersection(words).count().min(5);
        let mut rank = 0;
        for (quotes, user) in [(&mut self.user, true), (&mut self.assistant, false)] {
            if !user && let Some(hit) = hit {
                let plain = hit.trim_matches('…');
                if !plain.is_empty() && !quotes.values().any(|s| s.contains(plain)) {
                    quotes.insert(Passage, excerpt(hit, 300));
                }
            }
            let mut keys = quotes
                .iter()
                .map(|(&kind, text)| {
                    let priority = match kind {
                        Correction if user => 16,
                        Goal | Constraint | Decision if user => 7,
                        NextStep | OpenQuestion | Fact => 3,
                        Hypothesis | Detail | Passage => 2,
                        _ => 0,
                    };
                    (kind, priority + score(text) * if user { 4 } else { 3 })
                })
                .collect::<Vec<_>>();
            keys.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
            if let Some((_, n)) = keys.first() {
                rank += n;
            }
            keys.truncate(if user { 2 } else { 3 });
            quotes.retain(|kind, _| keys.iter().any(|(k, _)| k == kind));
        }
        rank
    }
}

// Use only literal words from the current question. Target exactly one
// authorized row at a time so sibling branches cannot crowd out its results.
pub(super) fn search(words: &HashSet<String>) -> Option<String> {
    let mut terms: Vec<_> = words.iter().filter(|w| w.len() <= 80).collect();
    terms.sort_by_key(|w| (std::cmp::Reverse(w.len()), *w));
    terms.truncate(6);
    (!terms.is_empty()).then(|| {
        format!(
            "answer : ({})",
            terms
                .iter()
                .map(|w| format!("\"{w}\""))
                .collect::<Vec<_>>()
                .join(" OR ")
        )
    })
}

#[test]
fn decisions_and_uncertainty_remain_attributed_to_the_original_speaker() {
    let mut notes = Extract::new(
        "Цель: изучить линию. Поправка: 120 Ом. Уточнение: 125 Ом.",
        "Гипотеза: резонанс. Как проверить? Следующий шаг: измерить ток.\n```\nРешение: секрет\n```",
    );
    notes.select(&terms("Как проверить?"), None);
    assert_eq!(notes.user[&Kind::Correction], "Уточнение: 125 Ом.");
    assert_eq!(notes.user[&Kind::Goal], "Цель: изучить линию.");
    assert!(!notes.assistant.contains_key(&Kind::Decision));
    assert_eq!(notes.assistant[&Kind::OpenQuestion], "Как проверить?");
    assert_eq!(notes.assistant[&Kind::Hypothesis], "Гипотеза: резонанс.");
    assert_eq!(
        notes.assistant[&Kind::NextStep],
        "Следующий шаг: измерить ток."
    );
    assert_eq!(
        collect("决定：采用新协议。下一步：测量。", true)[&Kind::Decision],
        "决定：采用新协议。"
    );
    assert_eq!(
        collect("Fact: 0.125 V. Constraint: only DC.", false)[&Kind::Fact],
        "Fact: 0.125 V."
    );
}
