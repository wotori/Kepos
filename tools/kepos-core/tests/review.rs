use kepos_core::policy::Strategy::{Once, Repair};
use kepos_core::workflow::{
    Observation::*, Request::*, Response::*, ReviewOutcome::*, Step::*, Workflow,
};

fn start(strategy: kepos_core::policy::Strategy, max_repairs: u8) -> Workflow {
    let mut flow = Workflow::default();
    assert_eq!(
        flow.handle(BeginReview {
            count: 2,
            strategy,
            max_repairs
        }),
        Some(Propose {
            seq: 1,
            step: BindSet,
            plan: None
        })
    );
    assert!(!flow.can_infer());
    flow
}

fn step(
    flow: &mut Workflow,
    seq: u8,
    observation: kepos_core::workflow::Observation,
    expected: kepos_core::workflow::Step,
) {
    assert_eq!(
        flow.handle(ObservedStep { seq, observation }),
        Some(Propose {
            seq: seq + 1,
            step: expected,
            plan: None
        })
    );
    assert_eq!(flow.can_infer(), matches!(expected, DraftMember { .. }));
}

fn drafts(flow: &mut Workflow) {
    step(
        flow,
        1,
        SetBound { count: 2 },
        DraftMember {
            index: 0,
            repair: false,
        },
    );
    step(
        flow,
        2,
        MemberReady {
            index: 0,
            revision: 1,
        },
        DraftMember {
            index: 1,
            repair: false,
        },
    );
    step(
        flow,
        3,
        MemberReady {
            index: 1,
            revision: 1,
        },
        VerifySet,
    );
}

#[test]
fn a_reverted_member_can_be_valid_with_changed_neighbors() {
    let mut flow = start(Repair, 3);
    drafts(&mut flow);
    for (seq, index, revision) in [(4, 0, 2), (6, 1, 2), (8, 0, 1)] {
        step(
            &mut flow,
            seq,
            SetFailed { index },
            DraftMember {
                index,
                repair: true,
            },
        );
        step(
            &mut flow,
            seq + 1,
            MemberReady { index, revision },
            VerifySet,
        );
    }
    assert_eq!(
        flow.handle(ObservedStep {
            seq: 10,
            observation: SetPassed {}
        }),
        Some(ReviewReceipt {
            seq: 11,
            count: 2,
            repairs: 3,
            outcome: Ready,
            publish: false
        })
    );
    assert!(flow.closed());
    assert!(
        flow.handle(ObservedStep {
            seq: 10,
            observation: SetPassed {}
        })
        .is_none()
    );
}

#[test]
fn cycles_stop_before_another_check_or_inference() {
    let mut flow = start(Repair, 5);
    drafts(&mut flow);
    let redo = DraftMember {
        index: 0,
        repair: true,
    };
    step(&mut flow, 4, SetFailed { index: 0 }, redo);
    step(
        &mut flow,
        5,
        MemberReady {
            index: 0,
            revision: 2,
        },
        VerifySet,
    );
    step(&mut flow, 6, SetFailed { index: 0 }, redo);
    assert_eq!(
        flow.handle(ObservedStep {
            seq: 7,
            observation: MemberReady {
                index: 0,
                revision: 1
            }
        }),
        Some(ReviewReceipt {
            seq: 8,
            count: 2,
            repairs: 2,
            outcome: Repeated,
            publish: false
        })
    );
    assert!(flow.closed() && !flow.can_infer());
}

#[test]
fn repairs_are_shared_and_never_granted_in_once_mode() {
    for (strategy, repairs) in [(Once, 0), (Repair, 1)] {
        let mut flow = start(strategy, 1);
        drafts(&mut flow);
        if repairs == 1 {
            step(
                &mut flow,
                4,
                SetFailed { index: 0 },
                DraftMember {
                    index: 0,
                    repair: true,
                },
            );
            step(
                &mut flow,
                5,
                MemberReady {
                    index: 0,
                    revision: 2,
                },
                VerifySet,
            );
        }
        let seq = 4 + 2 * repairs;
        assert_eq!(
            flow.handle(ObservedStep {
                seq,
                observation: SetFailed { index: 1 }
            }),
            Some(ReviewReceipt {
                seq: seq + 1,
                count: 2,
                repairs,
                outcome: Exhausted,
                publish: false
            })
        );
        assert!(flow.closed());
    }
}

#[test]
fn reject_invalid_limits_replay_and_untrusted_observations() {
    for (count, max_repairs) in [(1, 1), (7, 1), (2, 0), (2, 6)] {
        let mut flow = Workflow::default();
        assert!(
            flow.handle(BeginReview {
                count,
                strategy: Repair,
                max_repairs
            })
            .is_none()
        );
        assert!(flow.closed());
    }
    for (seq, observation) in [
        (1, SetBound { count: 2 }),
        (
            2,
            MemberReady {
                index: 1,
                revision: 1,
            },
        ),
        (
            2,
            MemberReady {
                index: 0,
                revision: 0,
            },
        ),
        (
            2,
            MemberReady {
                index: 0,
                revision: 2,
            },
        ),
        (2, SetPassed {}),
        (2, Validated { valid: true }),
    ] {
        let mut flow = start(Repair, 1);
        step(
            &mut flow,
            1,
            SetBound { count: 2 },
            DraftMember {
                index: 0,
                repair: false,
            },
        );
        assert!(flow.handle(ObservedStep { seq, observation }).is_none());
        assert!(flow.closed());
    }
    let mut flow = start(Repair, 1);
    drafts(&mut flow);
    assert!(
        flow.handle(ObservedStep {
            seq: 4,
            observation: SetFailed { index: 2 }
        })
        .is_none()
    );
    assert!(flow.closed());
    for invalid in [
        r#"{"type":"begin_review","count":2,"strategy":{"repair":null},"max_repairs":1}"#,
        r#"{"type":"observed_step","seq":4,"observation":{"kind":"set_passed","publish":true}}"#,
    ] {
        assert!(serde_json::from_str::<kepos_core::workflow::Request>(invalid).is_err());
    }
}
