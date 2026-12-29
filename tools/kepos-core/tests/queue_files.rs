#![cfg(feature = "library")]

use kepos_core::jobs::State;
use kepos_core::queue::{Action, Decision};
use kepos_core::queue_files::{Plan, Row, submit};

fn agent(question: &str, previous: Option<usize>) -> Row {
    Row {
        state: State::Queued,
        plan: Plan::agent(question),
        target: None,
        output: None,
        previous,
    }
}

fn chain() -> Vec<Row> {
    vec![
        agent("Создай текст.py без запуска", None),
        agent("Исправь его", Some(0)),
        agent("Исправь ещё раз", Some(1)),
        agent("Создай другой.py", None),
        agent("Запусти текст.py", Some(2)),
    ]
}

#[test]
fn the_latest_named_revision_can_be_an_unnamed_edit() {
    for (q, expected) in [
        ("Исправь текст.py", Some(2)),
        ("Запусти текст.py", Some(2)),
        ("Исправь другой.py", Some(3)),
        ("Исправь его", Some(3)),
        ("Исправь ~/текст.py", None),
        ("Запусти нет.py", None),
        ("Создай текст.py", None),
        ("Как изменить текст.py?", None),
    ] {
        assert_eq!(
            submit(Plan::agent(q), false, None, chain()),
            Some(Decision {
                action: Action::Enqueue,
                previous: expected
            }),
            "{q}"
        );
    }
}

#[test]
fn invalid_links_and_explicit_mismatches_never_pick_a_substitute() {
    let edit = || Plan::agent("Исправь текст.py");
    for i in [3, 4, 5] {
        assert_eq!(
            submit(edit(), false, Some(i), chain()).unwrap().action,
            Action::Reject
        );
    }
    assert_eq!(
        submit(edit(), true, Some(0), chain()).unwrap().action,
        Action::Reject
    );
    assert_eq!(submit(edit(), true, None, chain()).unwrap().previous, None);
    assert_eq!(
        submit(edit(), false, Some(0), chain()).unwrap().previous,
        Some(0)
    );
    let mut broken = chain();
    broken[1].previous = Some(2);
    assert!(submit(edit(), false, None, broken).is_none());
    assert!(
        submit(
            edit(),
            false,
            None,
            (0..64).map(|_| agent("Создай a.py", None)).collect()
        )
        .is_none()
    );
}

#[test]
fn live_receipt_and_pinned_target_have_distinct_roles() {
    let mut first = agent("Создай main.py", None);
    first.state = State::Completed;
    first.output = Some("main-2.py".into());
    let mut second = agent("Исправь его", Some(0));
    second.state = State::Paused;
    let mut pinned = agent("Исправь его", None);
    pinned.target = Some("second.py".into());
    let rows = vec![first, second, pinned];
    assert_eq!(
        submit(Plan::agent("Запусти main-2.py"), false, None, rows),
        Some(Decision {
            action: Action::Hold,
            previous: Some(1)
        })
    );
    let mut pinned = agent("Исправь его", None);
    pinned.target = Some("second.py".into());
    assert_eq!(
        submit(Plan::agent("Запусти second.py"), false, None, vec![pinned])
            .unwrap()
            .previous,
        Some(0)
    );
}

#[test]
fn recovery_cannot_grant_file_access_from_earlier_jobs() {
    assert!(Plan::agent("Исправь его без запуска").needs_file());
    assert!(Plan::agent("Run demo.py").needs_file());
    assert!(!Plan::agent("Покажи файлы в этой ветке").needs_file());
    assert!(!Plan::agent("Создай demo.py").needs_file());
    assert!(!Plan::other().needs_file());
}
