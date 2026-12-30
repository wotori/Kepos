//! Compact, session-only memory for stateless clients, including the terminal
//! which may spawn a fresh host for every card. Only the proposed question
//! goes into a prompt. Fingerprints stay outside the model's context.
use super::{Card, live::plain};
use base64::{Engine, engine::general_purpose::STANDARD_NO_PAD as BASE64};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const RECORD: usize = 12;
const WINDOW: usize = 128;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trail {
    seen: String,
    topic: String,
    question: String,
}

pub(super) fn key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .map(|c| if c == 'ё' { 'е' } else { c })
        .collect()
}

// The third key catches simple reordering and inflection changes. Keep
// numbers, names and short negations to avoid merging distinct claims.
fn fingerprints(title: &str, body: &str) -> [u8; RECORD] {
    let mut keys = [0; RECORD];
    let mut words: Vec<String> = body
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(|w| key(w).chars().take(6).collect())
        .collect();
    words.sort_unstable();
    for (slot, text) in keys
        .chunks_exact_mut(4)
        .zip([key(title), key(body), words.join(" ")])
    {
        slot.copy_from_slice(&Sha256::digest(text.as_bytes())[..4]);
    }
    keys
}

impl Trail {
    fn bytes(&self) -> Option<Vec<u8>> {
        if self.seen.len() > WINDOW * RECORD / 3 * 4 {
            return None;
        }
        let bytes = BASE64.decode(&self.seen).ok()?;
        (bytes.len() % RECORD == 0).then_some(bytes)
    }

    pub(super) fn valid(&self) -> bool {
        self.bytes().is_some()
            && (self.topic.is_empty() || plain(&self.topic, 80))
            && (self.question.is_empty()
                || plain(&self.question, 120) && self.question.ends_with('?'))
    }

    pub(super) fn question(&self, topic: &str) -> Option<&str> {
        (self.topic == topic && !self.question.is_empty()).then_some(self.question.as_str())
    }

    pub(super) fn advance(&self, card: &Card, topic: String, question: &str) -> Option<Self> {
        let mut bytes = self.bytes()?;
        let keys = fingerprints(&card.title, &card.body);
        if bytes.chunks_exact(RECORD).any(|row| {
            row.chunks_exact(4)
                .zip(keys.chunks_exact(4))
                .any(|(a, b)| a == b)
        }) {
            return None;
        }
        if bytes.len() == WINDOW * RECORD {
            bytes.drain(..RECORD);
        }
        bytes.extend(keys);
        let q = question.trim();
        let question = if plain(q, 120) && q.ends_with('?') && q != self.question {
            q.to_owned()
        } else {
            String::new()
        };
        Some(Self {
            seen: BASE64.encode(bytes),
            topic,
            question,
        })
    }
}
