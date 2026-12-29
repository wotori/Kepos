//! Evidence for one revision of one authorized draft. The host keeps the
//! original user text. Goals identify ordered UTF-16 spans of that request
//! and optional identifier hints. A reviewer can point at a change or report
//! missing evidence. Neither planning nor assessment can perform an edit.

use crate::edit::checked_units;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_GOALS: usize = 4;
const MAX_CHANGES: usize = 16;
const MAX_EVIDENCE: usize = 4096;

pub fn planner() -> Value {
    json!({
        "instruction":include_str!("../prompts/plan-v1.txt").trim_end(),
        "limit":384,
        "properties":{"goals":{"type":"array","minItems":1,"maxItems":MAX_GOALS,
            "items":{"type":"object","additionalProperties":false,"required":["quote","symbol"],
                "properties":{"quote":{"type":"string","maxLength":240},"symbol":{"type":"string","maxLength":64}}}}}
    })
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Goal {
    pub start: usize,
    pub end: usize,
    pub symbol: String,
}

#[derive(Debug, Serialize)]
pub struct Change {
    pub id: usize,
    pub original_line: usize,
    pub line: usize,
    pub context: String,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Serialize)]
pub struct Assessment {
    pub instruction: &'static str,
    pub changes: Vec<Change>,
    pub properties: Value,
    pub limit: u16,
}

fn identifier(c: char) -> bool {
    c == '_' || c.is_alphanumeric()
}

// Recognize only unambiguous definitions. An ambiguous symbol is a hint,
// never a reason to operate on an unrelated line or grant a new tool.
fn definition(source: &str, name: &str) -> Option<(usize, usize)> {
    if name.is_empty() {
        return None;
    }
    let lines: Vec<_> = source.lines().collect();
    let mut found = None;
    for (index, line) in lines.iter().enumerate() {
        let text = line.trim_start();
        let assignment = ["", "let ", "const ", "var "].iter().any(|prefix| {
            text.strip_prefix(prefix)
                .and_then(|s| s.strip_prefix(name))
                .is_some_and(|tail| {
                    let tail = tail.trim_start();
                    tail.starts_with('=') && !tail.starts_with("==") && !tail.starts_with("=>")
                })
        });
        let function = ["def ", "async def "].iter().any(|prefix| {
            text.strip_prefix(prefix)
                .and_then(|s| s.strip_prefix(name))
                .is_some_and(|tail| tail.trim_start().starts_with('('))
        });
        if !assignment && !function {
            continue;
        }
        if found.is_some() {
            return None;
        }
        let first = index + 1;
        let mut last = first;
        if function && text.trim_end().ends_with(':') {
            let indent = line.len() - text.len();
            for (i, s) in lines.iter().enumerate().skip(first) {
                if s.trim().is_empty() {
                    continue;
                }
                if s.len() - s.trim_start().len() <= indent {
                    break;
                }
                last = i + 1;
            }
        }
        found = Some((first, last));
    }
    found
}

// A bounded line comparison against the *current* candidate, never the
// chronological log. Reverted edits and superseded fixes are not evidence.
// Resynchronize near a line insertion/deletion without a quadratic LCS table.
fn diff(original: &str, draft: &str) -> Result<Vec<Change>, &'static str> {
    let left: Vec<_> = original.split_inclusive('\n').collect();
    let right: Vec<_> = draft.split_inclusive('\n').collect();
    let (mut i, mut j, mut units) = (0, 0, 0);
    let mut out = Vec::new();
    while i < left.len() || j < right.len() {
        if left.get(i) == right.get(j) {
            i += 1;
            j += 1;
            continue;
        }
        let (a, b) = (i, j);
        loop {
            let next = (1..=16).find_map(|delta| {
                if left.get(i + delta).is_some() && left.get(i + delta) == right.get(j) {
                    Some((delta, 0))
                } else if right.get(j + delta).is_some() && right.get(j + delta) == left.get(i) {
                    Some((0, delta))
                } else {
                    None
                }
            });
            if let Some((x, y)) = next {
                i += x;
                j += y;
                break;
            }
            i = (i + 1).min(left.len());
            j = (j + 1).min(right.len());
            if left.get(i) == right.get(j) {
                break;
            }
        }
        let before = left[a..i].concat();
        let after = right[b..j].concat();
        let context = b
            .checked_sub(1)
            .map(|p| right[p].trim_end().chars().take(128).collect::<String>())
            .unwrap_or_default();
        units += before.encode_utf16().count()
            + after.encode_utf16().count()
            + context.encode_utf16().count();
        if units > MAX_EVIDENCE || out.len() >= MAX_CHANGES {
            return Err("review_too_large");
        }
        out.push(Change {
            id: out.len() + 1,
            original_line: a + 1,
            line: b + 1,
            context,
            before,
            after,
        });
    }
    if out.is_empty() {
        return Err("invalid_draft");
    }
    Ok(out)
}

