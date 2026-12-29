//! Sequence one owner-approved set. The host retains the ordered files,
//! runs whole-set checks, and requires separate approval before publication.

use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    BeginSet { count: u8, max_repairs: u8 },
    MemberReady { index: u8 },
    SetPassed {},
    SetFailed { index: u8 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    DraftMember { index: u8, repair: bool },
    CheckSet {},
    PreviewReady {},
    SetStopped {},
}

/// Compatibility adapter for callers without sequence or draft IDs.
/// An old client has no evidence of repetition, so each draft is distinct.
#[derive(Default)]
pub struct Batch {
    flow: crate::workflow::Workflow,
    seq: u8,
    versions: [u8; 6],
    closed: bool,
}

impl Batch {
    pub(super) fn can_infer(&self) -> bool {
        !self.closed && self.flow.can_infer()
    }

    pub fn handle(&mut self, event: Request) -> Option<Response> {
        if self.closed {
            return None;
        }
        let result = self.forward(event);
        self.closed = result.is_none() || self.flow.closed();
        result
    }

    fn forward(&mut self, event: Request) -> Option<Response> {
        use crate::policy::Strategy;
        use crate::workflow::{
            Observation, Request as Input, Response as Reply, ReviewOutcome, Step,
        };
        let observation = match event {
            Request::BeginSet { count, max_repairs } => {
                let first = self.flow.handle(Input::BeginReview {
                    count,
                    strategy: if max_repairs == 0 {
                        Strategy::Once
                    } else {
                        Strategy::Repair
                    },
                    max_repairs: max_repairs.max(1),
                })?;
                let Reply::Propose {
                    seq,
                    step: Step::BindSet,
                    ..
                } = first
                else {
                    return None;
                };
                self.seq = seq;
                Observation::SetBound { count }
            }
            Request::MemberReady { index } => {
                let version = self.versions.get_mut(usize::from(index))?;
                *version = version.checked_add(1)?;
                Observation::MemberReady {
                    index,
                    revision: *version,
                }
            }
            Request::SetPassed {} => Observation::SetPassed {},
            Request::SetFailed { index } => Observation::SetFailed { index },
        };
        match self.flow.handle(Input::ObservedStep {
            seq: self.seq,
            observation,
        })? {
            Reply::Propose { seq, step, .. } => {
                self.seq = seq;
                match step {
                    Step::DraftMember { index, repair } => {
                        Some(Response::DraftMember { index, repair })
                    }
                    Step::VerifySet => Some(Response::CheckSet {}),
                    _ => None,
                }
            }
            Reply::ReviewReceipt {
                outcome: ReviewOutcome::Ready,
                publish: false,
                ..
            } => Some(Response::PreviewReady {}),
            Reply::ReviewReceipt { publish: false, .. } => Some(Response::SetStopped {}),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Batch, Request, Request::*, Response, Response::*};
    use serde_json::json;

    fn start(count: u8, max_repairs: u8) -> Batch {
        let mut batch = Batch::default();
        assert_eq!(
            batch.handle(BeginSet { count, max_repairs }),
            Some(DraftMember {
                index: 0,
                repair: false
            })
        );
        batch
    }

    fn checking(count: u8, max_repairs: u8) -> Batch {
        let mut batch = start(count, max_repairs);
        for index in 0..count {
            let response = batch.handle(MemberReady { index });
            if index + 1 < count {
                assert_eq!(
                    response,
                    Some(DraftMember {
                        index: index + 1,
                        repair: false
                    })
                );
            } else {
                assert_eq!(response, Some(CheckSet {}));
            }
        }
        batch
    }

    #[test]
    fn previews_require_all_members_and_one_successful_check() {
        for count in 2..=6 {
            let mut batch = checking(count, 0);
            assert_eq!(batch.handle(SetPassed {}), Some(PreviewReady {}));
            assert_eq!(batch.handle(SetPassed {}), None);
            assert_eq!(
                batch.handle(BeginSet {
                    count,
                    max_repairs: 1
                }),
                None
            );
        }
    }

    #[test]
    fn each_repair_redrafts_only_the_failed_member_then_checks_the_entire_set() {
        let mut batch = checking(6, 2);
        for index in [4, 0] {
            assert_eq!(
                batch.handle(SetFailed { index }),
                Some(DraftMember {
                    index,
                    repair: true
                })
            );
            assert_eq!(batch.handle(MemberReady { index }), Some(CheckSet {}));
        }
        assert_eq!(batch.handle(SetPassed {}), Some(PreviewReady {}));
    }

    #[test]
    fn repair_budget_is_shared_across_files_including_repeated_failures() {
        for max_repairs in 0..=5 {
            let mut batch = checking(3, max_repairs);
            for &index in [1, 1, 2, 0, 0].iter().take(max_repairs.into()) {
                assert_eq!(
                    batch.handle(SetFailed { index }),
                    Some(DraftMember {
                        index,
                        repair: true
                    })
                );
                assert_eq!(batch.handle(MemberReady { index }), Some(CheckSet {}));
            }
            assert_eq!(batch.handle(SetFailed { index: 2 }), Some(SetStopped {}));
            assert_eq!(batch.handle(SetPassed {}), None);
        }
    }

    #[test]
    fn invalid_start_is_terminal() {
        for event in [
            BeginSet {
                count: 0,
                max_repairs: 1,
            },
            BeginSet {
                count: 1,
                max_repairs: 1,
            },
            BeginSet {
                count: 7,
                max_repairs: 1,
            },
            BeginSet {
                count: 2,
                max_repairs: 6,
            },
            MemberReady { index: 0 },
            SetPassed {},
        ] {
            let mut batch = Batch::default();
            assert_eq!(batch.handle(event), None);
            assert_eq!(
                batch.handle(BeginSet {
                    count: 2,
                    max_repairs: 0
                }),
                None
            );
        }
    }

    #[test]
    fn a_bad_index_duplicate_or_early_verdict_cannot_resume() {
        for event in [
            MemberReady { index: 0 },
            MemberReady { index: 2 },
            BeginSet {
                count: 2,
                max_repairs: 1,
            },
            SetFailed { index: 0 },
            SetPassed {},
        ] {
            let mut batch = start(3, 1);
            batch.handle(MemberReady { index: 0 });
            assert_eq!(batch.handle(event), None);
            assert_eq!(batch.handle(MemberReady { index: 1 }), None);
        }
        let mut repair = checking(2, 1);
        repair.handle(SetFailed { index: 1 });
        assert_eq!(repair.handle(MemberReady { index: 0 }), None);
        assert_eq!(repair.handle(MemberReady { index: 1 }), None);
        let mut no_retries = checking(2, 0);
        assert_eq!(no_retries.handle(SetFailed { index: 2 }), None);
        assert_eq!(no_retries.handle(SetPassed {}), None);
    }

    #[test]
    fn transport_uses_indices_without_paths_or_contents() {
        let begin: Request = serde_json::from_value(json!({
            "type":"begin_set", "count":2, "max_repairs":1
        }))
        .unwrap();
        let reply: Response = Batch::default().handle(begin).unwrap();
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({"type":"draft_member", "index":0, "repair":false})
        );
        for wire in [
            json!({"type":"member_ready", "index":0, "source":"text"}),
            json!({"type":"set_failed", "index":1, "path":"file.py"}),
            json!({"type":"set_passed", "publish":true}),
            json!({"type":"member_ready", "index":-1}),
        ] {
            assert!(serde_json::from_value::<Request>(wire).is_err());
        }
    }
}
