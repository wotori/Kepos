//! Pure operations on a single, already authorized text snapshot.
//! The host owns file identity, version checks, verification and publication.

// Keep file sizes compatible with String.length in Kepos' JavaScript workspace.
pub(crate) const FILE_UNITS: usize = 16_384;
pub(crate) const RANGE_UNITS: usize = 8_192;
pub(crate) const RANGE_LINES: usize = 160;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditError {
    InvalidText,
    FileTooLarge,
    InvalidRange,
    RangeTooLarge,
    EmptyMatch,
    NoChange,
    NotFound,
    AmbiguousMatch,
}

impl EditError {
    /// Stable error codes. Source text stays out of diagnostic messages.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidText => "invalid_text",
            Self::FileTooLarge => "file_too_large",
            Self::InvalidRange => "invalid_range",
            Self::RangeTooLarge => "range_too_large",
            Self::EmptyMatch => "empty_match",
            Self::NoChange => "no_change",
            Self::NotFound => "not_found",
            Self::AmbiguousMatch => "ambiguous_match",
        }
    }
}

pub(crate) fn checked_units(text: &str) -> Result<usize, EditError> {
    let units = text.encode_utf16().take(FILE_UNITS + 1).count();
    if units > FILE_UNITS {
        return Err(EditError::FileTooLarge);
    }
    if text.contains('\0') {
        return Err(EditError::InvalidText);
    }
    Ok(units)
}

/// Read a one-based inclusive range, preserving each LF or CRLF verbatim.
/// The end can extend past EOF. A final newline does not create an extra line.
pub fn read_range(source: &str, start: usize, end: usize) -> Result<String, EditError> {
    if start == 0 || end < start {
        return Err(EditError::InvalidRange);
    }
    if end - start >= RANGE_LINES {
        return Err(EditError::RangeTooLarge);
    }
    checked_units(source)?;
    let fragment: String = source
        .split_inclusive('\n')
        .skip(start - 1)
        .take(end - start + 1)
        .collect();
    if fragment.is_empty() {
        return Err(EditError::InvalidRange);
    }
    if fragment.encode_utf16().count() > RANGE_UNITS {
        return Err(EditError::RangeTooLarge);
    }
    Ok(fragment)
}

/// Return an edited snapshot only when the exact, nonempty anchor is unique.
/// An empty replacement deletes the matching fragment.
pub fn replace_exact(source: &str, old: &str, new: &str) -> Result<String, EditError> {
    let source_units = checked_units(source)?;
    let old_units = checked_units(old)?;
    let new_units = checked_units(new)?;
    if old.is_empty() {
        return Err(EditError::EmptyMatch);
    }
    if old == new {
        return Err(EditError::NoChange);
    }
    let offset = source.find(old).ok_or(EditError::NotFound)?;
    // Comparing first and last catches overlaps (e.g. "aa" in "aaa").
    if source.rfind(old) != Some(offset) {
        return Err(EditError::AmbiguousMatch);
    }
    if source_units - old_units + new_units > FILE_UNITS {
        return Err(EditError::FileTooLarge);
    }
    let mut result = source.to_owned();
    result.replace_range(offset..offset + old.len(), new);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_preserve_line_endings_and_allow_short_files() {
        let text = "один\r\n\nтри\r\nчетыре";
        assert_eq!(read_range(text, 1, 1).unwrap(), "один\r\n");
        assert_eq!(read_range(text, 2, 3).unwrap(), "\nтри\r\n");
        assert_eq!(read_range(text, 4, 10).unwrap(), "четыре");
        assert_eq!(read_range(text, 1, 160).unwrap(), text);
        assert_eq!(read_range("\n", 1, 1).unwrap(), "\n");
        assert_eq!(read_range("\n", 2, 2), Err(EditError::InvalidRange));
    }

    #[test]
    fn invalid_or_unbounded_ranges_fail_without_index_overflow() {
        for (start, end) in [(0, 1), (2, 1), (3, 5), (usize::MAX, usize::MAX)] {
            assert_eq!(read_range("a\nb", start, end), Err(EditError::InvalidRange));
        }
        assert_eq!(read_range("", 1, 1), Err(EditError::InvalidRange));
        assert_eq!(
            read_range("x", 1, usize::MAX),
            Err(EditError::RangeTooLarge)
        );
        assert_eq!(read_range("x", 1, 161), Err(EditError::RangeTooLarge));
    }

    #[test]
    fn range_budget_counts_utf16_units_including_line_breaks() {
        let line = "🌱".repeat(4_095) + "\r\n";
        let text = line.clone() + "x";
        assert_eq!(read_range(&text, 1, 1).unwrap(), line);
        assert_eq!(read_range(&text, 1, 2), Err(EditError::RangeTooLarge));
    }

    #[test]
    fn a_read_fragment_is_a_literal_anchor_for_editing() {
        let source = "заголовок\n\tα\r\n🌱\nконец";
        let anchor = read_range(source, 2, 3).unwrap();
        assert_eq!(
            replace_exact(source, &anchor, "$1\\β\r\n").unwrap(),
            "заголовок\n$1\\β\r\nконец"
        );
        assert_eq!(
            replace_exact(source, &anchor, "").unwrap(),
            "заголовок\nконец"
        );
        assert_eq!(replace_exact(source, "α\n", "β"), Err(EditError::NotFound));
    }

    #[test]
    fn rejects_missing_ambiguous_or_noop_edits() {
        for (text, anchor) in [("abc abc", "abc"), ("aaa", "aa"), ("🌱🌱🌱", "🌱🌱")] {
            let err = replace_exact(text, anchor, "x").unwrap_err();
            assert_eq!(err, EditError::AmbiguousMatch);
            assert_eq!(err.code(), "ambiguous_match");
        }
        assert_eq!(replace_exact("abc", "A", "B"), Err(EditError::NotFound));
        assert_eq!(replace_exact("abc", "", "a"), Err(EditError::EmptyMatch));
        assert_eq!(replace_exact("abc", "a", "a"), Err(EditError::NoChange));
    }

    #[test]
    fn file_budget_covers_input_and_edited_output() {
        let full = "🌱".repeat(8_191) + "ab";
        assert_eq!(
            replace_exact(&full, "ab", "😀").unwrap(),
            "🌱".repeat(8_191) + "😀"
        );
        assert_eq!(
            replace_exact(&full, "b", "😀"),
            Err(EditError::FileTooLarge)
        );
        let oversized = full + "c";
        assert_eq!(
            replace_exact(&oversized, "c", ""),
            Err(EditError::FileTooLarge)
        );
        assert_eq!(read_range(&oversized, 1, 1), Err(EditError::FileTooLarge));
    }

    #[test]
    fn rejects_nul_even_outside_requested_lines() {
        assert_eq!(read_range("a\n\0", 1, 1), Err(EditError::InvalidText));
        assert_eq!(replace_exact("a\0", "a", "b"), Err(EditError::InvalidText));
        assert_eq!(replace_exact("a", "\0", "b"), Err(EditError::InvalidText));
        assert_eq!(replace_exact("a", "a", "\0"), Err(EditError::InvalidText));
    }
}
