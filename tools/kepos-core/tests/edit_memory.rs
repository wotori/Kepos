use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, from_value, json, to_value};

fn send(e: &mut Engine, msg: Value) -> Value {
    to_value(e.handle(from_value::<Request>(msg).unwrap()).unwrap()).unwrap()
}
fn start(source: &str) -> Engine {
    let mut e = Engine::default();
    let msg = json!({"type":"start","source":source,"at":1,"max_repairs":2});
    assert_eq!(send(&mut e, msg)["type"], "observe");
    e
}
fn ask(e: &mut Engine, revision: u8, steps: u8, repairs: u8) -> Value {
    send(
        e,
        json!({"type":"edit_memory","revision":revision,"steps":steps,"repairs":repairs}),
    )
}
fn change(e: &mut Engine, revision: u8, old: &str, new: &str, more: bool) -> Value {
    send(
        e,
        json!({"type":"replace_exact","revision":revision,"old":old,"new":new,"more":more}),
    )
}
fn read(e: &mut Engine, revision: u8, line: u16) -> Value {
    send(
        e,
        json!({"type":"read_range","revision":revision,"start":line,"end":line}),
    )
}

#[test]
fn distant_substitutions_keep_the_failed_revision_without_granting_write_access() {
    let source = format!("a = 1\n{}b = 2\n", "# private\n".repeat(90));
    let mut e = start(&source);
    assert_eq!(change(&mut e, 0, "a = 1", "a = 3", true)["type"], "observe");
    assert_eq!(read(&mut e, 1, 92)["window"]["text"], "b = 2\n");
    let context = ask(&mut e, 1, 2, 0);
    let memory = &context["memory"];
    assert_eq!(
        memory["recent"],
        json!([{"revision":1,"old":"a = 1","new":"a = 3","clipped":false}])
    );
    assert_eq!(memory["visited"], json!([[1, 80]]));
    assert_eq!(memory["stepsLeft"], 9);
    assert!(!context.to_string().contains("private"));
    assert_eq!(
        change(&mut e, 1, "a = 3", "a = 4", false)["issue"],
        "not_found"
    );
    assert_eq!(change(&mut e, 1, "b = 2", "b = 3", false)["type"], "verify");
    send(
        &mut e,
        json!({"type":"checked","revision":2,"passed":false,"at":92}),
    );
    let second = ask(&mut e, 2, 4, 1);
    let memory = &second["memory"];
    assert_eq!(memory["changedAtByRevision"], json!([1, 92]));
    assert_eq!(memory["visited"], json!([]));
    assert_eq!(memory["failedRevision"], 2);
    assert_eq!(memory["repairsLeft"], 1);
    assert_eq!(memory["recent"].as_array().unwrap().len(), 2);
    change(&mut e, 2, "b = 3", "b = 4", true);
    assert_eq!(ask(&mut e, 3, 5, 1)["memory"]["failedRevision"], 2);
    assert_eq!(
        ask(&mut start(&source), 0, 0, 0)["memory"]["recent"],
        json!([])
    );
}

#[test]
fn memory_caps_unicode_excerpts_and_preserves_every_revision_location() {
    let prefix = "🌱".repeat(60);
    let line = |i: u8| format!("{prefix}光{i}\r\n");
    let mut e = start(&line(0));
    for n in 0..6 {
        assert_eq!(
            change(&mut e, n, &line(n), &line(n + 1), true)["type"],
            "observe"
        );
    }
    let summary = ask(&mut e, 6, 6, 0);
    let memory = &summary["memory"];
    assert_eq!(memory["changedAtByRevision"], json!([1, 1, 1, 1, 1, 1]));
    let recent = memory["recent"].as_array().unwrap();
    assert_eq!(recent.len(), 3);
    for (i, item) in recent.iter().enumerate() {
        assert_eq!(item["revision"], i + 4);
        assert_eq!(item["clipped"], true);
        assert_eq!(item["new"], format!("{}光{}\r\n", "🌱".repeat(15), i + 4));
    }
}

