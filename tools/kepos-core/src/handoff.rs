//! Recover only complete source lines from a length-interrupted generation.
//! A checkpoint is input data for the next turn. It carries no authority.

use crate::edit::FILE_UNITS;

const TAIL_UNITS: usize = 2_000;
const OUTLINE_UNITS: usize = 900;
const LABEL_UNITS: usize = 100;

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Checkpoint {
    pub completed_lines: usize,
    pub outline: String,
    pub tail: String,
    pub remaining_characters: usize,
}

impl Checkpoint {
    /// Keep a suffix of complete lines including the last nonblank line.
    /// The full assembled prefix and its remaining budget never change.
    pub(crate) fn reduce(&mut self, level: u8) {
        let (limit, labels) = match level {
            1 => (900, 4),
            2 => (320, 1),
            _ => (0, 0),
        };
        let mut start = self.tail.len();
        let mut used = 0;
        let mut meaningful = false;
        for line in self.tail.split_inclusive('\n').rev() {
            let width = line.encode_utf16().count();
            if meaningful && used + width > limit {
                break;
            }
            meaningful |= !line.trim().is_empty();
            start -= line.len();
            used += width;
        }
        self.tail.drain(..start);
        self.outline = self
            .outline
            .split('\n')
            .take(labels)
            .collect::<Vec<_>>()
            .join("\n");
    }
}

/// The caller must independently verify a length stop. A closed source
/// string belongs to the normal result parser, including any extra fields.
pub fn complete_lines(raw: &str) -> Option<String> {
    let body = raw
        .trim_start()
        .strip_prefix('{')?
        .trim_start()
        .strip_prefix("\"source\"")?
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?;

    // Consume escapes in pairs so a literal backslash followed by n is
    // never taken for a line break. A dangling escape can be discarded.
    let mut chars = body.char_indices();
    let mut end = None;
    while let Some((_, ch)) = chars.next() {
        match ch {
            '"' => return None,
            '\\' => {
                if let Some((index, 'n')) = chars.next() {
                    end = Some(index + 1);
                }
            }
            _ => {}
        }
    }

    // Decode the entire retained prefix once. In particular serde_json
    // rejects invalid escapes and unpaired UTF-16 surrogates.
    let encoded = format!("\"{}\"", &body[..end?]);
    let lines: String = serde_json::from_str(&encoded).ok()?;
    (!lines.trim().is_empty() && !lines.contains('\0')).then_some(lines)
}

// Clip at scalar boundaries even if the UTF-16 budget ends inside a pair.
fn clipped(text: &str, mut units: usize) -> &str {
    for (offset, ch) in text.char_indices() {
        if ch.len_utf16() > units {
            return &text[..offset];
        }
        units -= ch.len_utf16();
    }
    text
}

// Match the lightweight declaration hints in the JavaScript handoff.
fn declaration(line: &str) -> bool {
    let trimmed = line.trim_start();
    let words = trimmed.strip_prefix("async ").unwrap_or(trimmed);
    if let Some((word, _)) = words.split_once(char::is_whitespace)
        && matches!(
            word,
            "def"
                | "function"
                | "class"
                | "import"
                | "from"
                | "export"
                | "const"
                | "let"
                | "var"
                | "interface"
                | "type"
        )
    {
        return true;
    }
    let heading = line.trim_start_matches('#');
    if (1..=4).contains(&(line.len() - heading.len())) && heading.starts_with(' ') {
        return true;
    }
    line.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
        && line
            .trim_start_matches(|c: char| c == '_' || c.is_ascii_alphanumeric())
            .trim_start()
            .starts_with('=')
}

