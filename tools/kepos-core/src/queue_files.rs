//! File references for one ordered branch. Parse agent instructions only.
//!
//! The name of an unnamed edit follows its own predecessor, not the most
//! recent file in a different task. Only a position leaves this policy.
//! Never turn a plan into a path or a grant: dispatch still requires a live
//! receipt from that exact position and a separate workspace version check.
use crate::instruction::{self, Clause};
use crate::jobs::{CAPACITY, State};
use crate::queue::{self, Command, Decision, Operation, Prior};

#[derive(Debug, Clone)]
pub struct Plan {
    operation: Operation,
    name: Option<String>,
}

impl Plan {
    pub fn other() -> Self {
        Self {
            operation: Operation::Other,
            name: None,
        }
    }

    pub fn agent(question: &str) -> Self {
        let (operation, file) = match instruction::parse(question) {
            Some(Clause::Edit(file)) => (Operation::Edit, file),
            Some(Clause::Create(file)) => (Operation::Create, file),
            Some(Clause::Run(file)) => (Operation::Run, file),
            _ => return Self::other(),
        };
        Self {
            operation,
            name: (!file.name.is_empty()).then_some(file.name),
        }
    }

    /// A restored task needing a file must never silently rediscover one.
    pub fn needs_file(&self) -> bool {
        matches!(self.operation, Operation::Edit | Operation::Run)
    }
}

pub struct Row {
    pub state: State,
    pub plan: Plan,
    /// Pinned name at submission, if any. This carries no version.
    pub target: Option<String>,
    /// Live name of the published result. Never read this from the journal.
    pub output: Option<String>,
    /// Earlier source on this branch, if still present.
    pub previous: Option<usize>,
}

/// Reduce text to equality and position facts for the ordinary queue policy.
/// A missing or forward reference cannot confer a name. An explicit source
/// must itself match. A pinned request never falls back to another source.
pub fn submit(
    plan: Plan,
    attached: bool,
    explicit: Option<usize>,
    rows: Vec<Row>,
) -> Option<Decision> {
    if rows.len() >= CAPACITY {
        return None;
    }
    let mut names: Vec<Option<String>> = Vec::with_capacity(rows.len());
    let mut prior = Vec::with_capacity(rows.len());
    for row in rows {
        let inherited = match row.previous {
            Some(index) => names.get(index)?.clone(),
            None => None,
        };
        let operation = row.plan.operation;
        let name = match operation {
            Operation::Create => row.output.or(row.plan.name),
            Operation::Edit => row.output.or(row.plan.name).or(row.target).or(inherited),
            _ => None,
        };
        prior.push(Prior {
            state: row.state,
            operation,
            matches: plan.name.is_none() || plan.name == name,
        });
        names.push(name);
    }
    queue::decide(Command::Submit {
        rows: prior,
        operation: plan.operation,
        attached,
        explicit,
    })
}
