use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, from_value, json, to_value};
fn send(e: &mut Engine, msg: Value) -> Value {
    to_value(e.handle(from_value::<Request>(msg).unwrap()).unwrap()).unwrap()
}
fn begin(source: &str) -> Value {
    json!({"type":"start_checklist","source":source,"request_units":40,"max_repairs":1,
    "goals":[{"start":2,"end":16,"symbol":"bonus"},{"start":18,"end":35,"symbol":"scale"}]})
}
fn patch(e: &mut Engine, revision: u8, old: &str, new: &str, more: bool) -> Value {
    send(
        e,
        json!({"type":"replace_exact","revision":revision,"old":old,"new":new,"more":more}),
    )
}
fn grade(e: &mut Engine, revision: u8, proof: Value) -> Value {
    send(
        e,
        json!({"type":"grade_goals","revision":revision,"proof":proof}),
    )
}

fn source() -> String {
    format!(
        "def bonus(n):\r\n    return n + 4\r\n{}def scale(n):\r\n    return n * 2\r\n",
        "# private filler\n".repeat(95)
    )
}
fn assess_first(e: &mut Engine) -> Value {
    let first = send(e, begin(&source()));
    assert_eq!(
        first["window"]["text"],
        "def bonus(n):\r\n    return n + 4\r\n"
    );
    let r = patch(e, 0, "n + 4", "n + 5", false);
    assert_eq!(r["type"], "assess_goals");
    r
}
#[test]
fn tight_context_keeps_the_planned_definition_for_large_functions() {
    let mut e = Engine::default();
    let src = format!(
        "{}def bonus(n):\n{}",
        "# header\n".repeat(75),
        "    n += 1\n".repeat(450)
    );
    send(&mut e, begin(&src));
    for level in 1..=3 {
        let r = send(
            &mut e,
            json!({"type":"compact_edit","revision":0,"steps":0,"repairs":0,"level":level}),
        );
        assert!(
            r["window"]["text"]
                .as_str()
                .unwrap()
                .contains("def bonus(n):")
        );
    }
}

#[test]
fn checks_all_goals_after_each_finish_and_rechecks_after_runtime_failure() {
    let mut e = Engine::default();
    let first = assess_first(&mut e);
    assert_eq!(
        first["assessment"]["properties"]["goal_1"]["enum"],
        json!([0, 1])
    );
    assert_eq!(
        first["assessment"]["properties"]["goal_2"]["enum"],
        json!([0])
    );
    assert!(!first.to_string().contains("private filler"));
    let next = grade(&mut e, 1, json!([1, 0]));
    assert_eq!(next["type"], "continue_goals");
    assert_eq!(next["pending"], json!([1]));
    assert_eq!(
        next["window"]["text"],
        "def scale(n):\r\n    return n * 2\r\n"
    );
    let second = patch(&mut e, 1, "n * 2", "n * 3", false);
    assert_eq!(
        second["assessment"]["properties"]["goal_2"]["enum"],
        json!([0, 2])
    );
    assert_eq!(
        second["assessment"]["changes"][1]["context"],
        "def scale(n):"
    );
    let check = grade(&mut e, 2, json!([1, 2]));
    assert_eq!(check["type"], "verify");
    assert_eq!(
        check["source"],
        source().replace("n + 4", "n + 5").replace("n * 2", "n * 3")
    );
    send(
        &mut e,
        json!({"type":"checked","revision":2,"passed":false,"at":2}),
    );
    let correction = patch(&mut e, 2, "n + 5", "5 + n", false);
    assert_eq!(correction["type"], "assess_goals");
    assert!(!correction.to_string().contains("n + 5"));
    assert_eq!(grade(&mut e, 3, json!([1, 2]))["type"], "verify");
    assert_eq!(
        send(
            &mut e,
            json!({"type":"checked","revision":3,"passed":true,"at":0})
        )["type"],
        "complete"
    );
}

