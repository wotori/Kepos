//! Private working memory for a single authorized edit. Keep only accepted
//! substitutions and observed line ranges. The host can discard excerpts on
//! context pressure. Historical snippets never satisfy an editor anchor.

use crate::context::Window;
use serde::{Deserialize, Serialize};

const RECENT: usize = 3;
const WIDTH: usize = 48;
const PREFIX: usize = 16;

/// Additional completion conditions for a single authorized draft. The host
/// checks both literals against the current request. They never perform an
/// edit or constrain which skills the caller must use to reach the result.
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub old: String,
    pub new: String,
}

fn unique_line(source: &str, text: &str) -> Option<usize> {
    let mut hits = source.lines().enumerate().filter(|(_, s)| s.trim() == text);
    let first = hits.next()?.0;
    hits.next().is_none().then_some(first + 1)
}

pub(crate) fn validate(source: &str, targets: &[Target]) -> Option<usize> {
    if !(2..=4).contains(&targets.len()) {
        return None;
    }
    let mut seen = std::collections::BTreeSet::new();
    for pair in targets {
        for value in [&pair.old, &pair.new] {
            if value.trim() != value
                || value.chars().any(char::is_control)
                || !(3..=128).contains(&value.encode_utf16().count())
                || !seen.insert(value)
            {
                return None;
            }
        }
        unique_line(source, &pair.old)?;
        if source.lines().any(|s| s.trim() == pair.new) {
            return None;
        }
    }
    unique_line(source, &targets[0].old)
}

/// Recheck *all* targets on every revision, including after failed checks.
/// A comment or a substring of a different line cannot satisfy a target.
pub(crate) fn pending(source: &str, targets: &[Target]) -> Option<(Vec<usize>, Option<usize>)> {
    let mut missing = Vec::new();
    let mut focus = None;
    for (index, pair) in targets.iter().enumerate() {
        if source.lines().any(|s| s.trim() == pair.old) || unique_line(source, &pair.new).is_none()
        {
            missing.push(index);
            focus = focus.or_else(|| unique_line(source, &pair.old));
        }
    }
    (!missing.is_empty()).then_some((missing, focus))
}

#[derive(Clone, Debug, Serialize)]
pub struct Change {
    pub revision: u8,
    pub old: String,
    pub new: String,
    pub clipped: bool,
}

/// Positions refer to the revision at the time of each change. Only read
/// ranges from the current revision survive. A failed check is pinned even
/// while the agent reads other parts of the candidate or starts a new edit.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub changed_at_by_revision: Vec<usize>,
    pub recent: Vec<Change>,
    pub visited: Vec<[usize; 2]>,
    pub failed_revision: Option<u8>,
    pub steps_left: u8,
    pub repairs_left: u8,
}

#[derive(Default, Debug)]
pub(crate) struct History {
    pub lines: Vec<usize>,
    recent: Vec<Change>,
    visited: Vec<[usize; 2]>,
    pub failed_revision: Option<u8>,
}

impl History {
    pub fn record(&mut self, line: usize, old: &str, new: &str) {
        self.visited.clear();
        self.lines.push(line);
        // Keep the first difference even for a long anchor with shared
        // indentation or a common prefix containing multibyte characters.
        let common = old
            .chars()
            .zip(new.chars())
            .take_while(|(a, b)| a == b)
            .count();
        let start = common.saturating_sub(PREFIX);
        let excerpt = |s: &str| s.chars().skip(start).take(WIDTH).collect::<String>();
        let clipped =
            start > 0 || old.chars().nth(WIDTH).is_some() || new.chars().nth(WIDTH).is_some();
        if self.recent.len() == RECENT {
            self.recent.remove(0);
        }
        self.recent.push(Change {
            revision: self.lines.len() as u8,
            old: excerpt(old),
            new: excerpt(new),
            clipped,
        });
    }

    pub fn visit(&mut self, window: &Window) {
        let span = [window.start, window.end];
        self.visited.retain(|pair| *pair != span);
        self.visited.push(span);
        if self.visited.len() > RECENT {
            self.visited.remove(0);
        }
    }

    pub fn summary(&self, current: &Window, steps_left: u8, repairs_left: u8) -> Summary {
        Summary {
            changed_at_by_revision: self.lines.clone(),
            recent: self.recent.clone(),
            visited: self
                .visited
                .iter()
                .copied()
                .filter(|span| *span != [current.start, current.end])
                .collect(),
            failed_revision: self.failed_revision,
            steps_left,
            repairs_left,
        }
    }
}
