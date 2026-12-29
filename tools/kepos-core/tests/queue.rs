//! Public embedding API and the single-command protocol use identical decisions.
use kepos_core::jobs::State::{self, *};
use kepos_core::protocol::Engine;
use kepos_core::queue::{Action, Command, Decision, Entry, Operation, Prior, decide};
use serde_json::json;

fn submit(
    rows: &[Prior],
    explicit: Option<usize>,
    attached: bool,
    operation: Operation,
) -> Decision {
    decide(Command::Submit {
        rows: rows.to_vec(),
        operation,
        attached,
        explicit,
    })
    .unwrap()
}

const CREATE: Prior = Prior {
    state: Queued,
    operation: Operation::Create,
    matches: true,
};
const PAUSED: Entry = Entry {
    state: Paused,
    dependent: false,
};

#[test]
fn automatic_links_take_the_newest_active_producer_and_keep_binding_while_held() {
    let rows = [
        CREATE,
        Prior {
            operation: Operation::Edit,
            state: Paused,
            ..CREATE
        },
        Prior {
            state: Completed,
            ..CREATE
        },
        Prior {
            matches: false,
            ..CREATE
        },
        Prior {
            operation: Operation::Run,
            ..CREATE
        },
    ];
    for op in [Operation::Run, Operation::Edit] {
        assert_eq!(
            submit(&rows, None, false, op),
            Decision {
                action: Action::Hold,
                previous: Some(1)
            }
        );
        assert_eq!(submit(&rows, Some(2), false, op).previous, Some(2));
        for index in [3, 4, 5, usize::MAX] {
            assert_eq!(submit(&rows, Some(index), false, op).action, Action::Reject);
        }
        assert_eq!(submit(&rows, Some(0), true, op).action, Action::Reject);
        assert_eq!(submit(&rows, None, true, op).previous, None);
        assert_eq!(
            submit(&rows[2..], None, false, op),
            Decision {
                action: Action::Enqueue,
                previous: None
            }
        );
    }
    for op in [Operation::Create, Operation::Other] {
        assert_eq!(submit(&rows, Some(0), false, op).action, Action::Reject);
        assert_eq!(submit(&rows, None, false, op).previous, None);
    }
}

#[test]
fn interrupted_writes_block_both_directions_but_a_later_pause_does_not_block_an_earlier_one() {
    let resume = |states: &[State], index, confirmed, available| {
        decide(Command::Resume {
            rows: states
                .iter()
                .map(|&state| Entry { state, ..PAUSED })
                .collect(),
            index,
            confirmed,
            available,
        })
        .unwrap()
        .action
    };
    assert_eq!(resume(&[Paused], 0, false, true), Action::Reject);
    assert_eq!(resume(&[Running], 0, true, true), Action::NotPaused);
    assert_eq!(resume(&[Paused, Paused], 1, true, true), Action::Blocked);
    assert_eq!(resume(&[Paused, Paused], 0, true, true), Action::Resume);
    assert_eq!(resume(&[Unknown, Paused], 1, true, true), Action::Blocked);
    assert_eq!(resume(&[Paused, Unknown], 0, true, true), Action::Blocked);
    assert_eq!(
        resume(&[Completed, Paused], 1, true, false),
        Action::Reselect
    );
    assert_eq!(
        submit(
            &[Prior {
                state: Unknown,
                ..CREATE
            }],
            None,
            false,
            Operation::Other
        )
        .action,
        Action::Hold
    );
}

#[test]
fn cancellation_cannot_finalize_running_work_or_release_an_active_dependency() {
    for state in [
        Queued, Running, Paused, Completed, Failed, Unknown, NeedsInput, Cancelled,
    ] {
        let active = matches!(state, Queued | Running | Paused);
        let cancel = decide(Command::Cancel { state }).unwrap();
        assert_eq!(
            cancel.action,
            match state {
                Running => Action::Abort,
                Queued | Paused => Action::Cancel,
                _ => Action::Keep,
            }
        );
        let remove = |rows| decide(Command::Remove { rows, index: 0 }).unwrap().action;
        assert_eq!(
            remove(vec![Entry { state, ..PAUSED }]),
            if active {
                Action::Active
            } else {
                Action::Remove
            }
        );
        assert_eq!(
            remove(vec![
                Entry {
                    state: Completed,
                    ..PAUSED
                },
                Entry {
                    state,
                    dependent: true
                }
            ]),
            if active {
                Action::Dependent
            } else {
                Action::Remove
            }
        );
    }
}

#[test]
fn invalid_index_self_reference_and_overflow_have_no_decision() {
    for (rows, index) in [
        (vec![], 0),
        (vec![PAUSED], 1),
        (
            vec![Entry {
                dependent: true,
                ..PAUSED
            }],
            0,
        ),
        (vec![PAUSED; 65], 0),
    ] {
        assert!(decide(Command::Remove { rows, index }).is_none())
    }
    let full = Command::Submit {
        rows: vec![CREATE; 64],
        explicit: None,
        attached: false,
        operation: Operation::Run,
    };
    assert!(decide(full).is_none());
    assert_eq!(
        submit(&[CREATE; 63], None, false, Operation::Run).previous,
        Some(62)
    );
}

#[test]
fn wire_refuses_prompts_implicit_consent_numeric_states_and_reuse() {
    let call = |input| serde_json::from_value(json!({"type":"queue_control","input":input}));
    for bad in [
        json!({"type":"submit","operation":"other","attached":false,"rows":[]}),
        json!({"type":"cancel","state":1}),
        json!({"type":"cancel","state":{"queued":null}}),
        json!({"type":"remove","index":0,"rows":[{"state":"paused","dependent":false,"file":"x"}]}),
        json!({"type":"resume","index":0,"rows":[],"available":true}),
        json!({"type":"submit","operation":"edit","attached":false,"explicit":null,"rows":[],"question":"x"}),
    ] {
        assert!(call(bad).is_err());
    }
    let mut engine = Engine::default();
    let command = json!({"type":"submit","operation":"edit","attached":false,"explicit":null,
        "rows":[{"state":"running","operation":"create","matches":true}]});
    assert_eq!(
        serde_json::to_value(engine.handle(call(command.clone()).unwrap()).unwrap()).unwrap(),
        json!({"type":"controlled","decision":{"action":"enqueue","previous":0}})
    );
    assert!(engine.handle(call(command).unwrap()).is_none());
}