#[test]
fn only_one_summary_can_be_requested_before_each_step() {
    let mut e = start("a");
    assert_eq!(ask(&mut e, 0, 0, 0)["type"], "edit_summary");
    assert_eq!(ask(&mut e, 0, 0, 0)["code"], "stale_view");
    assert_eq!(ask(&mut e, 0, 0, 0)["code"], "closed");
    for (r, s, p) in [(1, 0, 0), (0, 1, 0), (0, 0, 1)] {
        assert_eq!(ask(&mut start("a"), r, s, p)["code"], "stale_view");
    }
    let mut e = start("a");
    send(
        &mut e,
        json!({"type":"compact_edit","revision":0,"steps":0,"repairs":0,"level":1}),
    );
    assert_eq!(ask(&mut e, 0, 0, 0)["code"], "stale_view");
    let mut e = start("a");
    change(&mut e, 0, "a", "b", false);
    assert_eq!(ask(&mut e, 1, 1, 0)["code"], "check_required");
}

#[test]
fn reading_memory_neither_consumes_nor_renews_a_tool_budget() {
    let mut e = start("a\nb\nc\nd\ne\n");
    for i in 0..11 {
        let summary = ask(&mut e, 0, i, 0);
        let memory = &summary["memory"];
        assert_eq!(memory["stepsLeft"], 11 - i);
        assert!(memory["visited"].as_array().unwrap().len() <= 3);
        assert_eq!(read(&mut e, 0, u16::from(i % 5) + 1)["type"], "observe");
    }
    assert_eq!(ask(&mut e, 0, 11, 0)["code"], "step_limit");
}

fn planned(source: &str) -> Value {
    json!({"type":"start_planned","source":source,"targets":[{"old":"X = 1","new":"X = 2"},{"old":"Y = 3","new":"Y = 4"}],"max_repairs":1})
}

#[test]
fn pending_goals_take_precedence_over_a_model_finish_and_are_rechecked_after_repairs() {
    let source = format!("X = 1\r\n{}  Y = 3\r\n", "# gap\r\n".repeat(98));
    let mut e = Engine::default();
    assert_eq!(send(&mut e, planned(&source))["type"], "observe");
    let pending = change(&mut e, 0, "X = 1", "X = 2", false);
    assert_eq!(pending["type"], "continue_edit");
    assert_eq!(pending["pending"], json!([1]));
    assert!(
        pending["window"]["text"]
            .as_str()
            .unwrap()
            .ends_with("Y = 3\r\n")
    );
    assert_eq!(change(&mut e, 1, "Y = 3", "Y = 4", false)["type"], "verify");
    send(
        &mut e,
        json!({"type":"checked","revision":2,"passed":false,"at":1}),
    );
    let regression = change(&mut e, 2, "X = 2", "X = 20", false);
    assert_eq!(regression["pending"], json!([0]));
    assert_eq!(
        change(&mut e, 3, "X = 20", "X = 2\n# corrected", false)["type"],
        "verify"
    );
    assert_eq!(
        send(
            &mut e,
            json!({"type":"checked","revision":4,"passed":true,"at":0})
        )["type"],
        "complete"
    );
}

#[test]
fn duplicate_missing_or_already_completed_literals_cannot_open_an_edit_plan() {
    for source in ["X = 1", "X = 1\nX = 1\nY = 3", "X = 1\nY = 3\nY = 4"] {
        assert_eq!(
            send(&mut Engine::default(), planned(source))["code"],
            "invalid_targets"
        );
    }
    let valid = "X = 1\nY = 3";
    for new in ["x", "X = 1", "Y = 3", "Y = 4", "X\n=2", "X = 2 "] {
        let mut msg = planned(valid);
        msg["targets"][0]["new"] = json!(new);
        assert_eq!(send(&mut Engine::default(), msg)["code"], "invalid_targets");
    }
    let mut e = Engine::default();
    send(&mut e, planned(valid));
    let wrong = change(&mut e, 0, "X = 1", "X = 1\n# X = 2", false);
    assert_eq!(wrong["pending"], json!([0, 1]));
    assert_eq!(
        send(
            &mut e,
            json!({"type":"checked","revision":1,"passed":true,"at":0})
        )["code"],
        "unexpected_check"
    );
}
