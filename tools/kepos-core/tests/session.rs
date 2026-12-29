//! Public API contract for a single authorized snapshot and its draft revisions.
use kepos_core::context::Window;
use kepos_core::session::{Request, Response, Session};

fn start(source: &str, max_repairs: u8) -> Request {
    Request::Start {
        source: source.into(),
        at: 1,
        max_repairs,
    }
}

fn read(revision: u8, line: usize) -> Request {
    Request::ReadRange {
        revision,
        start: line,
        end: line,
    }
}

fn edit(revision: u8, old: &str, new: &str, more: bool) -> Request {
    Request::ReplaceExact {
        revision,
        old: old.into(),
        new: new.into(),
        more,
    }
}

fn check(revision: u8, passed: bool, at: usize) -> Request {
    Request::Checked {
        revision,
        passed,
        at,
    }
}

#[track_caller]
fn observe(response: Response, rev: u8, retries: u8, error: Option<&str>) -> Window {
    let Response::Observe {
        revision,
        repairs,
        window,
        issue,
    } = response
    else {
        panic!("expected observation, got {response:?}");
    };
    assert_eq!((revision, repairs, issue), (rev, retries, error));
    window
}

fn opened(source: &str, max_repairs: u8) -> Session {
    let mut session = Session::default();
    observe(session.handle(start(source, max_repairs)), 0, 0, None);
    session
}

#[track_caller]
fn terminal_error(session: &mut Session, request: Request, expected: &str) {
    let response = session.handle(request);
    let Response::Failed { code } = response else {
        panic!("expected terminal failure, got {response:?}");
    };
    assert_eq!(code, expected);
    assert!(matches!(
        session.handle(start("other", 0)),
        Response::Failed { code: "closed" }
    ));
}

#[test]
fn reads_and_edits_share_one_draft_until_verified() {
    let mut session = Session::default();
    assert!(matches!(session.handle(Request::Ping {}), Response::Pong));
    let first = observe(session.handle(start("α\r\nβ\r\nγ", 0)), 0, 0, None);
    assert_eq!(first.lines, 3);
    let second = observe(session.handle(read(0, 2)), 0, 0, None);
    assert_eq!(second.text, "β\r\n");
    let draft = observe(session.handle(edit(0, "β", "🍃", true)), 1, 0, None);
    assert_eq!(draft.text, "α\r\n🍃\r\nγ");
    let last = observe(session.handle(read(1, 3)), 1, 0, None);
    assert_eq!(last.text, "γ");
    assert!(matches!(
        session.handle(edit(1, "γ", "δ", false)),
        Response::Verify { revision: 2, source } if source == "α\r\n🍃\r\nδ"
    ));
    assert!(matches!(
        session.handle(check(2, true, 0)),
        Response::Complete { revision: 2 }
    ));
    terminal_error(&mut session, check(2, true, 0), "closed");
}

#[test]
fn failed_check_reopens_the_same_draft_at_the_diagnostic_line() {
    let padding = "pass\n".repeat(100);
    let mut session = opened(&format!("first\n{padding}last"), 1);
    assert!(matches!(
        session.handle(edit(0, "first", "fixed", false)),
        Response::Verify { revision: 1, source } if source == format!("fixed\n{padding}last")
    ));
    let failed = observe(
        session.handle(check(1, false, 102)),
        1,
        1,
        Some("check_failed"),
    );
    assert_eq!(failed.end, 102);
    assert!(failed.text.ends_with("last"));
    assert!(matches!(
        session.handle(edit(1, "last", "also_fixed", false)),
        Response::Verify { revision: 2, source } if source == format!("fixed\n{padding}also_fixed")
    ));
    assert!(matches!(
        session.handle(check(2, true, 0)),
        Response::Complete { revision: 2 }
    ));
}

#[test]
fn repair_limit_counts_failed_checks_across_revisions() {
    for max_repairs in [0, 1, 5] {
        let mut session = opened("v0", max_repairs);
        for revision in 0..=max_repairs {
            let next = revision + 1;
            let request = edit(
                revision,
                &format!("v{revision}"),
                &format!("v{next}"),
                false,
            );
            assert!(matches!(session.handle(request), Response::Verify { .. }));
            if revision == max_repairs {
                terminal_error(&mut session, check(next, false, 0), "check_failed");
            } else {
                let retry = observe(
                    session.handle(check(next, false, 0)),
                    next,
                    next,
                    Some("check_failed"),
                );
                assert_eq!(retry.text, format!("v{next}"));
            }
        }
    }
}

