//! Validate an untrusted extraction against the exact excerpt shown to the model.
//! Offsets and limits are UTF-16 code units, shared by web, mobile and exports.
use serde::{Deserialize, Serialize, de::IgnoredAny};

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Idea {
    pub text: String,
    pub quote: String,
    pub start: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidIdeas;

#[derive(Deserialize)]
#[serde(untagged)]
enum Proposal {
    List(Vec<Row>),
    Object { ideas: Vec<Row> },
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Row {
    Candidate { text: String, quote: String },
    Other(IgnoredAny),
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

fn unfence(raw: &str) -> &str {
    let mut body = raw.trim_matches(space);
    if let Some(inner) = body.strip_prefix("```") {
        body = if inner
            .get(..4)
            .is_some_and(|s| s.eq_ignore_ascii_case("json"))
        {
            &inner[4..]
        } else {
            inner
        }
        .trim_start_matches(space);
    }
    body.strip_suffix("```")
        .map_or(body, |s| s.trim_end_matches(space))
}

/// Trim the answer at a Unicode scalar boundary within the model's input budget.
pub fn excerpt(answer: &str) -> &str {
    let mut units = 0;
    for (i, c) in answer.char_indices() {
        units += c.len_utf16();
        if units > 8000 {
            return &answer[..i];
        }
    }
    answer
}

/// A deliberate empty result is cacheable. A nonempty proposal without any
/// verifiable citation is an error and must leave the answer eligible for retry.
pub fn parse(raw: &str, answer: &str) -> Result<Vec<Idea>, InvalidIdeas> {
    if raw.encode_utf16().take(8193).count() > 8192 {
        return Err(InvalidIdeas);
    }
    let (Proposal::List(rows) | Proposal::Object { ideas: rows }) =
        serde_json::from_str(unfence(raw)).map_err(|_| InvalidIdeas)?;
    let source = excerpt(answer);
    let mut ideas: Vec<Idea> = Vec::with_capacity(3);
    for row in &rows {
        let Row::Candidate { text, quote } = row else {
            continue;
        };
        let text = text
            .split(space)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let quote = quote.trim_matches(space);
        if text.is_empty()
            || quote.is_empty()
            || text.encode_utf16().count() > 100
            || quote.encode_utf16().count() > 240
            || ideas
                .iter()
                .any(|other| other.text == text || other.quote == quote)
        {
            continue;
        }
        let Some(pos) = source.find(quote) else {
            continue;
        };
        ideas.push(Idea {
            text,
            quote: quote.to_owned(),
            start: source[..pos].encode_utf16().count(),
        });
        if ideas.len() == 3 {
            break;
        }
    }
    if !rows.is_empty() && ideas.is_empty() {
        return Err(InvalidIdeas);
    }
    ideas.sort_by_key(|idea| idea.start);
    Ok(ideas)
}