#[test]
fn stale_unsolicited_missing_and_unrelated_evidence_close_the_session() {
    for (msg, code) in [
        (
            json!({"type":"checked","revision":1,"passed":true,"at":0}),
            "assessment_required",
        ),
        (
            json!({"type":"edit_memory","revision":1,"steps":1,"repairs":0}),
            "assessment_required",
        ),
        (
            json!({"type":"grade_goals","revision":0,"proof":[1,0]}),
            "stale_revision",
        ),
        (
            json!({"type":"grade_goals","revision":1,"proof":[1]}),
            "invalid_evidence",
        ),
        (
            json!({"type":"grade_goals","revision":1,"proof":[1,1]}),
            "invalid_evidence",
        ),
        (
            json!({"type":"grade_goals","revision":1,"proof":[2,0]}),
            "invalid_evidence",
        ),
    ] {
        let mut e = Engine::default();
        assess_first(&mut e);
        assert_eq!(send(&mut e, msg)["code"], code);
        assert_eq!(grade(&mut e, 1, json!([1, 0]))["code"], "closed");
    }
    let mut e = Engine::default();
    send(&mut e, begin(&source()));
    assert_eq!(
        grade(&mut e, 0, json!([0, 0]))["code"],
        "assessment_required"
    );
}

#[test]
fn another_incomplete_proposal_must_make_progress() {
    let mut e = Engine::default();
    assess_first(&mut e);
    grade(&mut e, 1, json!([1, 0]));
    patch(&mut e, 1, "n * 2", "n * 4", false);
    assert_eq!(grade(&mut e, 2, json!([1, 0]))["code"], "no_progress");
}

#[test]
fn spans_are_bounded_ordered_and_cannot_supply_a_path_or_command() {
    for g in [
        json!({"start":12,"end":32,"symbol":"b"}),
        json!({"start":20,"end":41,"symbol":"b"}),
        json!({"start":20,"end":20,"symbol":"b"}),
        json!({"start":20,"end":25,"symbol":"../p"}),
        json!({"start":20,"end":25,"symbol":"run me"}),
    ] {
        let mut start = begin(&source());
        start["goals"][1] = g;
        assert_eq!(send(&mut Engine::default(), start)["code"], "invalid_goals");
    }
    for n in [0, 5] {
        let mut start = begin(&source());
        start["goals"] = Value::Array(
            (0..n)
                .map(|i| json!({"start":4*i,"end":4*i+3,"symbol":""}))
                .collect(),
        );
        assert_eq!(send(&mut Engine::default(), start)["code"], "invalid_goals");
    }
}

#[test]
fn compares_current_snapshots_across_insertions_deletions_and_partial_edits() {
    let mut e = Engine::default();
    let src = "top\nx\nbody\nold\nend\n";
    let view = send(&mut e, begin(src));
    assert_eq!(view["type"], "observe");
    assert_eq!(patch(&mut e, 0, "x\n", "", true)["type"], "observe");
    assert_eq!(
        patch(&mut e, 1, "old", "intermediate", true)["type"],
        "observe"
    );
    let result = patch(&mut e, 2, "intermediate", "new\nextra", false);
    let changes = &result["assessment"]["changes"];
    assert_eq!(changes[0]["before"], "x\n");
    assert_eq!(changes[0]["after"], "");
    assert_eq!(changes[1]["original_line"], 4);
    assert_eq!(changes[1]["line"], 3);
    assert_eq!(changes[1]["after"], "new\nextra\n");
    assert!(!result.to_string().contains("intermediate"));
    assert_eq!(
        grade(&mut e, 3, json!([1, 2]))["source"],
        "top\nbody\nnew\nextra\nend\n"
    );
}

#[test]
fn goal_approval_cannot_bypass_existing_review_or_host_validation() {
    let mut e = Engine::default();
    send(&mut e, json!({"type":"enable_review","parallel":false}));
    send(&mut e, begin("a\n"));
    patch(&mut e, 0, "a", "b", false);
    assert_eq!(grade(&mut e, 1, json!([1, 1]))["type"], "verify");
    assert_eq!(
        send(
            &mut e,
            json!({"type":"checked","revision":1,"passed":true,"at":0})
        )["code"],
        "review_required"
    );
}