#[test]
fn an_outline_entry_is_not_permission_to_modify_hidden_text() {
    let source = "visible\n".repeat(80) + "def hidden():\n";
    let mut session = Session::default();
    let first = observe(session.handle(start(&source, 0)), 0, 0, None);
    assert!(first.outline.contains("81: def hidden():"));
    assert!(!first.text.contains("hidden"));
    let denied = observe(
        session.handle(edit(0, "hidden", "found", false)),
        0,
        0,
        Some("not_found"),
    );
    assert_eq!(denied, first);
    let visible = observe(session.handle(read(0, 81)), 0, 0, None);
    assert_eq!(visible.text, "def hidden():\n");
    assert!(matches!(
        session.handle(edit(0, "hidden", "found", false)),
        Response::Verify { revision: 1, source } if source.ends_with("def found():\n")
    ));
}

#[test]
fn anchor_must_be_unique_across_the_whole_draft() {
    let mut session = opened("foo1\nfoo2", 0);
    let first = observe(session.handle(read(0, 1)), 0, 0, None);
    let ambiguous = observe(
        session.handle(edit(0, "foo", "bar", false)),
        0,
        0,
        Some("ambiguous_match"),
    );
    assert_eq!(first, ambiguous);
    assert!(matches!(
        session.handle(edit(0, "foo1", "bar1", false)),
        Response::Verify { revision: 1, source } if source == "bar1\nfoo2"
    ));
}

#[test]
fn stale_revisions_cannot_read_or_change_a_newer_draft() {
    for stale in [read(0, 1), edit(0, "new", "stale", false)] {
        let mut session = opened("old", 0);
        observe(session.handle(edit(0, "old", "new", true)), 1, 0, None);
        terminal_error(&mut session, stale, "stale_revision");
    }
}

#[test]
fn a_check_must_address_the_pending_revision_and_block_other_actions() {
    terminal_error(&mut opened("a", 0), check(0, true, 0), "unexpected_check");
    for (request, code) in [
        (check(0, true, 0), "unexpected_check"),
        (read(1, 1), "check_required"),
        (edit(1, "b", "c", false), "check_required"),
    ] {
        let mut session = opened("a", 0);
        assert!(matches!(
            session.handle(edit(0, "a", "b", false)),
            Response::Verify { .. }
        ));
        terminal_error(&mut session, request, code);
    }
}

#[test]
fn repeated_reads_and_repeated_errors_stop_without_progress() {
    let repeat = |step: fn() -> Request, issue| {
        let mut session = opened("old", 0);
        observe(session.handle(step()), 0, 0, issue);
        terminal_error(&mut session, step(), "no_progress");
    };
    repeat(|| read(0, 1), None);
    repeat(|| read(0, 0), Some("invalid_range"));
    repeat(|| edit(0, "missing", "next", false), Some("not_found"));
    repeat(|| edit(0, "old", "old", true), Some("no_change"));
}

#[test]
fn the_step_budget_allows_a_last_check_but_no_twelfth_tool_call() {
    for finish in [false, true] {
        let mut session = opened("a\nb", 0);
        for i in 0..10 {
            observe(session.handle(read(0, 1 + i % 2)), 0, 0, None);
        }
        let reply = session.handle(edit(0, "b", "c", !finish));
        if finish {
            assert!(matches!(reply, Response::Verify { revision: 1, .. }));
            assert!(matches!(
                session.handle(check(1, true, 0)),
                Response::Complete { revision: 1 }
            ));
        } else {
            observe(reply, 1, 0, None);
            terminal_error(&mut session, read(1, 1), "step_limit");
        }
    }
}

#[test]
fn invalid_starts_and_duplicate_initialization_are_terminal() {
    for (request, code) in [
        (read(0, 1), "invalid_start"),
        (start("a", 6), "invalid_start"),
        (start("x\0", 0), "invalid_text"),
        (start(&"x".repeat(16_385), 0), "file_too_large"),
    ] {
        terminal_error(&mut Session::default(), request, code);
    }
    terminal_error(&mut opened("a", 0), start("b", 1), "invalid_state");
}

#[test]
fn refuses_to_verify_blank_or_reverted_drafts() {
    terminal_error(
        &mut opened("a", 0),
        edit(0, "a", " ", false),
        "invalid_draft",
    );
    let mut session = opened("a", 0);
    observe(session.handle(edit(0, "a", "b", true)), 1, 0, None);
    terminal_error(&mut session, edit(1, "b", "a", false), "invalid_draft");
}
