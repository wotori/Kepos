//! Bounded views of one source snapshot. Text and outline are model input data.

use crate::edit::{EditError, read_range};

const FOCUS_LINES: usize = 80;
const FOCUS_UNITS: usize = 4_096;
const OUTLINE_UNITS: usize = 900;
pub(crate) const MAX_REDUCTIONS: u8 = 3;

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub struct Window {
    /// One-based, inclusive bounds of the verbatim text.
    pub start: usize,
    pub end: usize,
    /// Total number of lines in the snapshot.
    pub lines: usize,
    pub text: String,
    pub outline: String,
}

/// Contract an already visible slice around its anchor. Never reveal
/// new text or partial lines. The third reduction keeps only the anchor.
pub(crate) fn reduce(window: &Window, anchor: usize, level: u8) -> Window {
    let span = window.end - window.start + 1;
    let keep = if level == MAX_REDUCTIONS {
        1
    } else {
        span.div_ceil(2)
    };
    let start = anchor
        .saturating_sub(keep / 2)
        .clamp(window.start, window.end + 1 - keep);
    let text = window
        .text
        .split_inclusive('\n')
        .skip(start - window.start)
        .take(keep)
        .collect();
    let outline = if level == 1 && span > 1 {
        window
            .outline
            .split('\n')
            .take(3)
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    Window {
        start,
        end: start + keep - 1,
        lines: window.lines,
        text,
        outline,
    }
}

/// Show the requested lines verbatim, applying the editor's range limits.
pub fn range(source: &str, start: usize, end: usize) -> Result<Window, EditError> {
    let text = read_range(source, start, end)?;
    let lines = source.split_inclusive('\n').count();
    let end = end.min(lines);
    let outline = if start == 1 && end == lines {
        String::new()
    } else {
        outline(source, start, end)
    };
    Ok(Window {
        start,
        end,
        lines,
        text,
        outline,
    })
}

/// Prefer context on both sides of the target. Near a boundary or a long
/// neighboring line, spend any remaining budget on the other side.
pub fn focus(source: &str, at: usize) -> Result<Window, EditError> {
    let lines = source.split_inclusive('\n');
    let center = at.clamp(1, lines.clone().count().max(1));
    // Validate the snapshot before allocating per-line metadata. A long target
    // line may use the full read_range allowance, but must fit by itself.
    let target = read_range(source, center, center)?;
    let mut used = target.encode_utf16().count();
    let widths: Vec<_> = lines.map(|line| line.encode_utf16().count()).collect();
    let mut start = center;
    let mut end = center;
    while end - start + 1 < FOCUS_LINES && used < FOCUS_UNITS {
        let left = start > 1 && widths[start - 2] <= FOCUS_UNITS - used;
        let right = end < widths.len() && widths[end] <= FOCUS_UNITS - used;
        if left && (!right || center - start <= end - center) {
            start -= 1;
            used += widths[start - 1];
        } else if right {
            used += widths[end];
            end += 1;
        } else {
            break;
        }
    }
    range(source, start, end)
}

// Navigation hints only. Recognize likely declarations without parsing or
// executing any of the snapshot. Skip lines already visible in the window.
fn outline(source: &str, start: usize, end: usize) -> String {
    let mut result = String::new();
    let mut used = 0;
    for (number, line) in (1..).zip(source.lines()) {
        if (start..=end).contains(&number) {
            continue;
        }
        let mut words = line.split_whitespace().skip_while(|word| {
            matches!(*word, "export" | "default" | "async" | "pub" | "pub(crate)")
        });
        if !matches!(
            words.next(),
            Some(
                "def"
                    | "function"
                    | "class"
                    | "const"
                    | "interface"
                    | "type"
                    | "enum"
                    | "fn"
                    | "struct"
                    | "trait"
                    | "impl"
                    | "#"
                    | "##"
                    | "###"
                    | "####"
            )
        ) || words.next().is_none()
        {
            continue;
        }
        let label: String = line.trim().chars().take(80).collect();
        let separator = if result.is_empty() { "" } else { "\n" };
        let entry = format!("{separator}{number}: {label}");
        used += entry.encode_utf16().count();
        if used > OUTLINE_UNITS {
            break;
        }
        result.push_str(&entry);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn focus_clamps_to_both_ends_and_centers_the_middle() {
        let source = "x\r\n".repeat(200);
        let first = focus(&source, 0).unwrap();
        assert_eq!((first.start, first.end, first.lines), (1, 80, 200));
        assert_eq!(first.text, "x\r\n".repeat(80));
        let last = focus(&source, usize::MAX).unwrap();
        assert_eq!((last.start, last.end), (121, 200));
        let middle = focus(&source, 100).unwrap();
        assert_eq!((middle.start, middle.end), (60, 139));
        assert_eq!(focus("", 0), Err(EditError::InvalidRange));
    }

    #[test]
    fn explicit_ranges_keep_their_own_budget_and_report_actual_lines() {
        let source = "def начало():\r\n\nclass Конец:";
        let full = range(source, 1, 100).unwrap();
        assert_eq!((full.start, full.end, full.lines), (1, 3, 3));
        assert_eq!(full.text, source);
        assert!(full.outline.is_empty());
        assert_eq!(range(source, 0, 1), Err(EditError::InvalidRange));
        assert_eq!(range(source, 1, 161), Err(EditError::RangeTooLarge));
        let long = "🍃".repeat(30) + "\n";
        assert_eq!(range(&long.repeat(100), 1, 100).unwrap().end, 100);
    }

    #[test]
    fn focus_counts_utf16_and_never_skips_an_oversized_neighbor() {
        let source = "skip\n".to_string() + &"🍃".repeat(2_050) + "\na\n" + &"🍃".repeat(2_047);
        let window = focus(&source, 3).unwrap();
        assert_eq!((window.start, window.end), (3, 4));
        assert_eq!(window.text.encode_utf16().count(), FOCUS_UNITS);
        let single = focus(&source, 2).unwrap();
        assert_eq!((single.start, single.end), (2, 2));
        assert_eq!(single.text, "🍃".repeat(2_050) + "\n");
        let limit = "🍃".repeat(4_096);
        assert_eq!(focus(&limit, 1).unwrap().text, limit);
        assert_eq!(focus(&(limit + "x"), 1), Err(EditError::RangeTooLarge));
    }

    #[test]
    fn outline_uses_source_line_numbers_and_omits_visible_declarations() {
        let source = "class Начало:\r\n  async def first():\nplain text\nexport function last() {}";
        let window = range(source, 2, 2).unwrap();
        assert_eq!(window.text, "  async def first():\n");
        assert_eq!(
            window.outline,
            "1: class Начало:\n4: export function last() {}"
        );
        assert!(
            range(source, 3, 3)
                .unwrap()
                .outline
                .contains("2: async def first():")
        );
    }

    #[test]
    fn outline_stays_within_budget_for_non_bmp_names() {
        let source = format!("pub fn {}() {{}}\n", "🍃".repeat(90)).repeat(50);
        let window = range(&source, 1, 1).unwrap();
        assert!(window.outline.starts_with("2: pub fn 🍃"));
        assert!(window.outline.encode_utf16().count() <= OUTLINE_UNITS);
    }
}
