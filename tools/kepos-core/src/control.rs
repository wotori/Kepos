//! A controller lives for one uninterrupted phase of an owner request.
//! A review can resume with nonzero host counters. Within a phase, calls
//! advance exactly once and neither the ceilings nor the plan may change.
//! No request carries file names, model output or permission tokens.

use crate::protocol::{ContextRequest, Response};
use crate::{admission, batch, intent, lineage, policy, recall, reservation, workflow};

#[derive(Default)]
pub struct Controller {
    last: Option<admission::Probe>,
    planned: bool,
    pending: Option<intent::Intent>,
    routed: bool,
    workflow: Option<workflow::Workflow>,
    batch: Option<batch::Batch>,
    closed: bool,
}

impl Controller {
    /// One workflow shares the router's budget. A legacy plan or batch
    /// cannot grant more steps after the task has started.
    pub fn workflow(&mut self, event: workflow::Request) -> Option<Response> {
        if self.closed || self.batch.is_some() || self.planned || self.pending.is_some() {
            self.closed = true;
            return None;
        }
        let flow = self.workflow.get_or_insert_default();
        let response = flow.handle(event);
        self.closed = response.is_none() || flow.closed();
        response.map(Response::Work)
    }

    /// The legacy batch protocol is exclusive with numbered workflows.
    /// Admission and token reservation still share this phase's limits.
    pub fn batch(&mut self, event: batch::Request) -> Option<Response> {
        if self.closed || self.planned || self.workflow.is_some() || self.pending.is_some() {
            self.closed = true;
            return None;
        }
        let response = self.batch.get_or_insert_default().handle(event);
        self.closed = !matches!(
            response,
            Some(batch::Response::DraftMember { .. } | batch::Response::CheckSet {})
        );
        response.map(Response::Batch)
    }

