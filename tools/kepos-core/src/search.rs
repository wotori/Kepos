//! Literal, read-only search within one authorized draft. No paths, regular
//! expressions or model calls. The returned context is suitable for exact edits.

use crate::context::{Window, focus};
use crate::edit::{EditError, checked_units};

pub(crate) const QUERY_UNITS: usize = 256;

/// Find the first case-sensitive match at or after the one-based start line.
/// Zero is an alias for the first line. The window can include preceding context,
/// but never truncates the matching line, even when it contains non-BMP text.
pub fn find_text(source: &str, needle: &str, start: usize) -> Result<Window, EditError> {
    focus(source, find_line(source, needle, start)?)
}

pub(crate) fn find_line(source: &str, needle: &str, start: usize) -> Result<usize, EditError> {
    if needle.is_empty()
        || needle.encode_utf16().take(QUERY_UNITS + 1).count() > QUERY_UNITS
        || needle.contains(['\r', '\n', '\0'])
    {
        return Err(EditError::InvalidRange);
    }
    // Bound the search even when no match reaches the editor's range checks.
    checked_units(source)?;

    let offset = start.saturating_sub(1);
    let mut lines = source.split_inclusive('\n').skip(offset).peekable();
    lines.peek().ok_or(EditError::InvalidRange)?;
    let relative = lines
        .position(|line| line.contains(needle))
        .ok_or(EditError::NotFound)?;
    Ok(offset + relative + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::FILE_UNITS;

    #[test]
    fn start_is_inclusive_and_focus_preserves_crlf_and_unicode() {
        let line = "  ключ[🌱] = 1\r\n";
        let source = format!("{line}{}{line}{}", "a\r\n".repeat(98), "b\n".repeat(100));
        for start in [0, 1] {
            assert_eq!(find_text(&source, "[🌱]", start), focus(&source, 1));
        }
        for start in [2, 100] {
            let window = find_text(&source, "ключ[🌱]", start).unwrap();
            assert_eq!(window, focus(&source, 100).unwrap());
            assert!(window.text.contains(line));
            assert_eq!(window.end - window.start + 1, 80);
        }
        assert_eq!(find_text(&source, "ключ", 101), Err(EditError::NotFound));
    }

    #[test]
    fn queries_are_literal_single_lines_without_normalization() {
        assert!(find_text("a   b", "   ", 1).is_ok());
        for needle in ["Ключ", ".*", "ё", "abc"] {
            assert_eq!(
                find_text("ключ е\u{308} ab\nc", needle, 1),
                Err(EditError::NotFound)
            );
        }
        for needle in ["", "a\rb", "a\nb", "\r\n", "\0"] {
            assert_eq!(find_text("abc", needle, 0), Err(EditError::InvalidRange));
        }
        let query = "🌱".repeat(128);
        assert!(find_text(&query, &query, 1).is_ok());
        assert_eq!(
            find_text("abc", &(query + "a"), 1),
            Err(EditError::InvalidRange)
        );
    }

    #[test]
    fn invalid_start_and_invalid_drafts_are_distinct_from_a_miss() {
        for (source, start) in [("", 0), ("a\n", 2), ("a\nb", 3), ("a", usize::MAX)] {
            assert_eq!(find_text(source, "x", start), Err(EditError::InvalidRange));
        }
        assert_eq!(find_text("\n", "x", 1), Err(EditError::NotFound));
        assert_eq!(find_text("a\0", "x", 1), Err(EditError::InvalidText));
        assert_eq!(
            find_text(&"a".repeat(FILE_UNITS + 1), "x", 1),
            Err(EditError::FileTooLarge)
        );
    }

    #[test]
    fn only_the_first_matching_line_must_fit_the_read_budget() {
        let at_limit = "🌱".repeat(4_095) + "\r\n";
        assert_eq!(find_text(&at_limit, "🌱", 1).unwrap().text, at_limit);
        let source = format!("x{at_limit}🌱 next");
        assert_eq!(find_text(&source, "🌱", 1), Err(EditError::RangeTooLarge));
        for (query, start) in [("🌱", 2), ("next", 1)] {
            let window = find_text(&source, query, start).unwrap();
            assert_eq!((window.start, window.end), (2, 2));
            assert_eq!(window.text, "🌱 next");
        }
    }
}
