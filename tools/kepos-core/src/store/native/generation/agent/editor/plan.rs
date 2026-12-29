//! Bind planner output to literal spans of the current user instruction.
//! The planner never receives the file, previous turns, diagnostic or tools.
use super::{Driver, Error, Failure, Request, Stream, send};
use crate::{
    checklist::{Assessment, Goal},
    edit_memory::Target,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Goals {
    goals: Vec<Quote>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Quote {
    quote: String,
    symbol: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Targets {
    targets: Vec<Target>,
}

fn bind(request: &str, items: Vec<Quote>) -> Result<(Vec<Goal>, Vec<Value>), Error> {
    let mut cursor = 0;
    let mut seen = HashSet::new();
    let mut goals = vec![];
    let mut labels = vec![];
    for Quote { quote, symbol } in items {
        let at = request[cursor..].find(&quote).ok_or(Error::Invalid)? + cursor;
        let identifier = |c: char| c == '_' || c.is_alphanumeric();
        if quote.trim().encode_utf16().count() < 3
            || !seen.insert(quote.clone())
            || (!symbol.is_empty()
                && (!symbol.starts_with(|c: char| c == '_' || c.is_alphabetic())
                    || !quote.split(|c| !identifier(c)).any(|word| word == symbol)))
        {
            return Err(Error::Invalid);
        }
        let start = request[..at].encode_utf16().count();
        let end = start + quote.encode_utf16().count();
        cursor = at + quote.len();
        goals.push(Goal { start, end, symbol });
        labels.push(json!({"id":goals.len(),"quote":quote}));
    }
    Ok((goals, labels))
}

fn quoted<'a>(request: &str, source: &'a str) -> HashSet<&'a str> {
    let mut counts = HashMap::<_, usize>::new();
    for line in source
        .lines()
        .map(str::trim)
        .filter(|s| (3..=128).contains(&s.encode_utf16().count()))
    {
        *counts.entry(line).or_default() += 1;
    }
    counts
        .into_iter()
        .filter_map(|(s, n)| (n == 1 && request.contains(s)).then_some(s))
        .collect()
}

#[derive(Default)]
pub(super) struct Plan {
    goals: Vec<Value>,
    targets: Vec<Value>,
    pending: Vec<usize>,
}
impl Plan {
    pub fn reset(&mut self) {
        self.pending = (0..self.goals.len().max(self.targets.len())).collect();
    }
    pub fn remaining(&mut self, pending: Vec<usize>) {
        self.pending = pending
    }
    pub fn enrich(&self, prompt: &mut Value) {
        if !self.targets.is_empty() {
            prompt["pending"] = json!(
                self.pending
                    .iter()
                    .map(|i| &self.targets[*i])
                    .collect::<Vec<_>>()
            )
        } else if !self.goals.is_empty() {
            prompt["goals"] = json!(self.goals);
            prompt["pendingGoals"] = json!(self.pending.iter().map(|i| i + 1).collect::<Vec<_>>());
        }
    }
    pub fn start(
        &mut self,
        driver: &mut Driver<'_>,
        catalog: &Value,
        request: &str,
        source: &str,
        at: usize,
        emit: &mut Stream<'_>,
    ) -> Result<Request, Failure> {
        let max_repairs = driver.task.selection.max_repairs;
        let profile = driver.task.selection.edit_profile.as_deref();
        if matches!(profile, Some("plan-v1" | "memory-v1")) {
            let expected = quoted(request, source);
            if expected.len() >= 2 {
                send(emit, json!({"stage":"Сверяю список замен…"}))?;
                let planner = &catalog["edit_planner"];
                let Targets { mut targets } = driver.structured(planner, json!(request), emit)?;
                if !targets.is_empty() {
                    if targets.len() != expected.len() {
                        return Err(Error::Invalid.into());
                    }
                    for pair in &mut targets {
                        pair.old = pair.old.trim().into();
                        pair.new = pair.new.trim().into();
                        if !expected.contains(pair.old.as_str()) || !request.contains(&pair.new) {
                            return Err(Error::Invalid.into());
                        }
                        self.targets.push(json!({"old":pair.old,"new":pair.new}));
                    }
                    self.reset();
                    return Ok(Request::StartPlanned {
                        source: source.into(),
                        targets,
                        max_repairs,
                    });
                }
            }
        }
        if profile == Some("plan-v1") {
            send(emit, json!({"stage":"Составляю план правки…"}))?;
            let Goals { goals } =
                driver.structured(&catalog["checklist_planner"], json!(request), emit)?;
            let (goals, labels) = bind(request, goals)?;
            self.goals = labels;
            self.reset();
            return Ok(Request::StartChecklist {
                source: source.into(),
                request_units: request.encode_utf16().count(),
                goals,
                max_repairs,
            });
        }
        if at == 1
            && !driver.task.host.editor.ids.is_empty()
            && let Some(symbol) = super::config::symbol(request)
        {
            return Ok(Request::StartFocused {
                source: source.into(),
                symbol,
                max_repairs,
            });
        }
        Ok(Request::Start {
            source: source.into(),
            at: at.min(source.lines().count().max(1)),
            max_repairs,
        })
    }

    pub fn grade(
        &self,
        driver: &mut Driver<'_>,
        request: &str,
        revision: u8,
        assessment: Assessment,
        emit: &mut Stream<'_>,
    ) -> Result<Request, Failure> {
        send(emit, json!({"stage":"Сверяю изменения с планом…"}))?;
        let input = json!({"request":request,"goals":self.goals,"changes":assessment.changes});
        let planner = json!({"instruction":assessment.instruction,"properties":assessment.properties,"limit":assessment.limit});
        let answers: HashMap<String, usize> = driver.structured(&planner, input, emit)?;
        if answers.len() != self.goals.len() {
            return Err(Error::Invalid.into());
        }
        let proof = (1..=self.goals.len())
            .map(|n| {
                answers
                    .get(&format!("goal_{n}"))
                    .copied()
                    .ok_or(Error::Invalid)
            })
            .collect::<Result<_, _>>()?;
        Ok(Request::GradeGoals { revision, proof })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_ordered_spans_are_bound_as_utf16() {
        let item = |q: &str, s: &str| Quote {
            quote: q.into(),
            symbol: s.into(),
        };
        let task = "🌱 поправь value, затем total";
        let (goals, _) = bind(
            task,
            vec![item("поправь value", "value"), item("затем total", "")],
        )
        .unwrap();
        assert_eq!(goals[0].start, 3);
        assert!(bind(task, vec![item("поправь value", "total")]).is_err());
        assert!(
            bind(
                task,
                vec![item("затем total", ""), item("поправь value", "")]
            )
            .is_err()
        );
    }
}
