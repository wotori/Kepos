//! Plan one host-authorized action. No names, paths, prompts or file contents
//! cross this boundary. The host still checks permissions, file identity,
//! supported runtimes and sandbox availability before any side effect.

pub use crate::generation::Strategy;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Create,
    Edit,
    Run,
    List,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Chat,
    Create,
    Edit,
    Run,
    List,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    /// No active attachment. The host may still resolve an explicit name.
    None,
    Matched,
    Conflict,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Task {
    pub operation: Operation,
    pub decision: Decision,
    pub strategy: Strategy,
    /// Unmodified user preference, including for the one-shot strategy.
    pub max_repairs: u8,
    pub run: bool,
    pub traceback: bool,
    pub retry: bool,
    pub target: Target,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Executor {
    Generate,
    Edit,
    Run,
    List,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Plan {
    Dispatch {
        executor: Executor,
        max_repairs: u8,
        /// Upper bound on permission to check a launch. Syntax validation
        /// remains mandatory even when launch checks are disabled.
        check: bool,
        history_pairs: u8,
    },
    Declined {},
    InvalidTask {},
}

pub fn plan(task: Task) -> Plan {
    let writes = matches!(task.operation, Operation::Create | Operation::Edit);
    let valid_target = match task.target {
        Target::None => true,
        Target::Matched => matches!(task.operation, Operation::Edit | Operation::Run),
        Target::Conflict => false,
    };
    if !valid_target
        || !(1..=5).contains(&task.max_repairs)
        || (task.traceback && task.operation != Operation::Edit)
        || (task.retry && task.operation != Operation::Create)
        || (task.operation == Operation::Run && !task.run)
        || (task.operation == Operation::List && task.run)
    {
        return Plan::InvalidTask {};
    }

    // Only the authorized operation or an explicit refusal can match.
    let executor = match (task.operation, task.decision) {
        (_, Decision::Chat) => return Plan::Declined {},
        (Operation::Create, Decision::Create) => Executor::Generate,
        (Operation::Edit, Decision::Edit) => match task.strategy {
            Strategy::Once => Executor::Generate,
            Strategy::Repair => Executor::Edit,
        },
        (Operation::Run, Decision::Run) => Executor::Run,
        (Operation::List, Decision::List) => Executor::List,
        _ => return Plan::InvalidTask {},
    };
    Plan::Dispatch {
        executor,
        max_repairs: if writes && task.strategy == Strategy::Repair {
            task.max_repairs
        } else {
            0
        },
        check: task.run,
        history_pairs: if writes && !task.traceback { 3 } else { 0 },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EDIT: Task = Task {
        operation: Operation::Edit,
        decision: Decision::Edit,
        strategy: Strategy::Repair,
        max_repairs: 3,
        run: false,
        traceback: false,
        retry: false,
        target: Target::Matched,
    };
    const CREATE: Task = Task {
        operation: Operation::Create,
        decision: Decision::Create,
        target: Target::None,
        ..EDIT
    };
    const RUN: Task = Task {
        operation: Operation::Run,
        decision: Decision::Run,
        run: true,
        ..EDIT
    };
    const LIST: Task = Task {
        operation: Operation::List,
        decision: Decision::List,
        ..CREATE
    };

    #[test]
    fn router_cannot_redirect_a_request_to_a_different_tool() {
        for task in [CREATE, EDIT, RUN, LIST] {
            assert_eq!(
                plan(Task {
                    decision: Decision::Chat,
                    ..task
                }),
                Plan::Declined {}
            );
            for decision in [
                Decision::Create,
                Decision::Edit,
                Decision::Run,
                Decision::List,
            ] {
                if decision != task.decision {
                    assert_eq!(plan(Task { decision, ..task }), Plan::InvalidTask {});
                }
            }
        }
    }

    #[test]
    fn edit_strategy_and_traceback_limit_the_history_and_repairs() {
        assert_eq!(
            plan(EDIT),
            Plan::Dispatch {
                executor: Executor::Edit,
                max_repairs: 3,
                check: false,
                history_pairs: 3,
            }
        );
        let diagnostic = Task {
            traceback: true,
            run: true,
            target: Target::None,
            ..EDIT
        };
        assert_eq!(
            plan(diagnostic),
            Plan::Dispatch {
                executor: Executor::Edit,
                max_repairs: 3,
                check: true,
                history_pairs: 0,
            }
        );
        assert_eq!(
            plan(Task {
                strategy: Strategy::Once,
                ..diagnostic
            }),
            Plan::Dispatch {
                executor: Executor::Generate,
                max_repairs: 0,
                check: true,
                history_pairs: 0,
            }
        );
    }

    #[test]
    fn retry_retains_creation_context_without_restoring_a_forbidden_launch() {
        for (strategy, repairs) in [(Strategy::Once, 0), (Strategy::Repair, 5)] {
            let retry = Task {
                strategy,
                retry: true,
                max_repairs: 5,
                ..CREATE
            };
            assert_eq!(
                plan(retry),
                Plan::Dispatch {
                    executor: Executor::Generate,
                    max_repairs: repairs,
                    check: false,
                    history_pairs: 3,
                }
            );
        }
    }

    #[test]
    fn standalone_tools_have_no_history_or_repair_budget() {
        for target in [Target::None, Target::Matched] {
            assert_eq!(
                plan(Task { target, ..RUN }),
                Plan::Dispatch {
                    executor: Executor::Run,
                    max_repairs: 0,
                    check: true,
                    history_pairs: 0,
                }
            );
        }
        assert_eq!(
            plan(LIST),
            Plan::Dispatch {
                executor: Executor::List,
                max_repairs: 0,
                check: false,
                history_pairs: 0,
            }
        );
    }

    #[test]
    fn rejects_conflicts_and_inconsistent_flags_before_dispatch() {
        for task in [CREATE, EDIT, RUN, LIST] {
            assert_eq!(
                plan(Task {
                    target: Target::Conflict,
                    ..task
                }),
                Plan::InvalidTask {}
            );
            for max_repairs in [0, 6, u8::MAX] {
                assert_eq!(
                    plan(Task {
                        max_repairs,
                        ..task
                    }),
                    Plan::InvalidTask {}
                );
            }
            if task.operation != Operation::Edit {
                assert_eq!(
                    plan(Task {
                        traceback: true,
                        ..task
                    }),
                    Plan::InvalidTask {}
                );
            }
            if task.operation != Operation::Create {
                assert_eq!(
                    plan(Task {
                        retry: true,
                        ..task
                    }),
                    Plan::InvalidTask {}
                );
            }
        }
        for task in [
            Task {
                target: Target::Matched,
                ..CREATE
            },
            Task {
                target: Target::Matched,
                ..LIST
            },
            Task { run: true, ..LIST },
            Task { run: false, ..RUN },
        ] {
            assert_eq!(plan(task), Plan::InvalidTask {});
        }
    }

    #[test]
    fn accepts_only_known_fields_and_emits_a_bounded_plan() {
        let wire = json!({
            "operation":"create", "decision":"create", "strategy":"repair", "max_repairs":1,
            "run":true, "traceback":false, "retry":false, "target":"none"
        });
        let task = serde_json::from_value::<Task>(wire.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(plan(task)).unwrap(),
            json!({
                "type":"dispatch", "executor":"generate", "max_repairs":1, "check":true, "history_pairs":3
            })
        );
        for key in [
            "path",
            "command",
            "decision",
            "operation",
            "target",
            "strategy",
        ] {
            let mut bad = wire.clone();
            bad[key] = json!("unknown");
            assert!(serde_json::from_value::<Task>(bad).is_err());
        }
    }
}
