//! Single-use stdout comparisons for a completed sandbox run. Only the
//! verdict belongs in the workflow. Never reflect program text or use it
//! as a command, a diagnostic for the model, or a permission.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub expected: String,
    pub actual: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Verdict {
    OutputMatched {},
    OutputMismatch {},
    OutputInvalid {},
}

pub fn valid_expected(text: &str) -> bool {
    !text.is_empty()
        && text.encode_utf16().count() <= 256
        && text == text.trim()
        && !text.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}')
        })
}

/// Exact UTF-8 comparison. Ignore at most one final LF or CRLF. Extra
/// lines, decorations and whitespace change the result.
pub fn compare(sample: Sample) -> Verdict {
    if !valid_expected(&sample.expected) || sample.actual.len() > 4096 {
        return Verdict::OutputInvalid {};
    }
    let text = sample
        .actual
        .strip_suffix("\r\n")
        .or_else(|| sample.actual.strip_suffix('\n'))
        .unwrap_or(&sample.actual);
    if text == sample.expected {
        Verdict::OutputMatched {}
    } else {
        Verdict::OutputMismatch {}
    }
}
