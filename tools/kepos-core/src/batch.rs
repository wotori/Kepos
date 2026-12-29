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

#[derive(Default)]
pub struct Batch {
    // The last instruction determines which acknowledgement is valid.
    // None means no instruction has ever been issued.
    last: Option<Response>,
    count: u8,
    repairs_left: u8,
}

impl Batch {
    /// Invalid or out-of-order input permanently closes this batch.
    pub fn handle(&mut self, event: Request) -> Option<Response> {
        use Request::*;
        use Response::*;

        let next = match (self.last, event) {
            (None, BeginSet { count, max_repairs })
                if (2..=6).contains(&count) && max_repairs <= 5 =>
            {
                self.count = count;
                self.repairs_left = max_repairs;
                DraftMember {
                    index: 0,
                    repair: false,
                }
            }
            (Some(DraftMember { index, repair }), MemberReady { index: ready })
                if ready == index =>
            {
                if repair || index + 1 == self.count {
                    CheckSet {}
                } else {
                    DraftMember {
                        index: index + 1,
                        repair: false,
                    }
                }
            }
            (Some(CheckSet {}), SetPassed {}) => PreviewReady {},
            (Some(CheckSet {}), SetFailed { index }) if index < self.count => {
                if self.repairs_left == 0 {
                    SetStopped {}
                } else {
                    self.repairs_left -= 1;
                    DraftMember {
                        index,
                        repair: true,
                    }
                }
            }
            _ => {
                self.last = Some(SetStopped {});
                return None;
            }
        };
        self.last = Some(next);
        Some(next)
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
