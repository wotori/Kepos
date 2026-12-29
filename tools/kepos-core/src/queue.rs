//! Synchronous policy for owner commands on one branch, in journal order.
//!
//! The owner projects identity and file-name equality onto positions. No
//! identifier, prompt, version, path or file permission enters this module.
//! Linking a predecessor never lends its authority. Dispatch still requires
//! that exact row's committed result and a live output from this process.
//! The caller must apply a decision before yielding or discard the snapshot.
use crate::jobs::{CAPACITY, State};
use crate::workflow::label;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Other,
    Create,
    Edit,
    Run,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Prior {
    #[serde(deserialize_with = "label")]
    pub state: State,
    #[serde(deserialize_with = "label")]
    pub operation: Operation,
    /// No name requested, or the owner matched the requested name.
    pub matches: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    #[serde(deserialize_with = "label")]
    pub state: State,
    /// This row references the selected row as its file source.
    pub dependent: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Submit {
        rows: Vec<Prior>,
        #[serde(deserialize_with = "label")]
        operation: Operation,
        attached: bool,
        /// Null means automatic selection. Never substitute another source
        /// for an explicit index, even if the requested file has the same name.
        #[serde(deserialize_with = "Option::deserialize")]
        explicit: Option<usize>,
    },
    Resume {
        rows: Vec<Entry>,
        index: usize,
        confirmed: bool,
        available: bool,
    },
    Remove {
        rows: Vec<Entry>,
        index: usize,
    },
    Cancel {
        #[serde(deserialize_with = "label")]
        state: State,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Enqueue,
    Hold,
    Reject,
    Resume,
    NotPaused,
    Blocked,
    Reselect,
    Abort,
    Cancel,
    Keep,
    Remove,
    Active,
    Dependent,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Decision {
    pub action: Action,
    pub previous: Option<usize>,
}

pub(crate) fn active(state: State) -> bool {
    matches!(state, State::Queued | State::Running | State::Paused)
}

fn check(rows: &[Entry], index: usize) -> Option<State> {
    if rows.len() > CAPACITY || index >= rows.len() || rows[..=index].iter().any(|r| r.dependent) {
        return None;
    }
    Some(rows[index].state)
}

/// Invalid snapshots return None. User mistakes produce an explicit refusal.
/// A held submission retains its dependency, including across a restart.
pub fn decide(command: Command) -> Option<Decision> {
    use Action::*;
    let mut previous = None;
    let action =
        match command {
            Command::Submit {
                rows,
                operation,
                attached,
                explicit,
            } => {
                if rows.len() >= CAPACITY {
                    return None;
                }
                if !attached && matches!(operation, Operation::Edit | Operation::Run) {
                    previous = rows
                        .iter()
                        .enumerate()
                        .rfind(|(i, row)| {
                            row.matches
                                && matches!(row.operation, Operation::Create | Operation::Edit)
                                && explicit.map_or_else(|| active(row.state), |index| *i == index)
                        })
                        .map(|(i, _)| i);
                }
                if explicit.is_some() && previous.is_none() {
                    Reject
                } else if rows
                    .iter()
                    .any(|r| matches!(r.state, State::Paused | State::Unknown))
                {
                    Hold
                } else {
                    Enqueue
                }
            }
            Command::Resume {
                rows,
                index,
                confirmed,
                available,
            } => {
                let state = check(&rows, index)?;
                if !confirmed {
                    Reject
                } else if state != State::Paused {
                    NotPaused
                } else if rows.iter().enumerate().any(|(i, r)| {
                    r.state == State::Unknown || (i < index && r.state == State::Paused)
                }) {
                    Blocked
                } else if !available {
                    Reselect
                } else {
                    Resume
                }
            }
            Command::Remove { rows, index } => {
                if active(check(&rows, index)?) {
                    Active
                } else if rows.iter().any(|r| r.dependent && active(r.state)) {
                    Dependent
                } else {
                    Remove
                }
            }
            Command::Cancel { state } => match state {
                State::Running => Abort,
                State::Queued | State::Paused => Cancel,
                _ => Keep,
            },
        };
    Some(Decision { action, previous })
}
