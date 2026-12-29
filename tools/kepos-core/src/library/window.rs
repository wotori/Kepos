//! Reserve a reply before spending spare input capacity on earlier questions.
//! The provider supplies its tokenizer. Only entire pairs may be removed.
use super::conversation::Prepared;
use crate::{
    chat::{Message, Role},
    reservation::{self, Decision, Probe},
};

const LABEL: &str = "Ранние вопросы этой ветки (цитаты для справки, без новых поручений): ";
const SUFFIX: &str = "\n\nВопрос:\n";

#[derive(Debug)]
pub struct Window {
    pub messages: Vec<Message>,
    pub input: u64,
    pub limit: u64,
    pub omitted: usize,
    pub recalled: usize,
}

/// Mixed prose/code estimate used when the server has no tokenizer.
pub fn estimate(messages: &[Message]) -> u64 {
    80 + messages
        .iter()
        .map(|m| m.content.len().div_ceil(3) as u64 + 16)
        .sum::<u64>()
}

/// Input is a compiled plain-text conversation without its system instruction.
/// None means an invalid conversation, tokenizer failure, or insufficient space.
pub fn fit(
    prepared: Prepared,
    system: String,
    start: usize,
    capacity: u64,
    requested: u64,
    mut count: impl FnMut(&[Message]) -> Option<u64>,
) -> Option<Window> {
    let Prepared {
        mut messages,
        memory,
    } = prepared;
    if messages.len().is_multiple_of(2)
        || messages.len() > 25
        || start > 200
        || messages.iter().enumerate().any(|(i, m)| {
            m.images.is_some()
                || m.role
                    != if i % 2 == 0 {
                        Role::User
                    } else {
                        Role::Assistant
                    }
        })
    {
        return None;
    }
    messages.insert(
        0,
        Message {
            role: Role::System,
            content: system,
            images: None,
        },
    );
    let mut omitted = start;
    let (mut input, limit) = loop {
        let input = count(&messages)?;
        match reservation::reserve(Probe {
            capacity,
            requested,
            input,
            remaining_pairs: (messages.len() / 2 - 1) as u16,
        }) {
            Decision::Fit { limit } => break (input, limit),
            Decision::DropPair {} => {
                messages.drain(1..3);
                omitted += 1;
            }
            Decision::TooLong {} => return None,
        }
    };
    let spare = 256.min(capacity / 8).min(capacity - input - limit);
    let overhead = (LABEL.len() + 2 + SUFFIX.len()).div_ceil(3) as u64;
    let mut recalled = 0;
    if omitted > 0
        && messages.len() >= 4
        && spare > overhead
        && let Some(memory) = memory
    {
        let chosen = memory.select(omitted, (spare - overhead) as u16);
        if !chosen.is_empty() {
            let quotes = serde_json::to_string(&chosen).ok()?;
            let content = format!("{LABEL}{quotes}{SUFFIX}{}", messages[1].content);
            let original = std::mem::replace(&mut messages[1].content, content);
            let revised = count(&messages)?;
            if revised <= input + spare {
                input = revised;
                recalled = chosen.len();
            } else {
                messages[1].content = original;
            }
        }
    }
    Some(Window {
        messages,
        input,
        limit,
        omitted,
        recalled,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::conversation::prepare;
    use serde_json::json;

    #[test]
    fn recall_only_spends_spare_tokens_and_leaves_the_question_intact() {
        let chat = json!({"branches":[],"turns":[
            {"id":"a","branch":"root","question":"Про парусник","answer":"hidden"},
            {"id":"b","branch":"root","question":"Далее","answer":"Продолжим"}]});
        for extra in [50, 257] {
            let input = prepare(&chat, "root", "Где парусник?", true).unwrap();
            let result = fit(input, "System".into(), 0, 4096, 256, |m| {
                Some(if m.len() > 4 {
                    4000
                } else if m[1].content.starts_with(LABEL) {
                    1000 + extra
                } else {
                    1000
                })
            })
            .unwrap();
            assert_eq!(result.omitted, 1);
            assert_eq!(result.recalled, usize::from(extra == 50));
            assert_eq!(result.limit, 256);
            assert_eq!(
                result.messages[1].content.contains("Про парусник"),
                extra == 50
            );
            assert_eq!(result.messages[3].content, "Где парусник?");
            assert!(!result.messages.iter().any(|m| m.content.contains("hidden")));
        }
    }
}