#[derive(Debug)]
pub(crate) struct Checklist {
    goals: Vec<Goal>,
    waiting: Option<Vec<Vec<bool>>>,
    best: Option<usize>,
}
impl Checklist {
    pub fn new(source: &str, units: usize, goals: Vec<Goal>) -> Result<Self, &'static str> {
        checked_units(source).map_err(|err| err.code())?;
        if !(1..=MAX_GOALS).contains(&goals.len()) || units > 8000 {
            return Err("invalid_goals");
        }
        let mut previous = 0;
        for g in &goals {
            if g.start < previous
                || g.end > units
                || !(3..=240).contains(&g.end.saturating_sub(g.start))
                || g.symbol.encode_utf16().count() > 64
                || !g.symbol.chars().all(identifier)
            {
                return Err("invalid_goals");
            }
            previous = g.end;
        }
        Ok(Self {
            goals,
            waiting: None,
            best: None,
        })
    }
    pub(crate) fn view(
        &self,
        source: &str,
        index: usize,
    ) -> Option<(usize, crate::context::Window)> {
        let (start, end) = definition(source, &self.goals.get(index)?.symbol)?;
        // Avoid burying short definitions among unrelated lines. Large ones
        // use the ordinary bounded view, with search/read still available.
        crate::context::range(source, start, end)
            .ok()
            .filter(|v| v.text.encode_utf16().count() <= 4096)
            .or_else(|| crate::context::focus(source, start).ok())
            .map(|window| (start, window))
    }
    pub fn waiting(&self) -> bool {
        self.waiting.is_some()
    }
    pub fn reset(&mut self) {
        self.best = None;
    }
    pub fn assess(&mut self, original: &str, draft: &str) -> Result<Assessment, &'static str> {
        let changes = diff(original, draft)?;
        let mut properties = json!({});
        let mut allowed = Vec::new();
        for (i, g) in self.goals.iter().enumerate() {
            let span = definition(original, &g.symbol);
            let mut ids = vec![0];
            let mut matches = vec![false];
            for change in &changes {
                let begin = change.original_line;
                let end = begin + change.before.lines().count().saturating_sub(1);
                let ok = span.is_none_or(|(a, b)| {
                    if change.before.is_empty() {
                        begin > a && begin <= b
                    } else {
                        begin <= b && end >= a
                    }
                });
                if ok {
                    ids.push(change.id);
                }
                matches.push(ok);
            }
            properties[format!("goal_{}", i + 1)] =
                json!({"type":"integer","minimum":0,"maximum":changes.len(),"enum":ids});
            allowed.push(matches);
        }
        self.waiting = Some(allowed);
        Ok(Assessment {
            instruction: include_str!("../prompts/assess-v1.txt").trim_end(),
            changes,
            properties,
            limit: 128,
        })
    }
    pub fn grade(&mut self, proof: Vec<usize>) -> Result<Vec<usize>, &'static str> {
        let allowed = self.waiting.take().ok_or("assessment_required")?;
        if allowed.len() != proof.len() {
            return Err("invalid_evidence");
        }
        let mut missing = Vec::new();
        for (i, (choices, id)) in allowed.iter().zip(proof).enumerate() {
            if id == 0 {
                missing.push(i);
            } else if choices.get(id) != Some(&true) {
                return Err("invalid_evidence");
            }
        }
        let reached = allowed.len() - missing.len();
        if self.best.is_some_and(|prior| reached <= prior) {
            return Err("no_progress");
        }
        self.best = Some(reached);
        Ok(missing)
    }
}