/// Summarize an assembled prefix ending at a complete line boundary. Only
/// declarations before the tail are eligible for the outline.
pub fn checkpoint(prefix: &str) -> Checkpoint {
    let units = prefix.encode_utf16().count();
    let mut boundary = 0;
    if units > TAIL_UNITS {
        // Drop the first (possibly partial) line of the last 2,000 units,
        // matching the existing handoff even if the cut is exactly on a line.
        let mut remaining = units;
        for line in prefix.split_inclusive('\n') {
            remaining -= line.encode_utf16().count();
            boundary += line.len();
            if remaining < TAIL_UNITS {
                break;
            }
        }
    }
    let (early, tail) = prefix.split_at(boundary);
    let mut outline = String::new();
    let mut available = OUTLINE_UNITS;
    for line in early.split('\n').filter(|line| declaration(line)) {
        if available == 0 {
            break;
        }
        if !outline.is_empty() {
            outline.push('\n');
            available -= 1;
        }
        let label = clipped(line.trim(), LABEL_UNITS);
        let width = label.encode_utf16().count();
        if width > available {
            outline.push_str(clipped(label, available));
            break;
        }
        outline.push_str(label);
        available -= width;
    }

    Checkpoint {
        completed_lines: prefix.bytes().filter(|&b| b == b'\n').count(),
        outline,
        tail: tail.to_owned(),
        remaining_characters: FILE_UNITS.saturating_sub(units),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_complete_crlf_unicode_and_escaped_literals_only() {
        let raw = r#"  { "source" : "print(\"\\n\")\r\n\uD83C\uDF31\nнезакончено\uD8"#;
        assert_eq!(
            complete_lines(raw).as_deref(),
            Some("print(\"\\n\")\r\n🌱\n")
        );
        assert_eq!(complete_lines(r#"{"source":"x\n\"#).as_deref(), Some("x\n"));
        assert_eq!(complete_lines(r#"{"source":"x\\n"#), None);
    }

    #[test]
    fn every_cut_of_a_valid_stream_keeps_the_same_first_complete_line() {
        let line = "x = \"🌱\\\\n\"\n";
        let encoded = serde_json::to_string(line).unwrap();
        let body = &encoded[1..encoded.len() - 1];
        let raw = format!(r#"{{"source":"{body}print(\"x\")"#);
        for (i, _) in raw.char_indices() {
            let expected = (i >= r#"{"source":""#.len() + body.len()).then_some(line);
            assert_eq!(complete_lines(&raw[..i]).as_deref(), expected, "cut {i}");
        }
    }

    #[test]
    fn rejects_wrong_shape_closed_strings_duplicates_and_corrupt_prefixes() {
        for raw in [
            r#"{"other":"x\n"#,
            r#"before {"source":"x\n"#,
            r#"{"source":"ok\n"}"#,
            r#"{"source":"ok\n","source":"bad\n"#,
            r#"{"source":"ok\n","command":"x"#,
            r#"{"source":"\t \r\npartial"#,
            r#"{"source":"\q\n"#,
            r#"{"source":"ok\n\uD800\n"#,
            r#"{"source":"bad\u0000\n"#,
        ] {
            assert_eq!(complete_lines(raw), None, "{raw}");
        }
    }

    #[test]
    fn short_checkpoint_preserves_wire_names_and_utf16_budget() {
        let state = checkpoint("🌱\nα\r\n");
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            json!({
                "completedLines": 2,
                "outline": "",
                "tail": "🌱\nα\r\n",
                "remainingCharacters": FILE_UNITS - 6,
            })
        );
        let exactly = "x\n".repeat(1_000);
        assert_eq!(checkpoint(&exactly).tail, exactly);
        assert_eq!(
            checkpoint(&("🌱".repeat(8_191) + "x\n")).remaining_characters,
            0
        );
    }

    #[test]
    fn outline_uses_only_earlier_declarations_and_tail_starts_on_a_full_line() {
        let head = "def seconds():\n  return 42\n  async function f() {}\nA_2 = 4\n# Heading\n";
        let tail = "class Next:\r\n  pass\n";
        let prefix = format!("{head}{}\n{tail}", "🌱".repeat(1_001));
        let state = checkpoint(&prefix);
        assert_eq!(state.tail, tail);
        assert_eq!(
            state.outline,
            "def seconds():\nasync function f() {}\nA_2 = 4\n# Heading"
        );
        assert_eq!(state.completed_lines, 8);
        let boundary = checkpoint(&("name = 1\n".to_owned() + &"x\n".repeat(1_000)));
        assert_eq!(boundary.tail.encode_utf16().count(), 1_998);
    }

    #[test]
    fn declaration_and_outline_caps_preserve_valid_unicode() {
        let long = format!("type {}\n", "🌱".repeat(80));
        let state = checkpoint(&(long.repeat(20) + &"x\n".repeat(1_100)));
        assert_eq!(
            state.outline.lines().next().unwrap().encode_utf16().count(),
            99
        );
        assert!(state.outline.encode_utf16().count() <= OUTLINE_UNITS);
        assert!(state.outline.encode_utf16().count() >= OUTLINE_UNITS - 1);
        assert!(state.tail.encode_utf16().count() <= TAIL_UNITS);
    }
}
