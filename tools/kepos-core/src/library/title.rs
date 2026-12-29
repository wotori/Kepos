//! Immediate titles used before a model is available. The old browser and
//! imported trees measure lengths in UTF-16 code units, including quote cuts.
use super::RULES;
use regex::Regex;
use std::sync::LazyLock;

fn words(text: &str) -> Vec<&str> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+(?:[./_-][\p{L}\p{N}]+)*(?:\+\+|#)?").unwrap());
    WORD.find_iter(text)
        .map(|w| w.as_str())
        .filter(|s| s.encode_utf16().count() <= 32 && !RULES.filler.contains(&s.to_lowercase()))
        .collect()
}

fn technical(word: &str) -> bool {
    word.bytes().any(|b| b.is_ascii_alphabetic())
        && word
            .bytes()
            .any(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn upper(s: &str) -> String {
    // JS charAt(0) cannot uppercase just the first half of a surrogate pair.
    match s.chars().next() {
        Some(c) if c.len_utf16() == 1 => c.to_uppercase().collect::<String>() + &s[c.len_utf8()..],
        _ => s.to_owned(),
    }
}

pub fn short_title(question: &str, quote: &str, parent: &str) -> String {
    static COMPARISON: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)отлич|разниц|сравн|versus|compare|difference").unwrap());
    static RUSSIAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)[а-яё]").unwrap());
    let mut terms = words(question.split(['?', '!', '\n']).next().unwrap_or_default());
    if terms.is_empty() {
        terms = words(question);
    }
    let context = words(quote)
        .into_iter()
        .chain(words(parent))
        .collect::<Vec<_>>();
    let topic = context
        .iter()
        .copied()
        .find(|word| technical(word))
        .or_else(|| context.first().copied());
    if COMPARISON.is_match(question) {
        let mut subjects: Vec<_> = terms.iter().copied().filter(|s| technical(s)).collect();
        if let Some(extra) = topic
            && subjects.len() == 1
            && subjects[0] != extra
        {
            subjects.push(extra);
        }
        if subjects.len() == 2 {
            return subjects.join(if RUSSIAN.is_match(question) {
                " и "
            } else {
                " vs "
            });
        }
    }
    if let Some(topic) = topic {
        let Some(first) = terms.first() else {
            let prefix = if RUSSIAN.is_match(question) {
                "Подробнее про "
            } else {
                "About "
            };
            return format!("{prefix}{topic}");
        };
        if matches!(
            first.to_lowercase().as_str(),
            "аналоги" | "альтернативы" | "замены"
        ) && terms.get(1).is_none_or(|s| {
            matches!(
                s.to_lowercase().as_str(),
                "протокола" | "модели" | "технологии" | "системы"
            )
        }) {
            return format!("{} {topic}", upper(first));
        }
        if terms.len() == 1 && *first != topic {
            terms.push(topic);
        }
    }
    match terms.as_slice() {
        [] => "Новая беседа".into(),
        [word] => {
            let lower = question.to_lowercase();
            if lower.contains("как работает") || lower.contains("как устроен")
            {
                format!("Устройство {word}")
            } else if lower.contains("что такое") {
                format!("Основы {word}")
            } else {
                upper(word)
            }
        }
        _ => {
            terms.truncate(3);
            if terms.join(" ").encode_utf16().count() > 48 {
                terms.truncate(2);
            }
            upper(&terms.join(" "))
        }
    }
}

pub(super) fn legacy_title(
    title: &str,
    quote: &str,
    first: Option<&str>,
    parent: &str,
) -> Option<String> {
    static QUESTION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(\?$|^(?:а )?(?:как|какие|чем|почему|зачем|что|how|what|why) )").unwrap()
    });
    let copied = title.encode_utf16().eq(quote.encode_utf16().take(60));
    let source = if copied {
        first.filter(|s| !s.is_empty()).unwrap_or(quote)
    } else if title.split_whitespace().count() > 3 && QUESTION.is_match(title) {
        title
    } else {
        return None;
    };
    Some(short_title(source, quote, parent))
}