    pub fn handle(&mut self, event: ContextRequest) -> Option<Response> {
        if self.closed {
            return None;
        }
        // The optional instruction can be read once before admission.
        // It cannot reselect the operation or supply permissions.
        if let ContextRequest::RoutePrompt { preview } = event {
            if let Some(intent) = self.pending
                && !self.routed
                && self.last.is_none()
            {
                self.routed = true;
                return Some(Response::RoutePrompt(intent.route_prompt(preview)));
            }
            self.closed = true;
            return None;
        }
        if let ContextRequest::ConfirmIntent { decision } = event {
            let Some(start) = self
                .pending
                .take()
                .and_then(|intent| intent.confirm(decision))
            else {
                self.closed = true;
                return None;
            };
            return self.workflow(start);
        }
        if self.pending.is_some()
            && !matches!(
                event,
                ContextRequest::Reserve { .. } | ContextRequest::Admit { .. }
            )
        {
            self.closed = true;
            return None;
        }
        let can_infer = self
            .workflow
            .as_ref()
            .map(workflow::Workflow::can_infer)
            .or_else(|| self.batch.as_ref().map(batch::Batch::can_infer));
        if let Some(infer) = can_infer
            && (!infer
                || !matches!(
                    event,
                    ContextRequest::Reserve { .. }
                        | ContextRequest::ReserveTool { .. }
                        | ContextRequest::Admit { .. }
                ))
        {
            self.closed = true;
            return None;
        }
        let response = match event {
            ContextRequest::ResolveIntent { probe } if !self.planned && self.last.is_none() => {
                self.closed = true;
                let result = intent::resolve(probe)?;
                if let intent::Resolution::IntentReady { intent } = result {
                    self.pending = Some(intent);
                    self.closed = false;
                }
                Response::Intent(result)
            }
            ContextRequest::ResolveIntent { .. }
            | ContextRequest::ConfirmIntent { .. }
            | ContextRequest::RoutePrompt { .. } => {
                self.closed = true;
                return None;
            }
            ContextRequest::ChatPlan { preferences } => {
                self.closed = true;
                let plan = crate::chat::plan(preferences)?;
                Response::Chat(crate::protocol::ChatResponse::ChatReady { plan })
            }
            ContextRequest::ReserveTool { probe } => match reservation::reserve_tool(probe) {
                Some(decision) => Response::Context(decision),
                None => Response::Reduction(crate::protocol::Reduction::ReduceView {}),
            },
            ContextRequest::Reserve { probe } => Response::Context(reservation::reserve(probe)),
            ContextRequest::Recall { probe } => Response::Recall(recall::select(probe)),
            ContextRequest::Lineage { tree } => Response::Lineage(lineage::select(tree)),
            ContextRequest::Admit { probe } => {
                if let Some(last) = self.last
                    && (last.max_calls != probe.max_calls
                        || last.max_output != probe.max_output
                        || last.calls + 1 != probe.calls
                        || probe.output < last.output)
                {
                    self.closed = true;
                    return None;
                }
                let decision = admission::admit(probe);
                self.closed = !matches!(decision, admission::Decision::Allow { .. });
                self.last = Some(probe);
                Response::Admission(decision)
            }
            ContextRequest::Plan { task } => {
                if self.planned || self.batch.is_some() {
                    self.closed = true;
                    return None;
                }
                self.planned = true;
                let plan = policy::plan(task);
                self.closed = !matches!(plan, policy::Plan::Dispatch { .. });
                Response::Policy(plan)
            }
        };
        Some(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const RESUMED: admission::Probe = admission::Probe {
        calls: 2,
        output: 100,
        max_calls: 8,
        max_output: 600,
        requested: 1024,
        power_limit: 1024,
    };

    fn plan(decision: &str) -> ContextRequest {
        serde_json::from_value(json!({"type":"plan","task":{
            "operation":"edit","decision":decision,"strategy":"repair","max_repairs":1,
            "run":false,"traceback":false,"retry":false,"target":"matched"
        }}))
        .unwrap()
    }

    #[test]
    fn one_plan_and_decreasing_allowance_across_a_resumed_phase() {
        let mut ctl = Controller::default();
        assert!(matches!(
            ctl.handle(ContextRequest::Admit { probe: RESUMED }),
            Some(Response::Admission(admission::Decision::Allow {
                limit: 500
            }))
        ));
        assert!(matches!(
            ctl.handle(plan("edit")),
            Some(Response::Policy(policy::Plan::Dispatch { .. }))
        ));
        let next = admission::Probe {
            calls: 3,
            output: 475,
            ..RESUMED
        };
        assert!(matches!(
            ctl.handle(ContextRequest::Admit { probe: next }),
            Some(Response::Admission(admission::Decision::Allow {
                limit: 125
            }))
        ));
        assert!(ctl.handle(plan("edit")).is_none());
    }

    #[test]
    fn a_review_cannot_silently_change_to_another_task() {
        let start = || batch::Request::BeginSet {
            count: 2,
            max_repairs: 1,
        };
        let mut single = Controller::default();
        assert!(single.handle(plan("edit")).is_some());
        assert!(single.batch(start()).is_none());
        let mut review = Controller::default();
        assert!(review.batch(start()).is_some());
        assert!(
            review
                .handle(ContextRequest::Admit { probe: RESUMED })
                .is_some()
        );
        assert!(review.handle(plan("edit")).is_none());
    }

    #[test]
    fn reviews_forbid_model_calls_while_binding_or_verifying() {
        let start = || workflow::Request::BeginReview {
            count: 2,
            strategy: policy::Strategy::Repair,
            max_repairs: 1,
        };
        let admit = || ContextRequest::Admit { probe: RESUMED };
        let mut binding = Controller::default();
        binding.workflow(start()).unwrap();
        assert!(binding.handle(admit()).is_none());
        assert!(binding.workflow(start()).is_none());
        let mut verifying = Controller::default();
        verifying
            .batch(batch::Request::BeginSet {
                count: 2,
                max_repairs: 1,
            })
            .unwrap();
        for index in 0..2 {
            verifying
                .batch(batch::Request::MemberReady { index })
                .unwrap();
        }
        assert!(verifying.handle(admit()).is_none());
        assert!(verifying.batch(batch::Request::SetPassed {}).is_none());
        let mut mixed = Controller::default();
        mixed.workflow(start()).unwrap();
        assert!(
            mixed
                .batch(batch::Request::BeginSet {
                    count: 2,
                    max_repairs: 1
                })
                .is_none()
        );
    }

    #[test]
    fn a_denial_ends_the_phase() {
        let mut ctl = Controller::default();
        assert!(matches!(
            ctl.handle(plan("chat")),
            Some(Response::Policy(policy::Plan::Declined {}))
        ));
        assert!(
            ctl.handle(ContextRequest::Admit { probe: RESUMED })
                .is_none()
        );
        let mut ctl = Controller::default();
        let capped = admission::Probe {
            calls: 8,
            ..RESUMED
        };
        assert!(matches!(
            ctl.handle(ContextRequest::Admit { probe: capped }),
            Some(Response::Admission(admission::Decision::CallsExhausted {}))
        ));
        assert!(ctl.handle(plan("edit")).is_none());
    }

    #[test]
    fn replay_skipped_counter_and_changed_limits_stop_the_phase() {
        let next = admission::Probe {
            calls: 3,
            ..RESUMED
        };
        for probe in [
            RESUMED,
            admission::Probe { calls: 4, ..next },
            admission::Probe { output: 99, ..next },
            admission::Probe {
                max_calls: 9,
                ..next
            },
            admission::Probe {
                max_output: 601,
                ..next
            },
        ] {
            let mut ctl = Controller::default();
            assert!(
                ctl.handle(ContextRequest::Admit { probe: RESUMED })
                    .is_some()
            );
            assert!(ctl.handle(ContextRequest::Admit { probe }).is_none());
            assert!(ctl.handle(ContextRequest::Admit { probe: next }).is_none());
        }
    }
}
