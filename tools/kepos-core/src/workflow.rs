//! One host-authorized file task. Each proposal asks for exactly one typed
//! observation. The host retains all paths, drafts, diagnostics and permission
//! checks. A receipt can allow publication of the validated draft, but never
//! performs I/O or relaxes the host's approval and freshness requirements.

mod review;
use crate::policy::{Operation, Plan, Strategy, Task, plan};
use review::Review;
use serde::{Deserialize, Deserializer, Serialize, de::IntoDeserializer};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    BeginReview {
        count: u8,
        #[serde(deserialize_with = "label")]
        strategy: Strategy,
        max_repairs: u8,
    },
    BeginWork {
        task: Task,
        #[serde(deserialize_with = "label")]
        condition: Condition,
    },
    ObservedStep {
        seq: u8,
        observation: Observation,
    },
}

/// Conditional editing requires an explicit failure of the original program.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Condition {
    Always,
    OnFailure,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Observation {
    SetBound {
        count: u8,
    },
    MemberReady {
        index: u8,
        revision: u8,
    },
    SetFailed {
        index: u8,
    },
    SetPassed {},
    Listed {},
    Bound {
        runnable: bool,
    },
    /// Host confirmed an authorized, runnable script and an explicit
    /// stdout requirement for this task. No raw text enters this channel.
    BoundOutput {},
    Compared {
        matched: bool,
    },
    Validated {
        valid: bool,
    },
    Checked {
        #[serde(deserialize_with = "label")]
        result: CheckResult,
    },
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckResult {
    Passed,
    Failed,
    Unavailable,
    Inconclusive,
}

// Accept explicit string labels only. Serde also accepts singleton objects
// for unit variants, which must not count as evidence that a check passed.
pub(crate) fn label<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<T, D::Error> {
    T::deserialize(String::deserialize(input)?.into_deserializer())
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    /// Completing static checks only releases the draft for owner review.
    ReviewReceipt {
        seq: u8,
        count: u8,
        repairs: u8,
        outcome: ReviewOutcome,
        publish: bool,
    },
    Propose {
        seq: u8,
        step: Step,
        #[serde(skip_serializing_if = "Option::is_none")]
        plan: Option<Plan>,
    },
    Receipt {
        seq: u8,
        operation: Operation,
        check: Option<Check>,
        publish: bool,
        outcome: Outcome,
    },
    Declined {},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    BindSet,
    DraftMember { index: u8, repair: bool },
    VerifySet,
    Bind,
    List,
    Probe,
    CompareOutput,
    Draft,
    Verify,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewOutcome {
    Ready,
    Exhausted,
    Repeated,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Check {
    Passed,
    Failed,
    Skipped,
    Unavailable,
}

impl From<CheckResult> for Check {
    fn from(result: CheckResult) -> Self {
        match result {
            CheckResult::Passed => Self::Passed,
            CheckResult::Failed | CheckResult::Inconclusive => Self::Failed,
            CheckResult::Unavailable => Self::Unavailable,
        }
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    Failed,
}

/// A single-use workflow. Sequence numbers are local to this task and start
/// at one. Only the first proposal includes the immutable policy decision.
#[derive(Default)]
pub struct Workflow {
    phase: Phase,
}

#[derive(Default)]
enum Phase {
    #[default]
    Fresh,
    Waiting(Work),
    Closed,
}

struct Work {
    seq: u8,
    step: Step,
    scope: Scope,
}

enum Scope {
    Single(Single),
    Review(Review),
}

struct Single {
    operation: Operation,
    probe: bool,
    verify: bool,
    output: bool,
    repairs: u8,
}

impl Workflow {
    /// True after refusal, receipt or any protocol violation.
    pub fn closed(&self) -> bool {
        matches!(self.phase, Phase::Closed)
    }

    /// The host may request model inference only while preparing a draft.
    pub fn can_infer(&self) -> bool {
        matches!(
            self.phase,
            Phase::Waiting(Work {
                step: Step::Draft | Step::DraftMember { .. },
                ..
            })
        )
    }

    /// Consume the exact outstanding step once. Invalid transitions return
    /// None and terminate the task without granting permission to publish.
    pub fn handle(&mut self, request: Request) -> Option<Response> {
        let phase = std::mem::replace(&mut self.phase, Phase::Closed);
        let (work, response) = match (phase, request) {
            (
                Phase::Fresh,
                Request::BeginReview {
                    count,
                    strategy,
                    max_repairs,
                },
            ) => {
                let review = Review::new(count, strategy, max_repairs)?;
                let work = Work {
                    seq: 1,
                    step: Step::BindSet,
                    scope: Scope::Review(review),
                };
                (
                    work,
                    Response::Propose {
                        seq: 1,
                        step: Step::BindSet,
                        plan: None,
                    },
                )
            }
            (Phase::Fresh, Request::BeginWork { task, condition }) => {
                let plan = plan(task);
                let conditional = condition == Condition::OnFailure;
                if conditional
                    && (task.operation != Operation::Edit
                        || !task.run
                        || task.traceback
                        || task.retry)
                {
                    return None;
                }
                let (repairs, verify) = match plan {
                    Plan::Declined {} => return Some(Response::Declined {}),
                    Plan::InvalidTask {} => return None,
                    Plan::Dispatch {
                        max_repairs, check, ..
                    } => (max_repairs, check),
                };
                let step = if task.operation == Operation::List {
                    Step::List
                } else {
                    Step::Bind
                };
                let work = Work {
                    seq: 1,
                    step,
                    scope: Scope::Single(Single {
                        operation: task.operation,
                        probe: conditional || task.operation == Operation::Run,
                        verify,
                        output: false,
                        repairs,
                    }),
                };
                (
                    work,
                    Response::Propose {
                        seq: 1,
                        step,
                        plan: Some(plan),
                    },
                )
            }
            (Phase::Waiting(mut work), Request::ObservedStep { seq, observation })
                if seq == work.seq =>
            {
                work.seq = seq.checked_add(1)?;
                let response = match &mut work.scope {
                    Scope::Single(single) => single.advance(work.seq, work.step, observation)?,
                    Scope::Review(review) => review.advance(work.seq, work.step, observation)?,
                };
                if let Response::Propose { step, .. } = response {
                    work.step = step
                }
                (work, response)
            }
            _ => return None,
        };
        if matches!(response, Response::Propose { .. }) {
            self.phase = Phase::Waiting(work);
        }
        Some(response)
    }
}

impl Single {
    fn advance(&mut self, seq: u8, step: Step, observation: Observation) -> Option<Response> {
        use Observation::*;
        let step = match (step, observation) {
            (Step::List, Listed {}) => return Some(Self::receipt(seq, Operation::List, None)),
            (Step::Bind, BoundOutput {}) => {
                if !self.verify || (self.probe && self.operation != Operation::Run) {
                    return None;
                }
                self.output = true;
                if self.probe { Step::Probe } else { Step::Draft }
            }
            (Step::Bind, Bound { runnable }) => {
                if self.probe {
                    if !runnable {
                        return None;
                    }
                    Step::Probe
                } else {
                    self.verify &= runnable;
                    Step::Draft
                }
            }
            (
                Step::Verify | Step::Probe,
                Checked {
                    result: CheckResult::Passed,
                },
            ) if self.output => Step::CompareOutput,
            (Step::CompareOutput, Compared { matched: true }) => {
                return Some(Self::receipt(seq, self.operation, Some(Check::Passed)));
            }
            (
                Step::Verify,
                Checked {
                    result: CheckResult::Unavailable,
                },
            ) if self.output => {
                return Some(Response::Receipt {
                    seq,
                    operation: self.operation,
                    check: Some(Check::Unavailable),
                    outcome: Outcome::Failed,
                    publish: false,
                });
            }
            (
                Step::Probe,
                Checked {
                    result: CheckResult::Failed,
                },
            ) if self.operation == Operation::Edit => {
                // A failed probe authorizes the initial draft, not a repair.
                Step::Draft
            }
            (Step::Probe, Checked { result }) => {
                return Some(Self::receipt(seq, Operation::Run, Some(result.into())));
            }
            (Step::Draft, Validated { valid: true }) => {
                if !self.verify {
                    return Some(Self::receipt(seq, self.operation, Some(Check::Skipped)));
                }
                Step::Verify
            }
            // Validation and execution failures spend the same repair budget.
            (Step::Draft, Validated { valid: false })
            | (Step::CompareOutput, Compared { matched: false })
            | (
                Step::Verify,
                Checked {
                    result: CheckResult::Failed,
                },
            ) => {
                if self.repairs == 0 {
                    return Some(Self::receipt(seq, self.operation, Some(Check::Failed)));
                }
                self.repairs -= 1;
                Step::Draft
            }
            (Step::Verify, Checked { result }) => {
                return Some(Self::receipt(seq, self.operation, Some(result.into())));
            }
            _ => return None,
        };
        Some(Response::Propose {
            seq,
            step,
            plan: None,
        })
    }

    fn receipt(seq: u8, operation: Operation, check: Option<Check>) -> Response {
        let writes = matches!(operation, Operation::Create | Operation::Edit);
        let completed = match check {
            None => operation == Operation::List,
            Some(Check::Passed) => true,
            Some(Check::Skipped) => writes,
            Some(Check::Unavailable) => operation == Operation::Create,
            Some(Check::Failed) => false,
        };
        Response::Receipt {
            seq,
            operation,
            check,
            publish: completed && writes,
            outcome: if completed {
                Outcome::Completed
            } else {
                Outcome::Failed
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{Decision, Strategy, Target};
    use CheckResult::{Failed, Inconclusive, Passed, Unavailable};
    use Condition::{Always, OnFailure};
    use Observation::{Bound, Checked, Listed, Validated};
    use Operation::{Create, Edit, List, Run};
    use Request::{BeginWork, ObservedStep};
    use serde_json::{Value, json};

    fn task(operation: Operation) -> Task {
        Task {
            operation,
            decision: match operation {
                Create => Decision::Create,
                Edit => Decision::Edit,
                Run => Decision::Run,
                List => Decision::List,
            },
            strategy: Strategy::Repair,
            max_repairs: 1,
            run: operation != List,
            traceback: false,
            retry: false,
            target: Target::None,
        }
    }

    fn begin(task: Task, condition: Condition) -> Workflow {
        let mut work = Workflow::default();
        assert!(!work.can_infer() && !work.closed());
        let reply = work.handle(BeginWork { task, condition }).unwrap();
        let step = if task.operation == List {
            "list"
        } else {
            "bind"
        };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({
                "type":"propose","seq":1,"step":step,"plan":plan(task)
            })
        );
        assert!(!work.can_infer() && !work.closed());
        work
    }

    fn observe(work: &mut Workflow, seq: u8, observation: Observation) -> Value {
        let reply = work.handle(ObservedStep { seq, observation }).unwrap();
        let wire = serde_json::to_value(reply).unwrap();
        assert_eq!(wire["seq"], seq + 1);
        assert_eq!(work.can_infer(), wire["step"] == "draft");
        assert_eq!(work.closed(), wire["type"] == "receipt");
        assert!(wire.get("plan").is_none());
        wire
    }

    fn draft(task: Task, runnable: bool) -> Workflow {
        let mut work = begin(task, Always);
        assert_eq!(
            observe(&mut work, 1, Bound { runnable }),
            json!({"type":"propose","step":"draft","seq":2})
        );
        work
    }

    #[test]
    fn list_and_run_never_offer_publication() {
        let mut list = begin(task(List), Always);
        assert_eq!(
            observe(&mut list, 1, Listed {}),
            json!({
                "type":"receipt","seq":2,"operation":"list","check":null,"outcome":"completed","publish":false
            })
        );
        assert!(
            list.handle(BeginWork {
                task: task(Create),
                condition: Always
            })
            .is_none()
        );

        for (operation, condition) in [(Run, Always), (Edit, OnFailure)] {
            for (result, check, outcome) in [
                (Passed, "passed", "completed"),
                (Failed, "failed", "failed"),
                (Inconclusive, "failed", "failed"),
                (Unavailable, "unavailable", "failed"),
            ] {
                let mut work = begin(task(operation), condition);
                assert_eq!(
                    observe(&mut work, 1, Bound { runnable: true })["step"],
                    "probe"
                );
                let reply = observe(&mut work, 2, Checked { result });
                if operation == Edit && matches!(result, Failed) {
                    assert_eq!(reply, json!({"type":"propose","seq":3,"step":"draft"}));
                } else {
                    assert_eq!(
                        reply,
                        json!({
                            "type":"receipt","seq":3,"operation":"run","check":check,
                            "publish":false,"outcome":outcome
                        })
                    );
                }
            }
        }
    }

    #[test]
    fn failed_probe_allows_a_draft_without_spending_the_repair() {
        let mut work = begin(task(Edit), OnFailure);
        for (seq, observation, step) in [
            (1, Bound { runnable: true }, "probe"),
            (2, Checked { result: Failed }, "draft"),
            (3, Validated { valid: true }, "verify"),
            (4, Checked { result: Failed }, "draft"),
            (5, Validated { valid: true }, "verify"),
        ] {
            assert_eq!(observe(&mut work, seq, observation)["step"], step);
        }
        assert_eq!(
            observe(&mut work, 6, Checked { result: Passed }),
            json!({
                "type":"receipt","seq":7,"operation":"edit","check":"passed","publish":true,"outcome":"completed"
            })
        );
    }

    #[test]
    fn validation_cannot_be_skipped_even_when_execution_is_disabled() {
        for operation in [Create, Edit] {
            for (run, runnable) in [(false, true), (true, false), (false, false)] {
                let mut work = draft(
                    Task {
                        run,
                        ..task(operation)
                    },
                    runnable,
                );
                assert_eq!(
                    observe(&mut work, 2, Validated { valid: false })["step"],
                    "draft"
                );
                assert_eq!(
                    observe(&mut work, 3, Validated { valid: true }),
                    json!({
                        "type":"receipt","seq":4,"operation":operation,"check":"skipped",
                        "publish":true,"outcome":"completed"
                    })
                );
            }
        }
    }

    #[test]
    fn failed_checks_and_invalid_drafts_share_the_original_policy_budget() {
        let mut work = draft(task(Edit), true);
        observe(&mut work, 2, Validated { valid: false });
        observe(&mut work, 3, Validated { valid: true });
        assert_eq!(
            observe(&mut work, 4, Checked { result: Failed }),
            json!({
                "type":"receipt","seq":5,"operation":"edit","check":"failed","publish":false,"outcome":"failed"
            })
        );

        let mut once = draft(
            Task {
                strategy: Strategy::Once,
                max_repairs: 5,
                ..task(Create)
            },
            true,
        );
        assert_eq!(
            observe(&mut once, 2, Validated { valid: false }),
            json!({
                "type":"receipt","seq":3,"operation":"create","check":"failed","publish":false,"outcome":"failed"
            })
        );
    }

    #[test]
    fn inconclusive_never_publishes_and_unavailable_only_permits_creation() {
        for operation in [Create, Edit] {
            for (result, check) in [
                (Inconclusive, "failed"),
                (Unavailable, "unavailable"),
                (Passed, "passed"),
            ] {
                let mut work = draft(task(operation), true);
                assert_eq!(
                    observe(&mut work, 2, Validated { valid: true })["step"],
                    "verify"
                );
                let publish = matches!(result, Passed)
                    || (operation == Create && matches!(result, Unavailable));
                let outcome = if publish { "completed" } else { "failed" };
                assert_eq!(
                    observe(&mut work, 3, Checked { result }),
                    json!({
                        "type":"receipt","seq":4,"operation":operation,"check":check,
                        "publish":publish,"outcome":outcome
                    })
                );
            }
        }
    }

    #[test]
    fn refusal_and_invalid_beginnings_are_terminal() {
        let mut work = Workflow::default();
        let veto = Task {
            decision: Decision::Chat,
            ..task(Create)
        };
        assert_eq!(
            work.handle(BeginWork {
                task: veto,
                condition: Always
            }),
            Some(Response::Declined {})
        );
        assert!(work.closed() && !work.can_infer());
        for (task, condition) in [
            (task(Create), OnFailure),
            (task(Run), OnFailure),
            (task(List), OnFailure),
            (
                Task {
                    traceback: true,
                    ..task(Edit)
                },
                OnFailure,
            ),
            (
                Task {
                    retry: true,
                    ..task(Edit)
                },
                OnFailure,
            ),
            (
                Task {
                    run: false,
                    ..task(Edit)
                },
                OnFailure,
            ),
            (
                Task {
                    decision: Decision::Create,
                    ..task(Edit)
                },
                Always,
            ),
            (
                Task {
                    target: Target::Conflict,
                    ..task(Edit)
                },
                Always,
            ),
        ] {
            let mut work = Workflow::default();
            assert!(work.handle(BeginWork { task, condition }).is_none());
            assert!(work.closed() && !work.can_infer());
        }
    }

    #[test]
    fn replay_skipped_steps_role_changes_and_non_runnable_probes_stop() {
        for (operation, condition) in [(Run, Always), (Edit, OnFailure)] {
            let mut work = begin(task(operation), condition);
            assert!(
                work.handle(ObservedStep {
                    seq: 1,
                    observation: Bound { runnable: false }
                })
                .is_none()
            );
            assert!(work.closed());
        }
        for request in [
            ObservedStep {
                seq: 1,
                observation: Bound { runnable: true },
            },
            ObservedStep {
                seq: 3,
                observation: Validated { valid: true },
            },
            ObservedStep {
                seq: 2,
                observation: Checked { result: Passed },
            },
            BeginWork {
                task: task(List),
                condition: Always,
            },
        ] {
            let mut work = draft(task(Create), true);
            assert!(work.handle(request).is_none());
            assert!(work.closed() && !work.can_infer());
            assert!(
                work.handle(ObservedStep {
                    seq: 2,
                    observation: Validated { valid: true }
                })
                .is_none()
            );
        }
    }

    #[test]
    fn observations_are_closed_and_never_accept_paths_or_implicit_success() {
        let event = |observation| json!({"type":"observed_step","seq":1,"observation":observation});
        assert!(
            serde_json::from_value::<Request>(event(json!({"kind":"checked","result":"passed"})))
                .is_ok()
        );
        for observation in [
            json!({"kind":"listed","path":"private"}),
            json!({"kind":"validated","valid":"true"}),
            json!({"kind":"checked","result":{"passed":null}}),
            json!({"kind":"checked","result":0}),
            json!({"kind":"checked","result":"skipped"}),
            json!({"kind":"bound"}),
        ] {
            assert!(serde_json::from_value::<Request>(event(observation)).is_err());
        }
    }
}
