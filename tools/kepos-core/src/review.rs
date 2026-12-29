//! Two read-only specialists inspect the same revision. The session owns
//! the evidence, admission and join. The host owns transport and cancellation.
//! A vote can veto a candidate, never replace host validation or execution.
use crate::admission::{Decision, Probe, admit};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    pub calls: u64,
    pub max_calls: u64,
    pub output: u64,
    pub max_output: u64,
    pub power_limit: u64,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Intent,
    Regression,
}

#[derive(Debug, PartialEq, Eq, Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Ok,
    WrongChange,
    MissingChange,
    Syntax,
    Regression,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Vote {
    pub role: Role,
    pub verdict: Verdict,
}

#[derive(Debug, Serialize)]
pub struct Specialist {
    pub role: Role,
    pub instruction: &'static str,
    pub choices: [Verdict; 3],
}

fn specialists() -> [Specialist; 2] {
    use Verdict::*;
    [
        Specialist {
            role: Role::Intent,
            instruction: "Сверь правки с просьбой. wrong_change — явное противоречие, missing_change — пропущено требование. Если явного несоответствия нет, ответь ok.",
            choices: [Ok, WrongChange, MissingChange],
        },
        Specialist {
            role: Role::Regression,
            instruction: "Проверь, вносит ли правка новую ошибку. syntax — явная синтаксическая ошибка, regression — сломано прежнее поведение вне задачи. Если явной ошибки нет, ответь ok.",
            choices: [Ok, Syntax, Regression],
        },
    ]
}

#[derive(Debug, Clone, Serialize)]
pub struct Change {
    pub line: usize,
    pub before: String,
    pub after: String,
}

#[derive(Debug, Serialize)]
pub struct Plan {
    pub parallel: bool,
    pub limit: u64,
    pub changes: Vec<Change>,
    pub jobs: [Specialist; 2],
}

#[derive(Debug, Default, PartialEq)]
enum Phase {
    #[default]
    Collecting,
    Waiting,
    Decided(bool),
}

#[derive(Debug, Default)]
pub(crate) struct Review {
    parallel: bool,
    phase: Phase,
    changes: Vec<Change>,
    units: usize,
}

impl Review {
    pub fn new(parallel: bool) -> Self {
        Self {
            parallel,
            ..Self::default()
        }
    }

    /// Keep affected lines in revision order. A repair is another change
    /// on the already edited draft, so earlier changes remain visible.
    pub fn record(
        &mut self,
        line: usize,
        prefix: &str,
        old: &str,
        new: &str,
        suffix: &str,
    ) -> Result<(), &'static str> {
        let left = prefix.rsplit('\n').next().unwrap_or_default();
        let right = if old.ends_with('\n')
            && (new.ends_with('\n') || (new.is_empty() && left.is_empty()))
        {
            ""
        } else {
            suffix.split('\n').next().unwrap_or_default()
        };
        let mut before = format!("{left}{old}{right}");
        let after = format!("{left}{new}{right}");
        // A follow-up correction on the same span supersedes the wrong
        // intermediate value. Keep the original and the final text only.
        if self
            .changes
            .last()
            .is_some_and(|last| last.line == line && last.after == before)
        {
            let last = self.changes.pop().unwrap();
            self.units -= last.before.encode_utf16().count() + last.after.encode_utf16().count();
            before = last.before;
        }
        self.units += before.encode_utf16().count() + after.encode_utf16().count();
        if self.units > 4096 {
            return Err("review_too_large");
        }
        self.changes.push(Change {
            line,
            before,
            after,
        });
        Ok(())
    }

    pub fn plan(&mut self, budget: Budget) -> Result<Plan, &'static str> {
        if self.phase != Phase::Collecting || self.changes.is_empty() {
            return Err("review_state");
        }
        // Split before dispatch. Neither reviewer can borrow from a slower
        // sibling or reset the parent counter on a subsequent repair.
        let half = budget.max_output.saturating_sub(budget.output) / 2;
        let probe = Probe {
            calls: budget.calls.saturating_add(1),
            max_calls: budget.max_calls,
            output: budget.output,
            max_output: budget.max_output,
            power_limit: budget.power_limit,
            requested: half.min(96),
        };
        let Decision::Allow { limit } = admit(probe) else {
            return Err("review_budget");
        };
        if limit < 24 {
            return Err("review_budget");
        }
        self.phase = Phase::Waiting;
        Ok(Plan {
            parallel: self.parallel,
            limit,
            changes: self.changes.clone(),
            jobs: specialists(),
        })
    }

    pub fn join(&mut self, votes: [Vote; 2]) -> Result<Option<Verdict>, &'static str> {
        if self.phase != Phase::Waiting {
            return Err("review_state");
        }
        // The host binds the slot, never the model. Validate both even
        // when the first reviewer has already rejected the change.
        for (vote, job) in votes.iter().zip(specialists()) {
            if vote.role != job.role || !job.choices.contains(&vote.verdict) {
                return Err("review_vote");
            }
        }
        let issue = votes
            .into_iter()
            .map(|vote| vote.verdict)
            .find(|v| *v != Verdict::Ok);
        self.phase = Phase::Decided(issue.is_none());
        Ok(issue)
    }

    pub fn checked(&mut self, passed: bool) -> Result<(), &'static str> {
        match self.phase {
            Phase::Decided(accepted) if accepted || !passed => {
                self.phase = Phase::Collecting;
                Ok(())
            }
            _ => Err("review_required"),
        }
    }
}
