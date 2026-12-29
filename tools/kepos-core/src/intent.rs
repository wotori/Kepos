//! Resolve one user's current instruction against an owner-held file scope.
//!
//! The host parses language and checks identity. It sends no prompt, name,
//! source, transcript or authority token here. A retry is a live capability
//! for a failed creation on the immediately preceding turn, never evidence
//! inferred from stored chat text. Model routing can only confirm or decline
//! the resolved action. No decision in this module grants filesystem access.
use crate::policy::{Decision, Operation, Strategy, Target, Task};
use crate::workflow::{Condition, Request, label};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reply {
    Standard,
    Launch,
    Cause,
    Overview,
}

/// An explicit normalized clause, separated from any presentation preference.
/// Check is an upper bound. An unavailable runtime can narrow it further.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Unclear {},
    List {},
    Repeat {
        check: bool,
    },
    Run {
        named: bool,
    },
    Conditional {
        named: bool,
    },
    Diagnostic {
        check: bool,
        #[serde(deserialize_with = "label")]
        reply: Reply,
    },
    Create {
        check: bool,
        #[serde(deserialize_with = "label")]
        reply: Reply,
    },
    Edit {
        named: bool,
        check: bool,
        #[serde(deserialize_with = "label")]
        reply: Reply,
    },
}

/// Host comparison with the immediately preceding, uncommitted creation.
/// Unrelated or expired handles must be represented by Absent.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Recovery {
    Absent,
    DraftOnly,
    CheckAllowed,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Probe {
    pub action: Action,
    #[serde(deserialize_with = "label")]
    pub target: Target,
    #[serde(deserialize_with = "label")]
    pub recovery: Recovery,
    pub previous: bool,
    #[serde(deserialize_with = "label")]
    pub strategy: Strategy,
    pub max_repairs: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Action,
    Attachment,
    Program,
    Missing,
    Retry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Resolution {
    Clarify {
        reason: Reason,
    },
    IntentReady {
        #[serde(flatten)]
        intent: Intent,
    },
}

/// Retain the exact selected constraints in memory until the router votes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Intent {
    operation: Operation,
    check: bool,
    condition: Condition,
    retry: bool,
    traceback: bool,
    reply: Reply,
    #[serde(skip)]
    target: Target,
    #[serde(skip)]
    strategy: Strategy,
    #[serde(skip)]
    max_repairs: u8,
}

pub fn resolve(probe: Probe) -> Option<Resolution> {
    use Action::*;
    use Resolution::IntentReady;
    let clarify = |reason| Some(Resolution::Clarify { reason });
    if !(1..=5).contains(&probe.max_repairs) {
        return None;
    }
    let attached = probe.target == Target::Matched;
    if probe.target == Target::Conflict
        || (attached && matches!(probe.action, Create { .. } | List {} | Repeat { .. }))
    {
        return clarify(Reason::Attachment);
    }
    let recovery = !attached && probe.previous && probe.recovery != Recovery::Absent;
    let mut intent = Intent {
        operation: Operation::Edit,
        check: false,
        condition: Condition::Always,
        retry: false,
        traceback: false,
        reply: Reply::Standard,
        target: probe.target,
        strategy: probe.strategy,
        max_repairs: probe.max_repairs,
    };
    match probe.action {
        Unclear {} => return clarify(Reason::Action),
        List {} => intent.operation = Operation::List,
        Run { named } | Conditional { named } => {
            if !named && !attached {
                return clarify(Reason::Program);
            }
            intent.check = true;
            if matches!(probe.action, Run { .. }) {
                intent.operation = Operation::Run;
            } else {
                intent.condition = Condition::OnFailure;
            }
        }
        Diagnostic { check, reply } => {
            intent.traceback = true;
            intent.check = check;
            intent.reply = reply;
        }
        Create { check, reply } => {
            intent.operation = Operation::Create;
            intent.check = check;
            intent.reply = reply;
        }
        Repeat { check } | Edit { check, .. } if recovery => {
            intent.operation = Operation::Create;
            intent.retry = true;
            intent.check = check && probe.recovery == Recovery::CheckAllowed;
            if let Edit { reply, .. } = probe.action {
                intent.reply = reply
            }
        }
        Repeat { .. } => {
            return clarify(if probe.previous {
                Reason::Missing
            } else {
                Reason::Retry
            });
        }
        Edit {
            named,
            check,
            reply,
        } => {
            if !named && !attached {
                return clarify(Reason::Missing);
            }
            intent.check = check;
            intent.reply = reply;
        }
    }
    Some(IntentReady { intent })
}

impl Intent {
    /// Only the already resolved action is offered to the router.
    pub fn route_prompt(self, preview: bool) -> crate::prompts::Route {
        crate::prompts::route(
            self.operation,
            self.condition == Condition::OnFailure,
            self.traceback,
            self.retry,
            preview,
        )
    }

    pub fn operation(&self) -> Operation {
        self.operation
    }
    pub fn reply(&self) -> Reply {
        self.reply
    }
    pub fn is_retry(&self) -> bool {
        self.retry
    }
    pub fn check(&self) -> bool {
        self.check
    }

    /// Supply only the model's vote. Never accept replacement task settings.
    pub fn confirm(self, decision: Decision) -> Option<Request> {
        if !matches!(
            (self.operation, decision),
            (_, Decision::Chat)
                | (Operation::Create, Decision::Create)
                | (Operation::Edit, Decision::Edit)
                | (Operation::Run, Decision::Run)
                | (Operation::List, Decision::List)
        ) {
            return None;
        }
        Some(Request::BeginWork {
            condition: self.condition,
            task: Task {
                operation: self.operation,
                decision,
                strategy: self.strategy,
                max_repairs: self.max_repairs,
                run: self.check,
                traceback: self.traceback,
                retry: self.retry,
                target: self.target,
            },
        })
    }
}
