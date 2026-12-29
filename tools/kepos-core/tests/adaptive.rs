use kepos_core::protocol::{Engine, Request};
use kepos_core::reservation::{Decision, Probe, reserve_tool};
use serde_json::{Value, from_value, json, to_value};

fn exchange(engine: &mut Engine, event: Value) -> Value {
    to_value(
        engine
            .handle(from_value::<Request>(event).unwrap())
            .unwrap(),
    )
    .unwrap()
}

#[test]
fn reserve_history_first_then_protect_space_for_one_call() {
    let probe = Probe {
        capacity: 1024,
        input: 1050,
        requested: 512,
        remaining_pairs: 0,
    };
    assert_eq!(
        reserve_tool(Probe {
            remaining_pairs: 1,
            ..probe
        }),
        Some(Decision::DropPair {})
    );
    assert_eq!(reserve_tool(probe), None);
    assert_eq!(
        reserve_tool(Probe {
            input: 684,
            ..probe
        }),
        None
    );
    assert_eq!(
        reserve_tool(Probe {
            input: 683,
            ..probe
        }),
        Some(Decision::Fit { limit: 341 })
    );
    assert_eq!(
        reserve_tool(Probe {
            input: 800,
            requested: 120,
            ..probe
        }),
        Some(Decision::Fit { limit: 120 })
    );
    assert_eq!(
        reserve_tool(Probe {
            input: u64::MAX,
            ..probe
        }),
        Some(Decision::TooLong {})
    );
}

fn start() -> (Engine, String) {
    let mut e = Engine::default();
    let source = format!(
        "first = 1\r\n{}变量 = '🌸'\r\n{}last = 0\r\n",
        "# foo\r\n".repeat(75),
        "# bar\r\n".repeat(75)
    );
    assert_eq!(
        exchange(
            &mut e,
            json!({"type":"start","source":source,"at":1,"max_repairs":1})
        )["type"],
        "observe"
    );
    (e, source)
}

fn reduce(e: &mut Engine, revision: u8, steps: u8, repairs: u8, level: u8) -> Value {
    exchange(
        e,
        json!({"type":"compact_edit","revision":revision,"steps":steps,"repairs":repairs,"level":level}),
    )
}

#[test]
fn search_anchor_limits_edit_authority_and_keeps_complete_lines() {
    let (mut e, source) = start();
    let mut observed = exchange(
        &mut e,
        json!({"type":"find_text","needle":"🌸","start":1,"revision":0}),
    );
    for level in 1..=3 {
        let next = reduce(&mut e, 0, 1, 0, level);
        assert_eq!(next["type"], "reduced_edit");
        assert!(
            observed["window"]["text"]
                .as_str()
                .unwrap()
                .contains(next["window"]["text"].as_str().unwrap())
        );
        observed = next;
    }
    assert_eq!(observed["window"]["text"], "变量 = '🌸'\r\n");
    assert_eq!(observed["window"]["start"], 77);
    let miss = exchange(
        &mut e,
        json!({"type":"replace_exact","revision":0,"old":"# foo","new":"# no","more":false}),
    );
    assert_eq!(miss["issue"], "not_found");
    let done = exchange(
        &mut e,
        json!({"type":"replace_exact","revision":0,"old":"🌸","new":"花","more":false}),
    );
    assert_eq!(done["source"], source.replace("🌸", "花"));
}

#[test]
fn diagnostics_retarget_the_view_without_losing_revision_positions() {
    let (mut e, _) = start();
    let done = exchange(
        &mut e,
        json!({"type":"replace_exact","revision":0,"old":"first","new":"start","more":false}),
    );
    assert_eq!(done["type"], "verify");
    exchange(
        &mut e,
        json!({"type":"checked","revision":1,"passed":false,"at":153}),
    );
    for level in 1..=3 {
        let reply = reduce(&mut e, 1, 1, 1, level);
        assert_eq!(reply["changes"], json!([1]));
        if level == 3 {
            assert_eq!(reply["window"]["text"], "last = 0\r\n");
        }
    }
    assert_eq!(reduce(&mut e, 1, 1, 1, 4)["code"], "stale_view");
}

#[test]
fn old_observations_cannot_reduce_new_views_or_pending_checks() {
    for (revision, steps, repairs, level) in
        [(0, 1, 0, 1), (1, 0, 0, 1), (0, 0, 1, 1), (0, 0, 0, 2)]
    {
        let (mut e, _) = start();
        assert_eq!(
            reduce(&mut e, revision, steps, repairs, level)["code"],
            "stale_view"
        );
    }
    let (mut e, _) = start();
    exchange(
        &mut e,
        json!({"type":"replace_exact","revision":0,"old":"first","new":"start","more":false}),
    );
    assert_eq!(reduce(&mut e, 1, 1, 0, 1)["code"], "check_required");
}

#[test]
fn reduce_continuation_does_not_truncate_draft_or_reset_budget() {
    let mut e = Engine::default();
    exchange(
        &mut e,
        json!({"type":"generate","purpose":"create","strategy":"repair","max_repairs":1}),
    );
    let suffix = "    return '🌸'\r\n\r\n";
    let prefix = format!("def demo():\r\n{}{suffix}", "    x = 1\r\n".repeat(210));
    let mut raw = json!({"source":prefix}).to_string();
    raw.truncate(raw.len() - 2);
    raw.push_str("unfinished");
    let mut before =
        exchange(&mut e, json!({"type":"submit","raw":raw,"truncated":true}))["checkpoint"].clone();
    for level in 1..=3 {
        let next = exchange(
            &mut e,
            json!({"type":"compact_draft","attempt":0,"part":2,"level":level}),
        );
        assert_eq!(next["type"], "reduced_draft");
        let checkpoint = &next["checkpoint"];
        assert_eq!(checkpoint["completedLines"], 213);
        assert_eq!(
            checkpoint["remainingCharacters"],
            16384 - prefix.encode_utf16().count()
        );
        assert!(
            before["tail"]
                .as_str()
                .unwrap()
                .ends_with(checkpoint["tail"].as_str().unwrap())
        );
        before = checkpoint.clone();
    }
    assert_eq!(before["tail"], suffix);
    let result = exchange(
        &mut e,
        json!({"type":"submit","raw":json!({"source":"demo()\n"}).to_string(),"truncated":false}),
    );
    assert_eq!(result["source"], prefix + "demo()\n");
    let retry = exchange(&mut e, json!({"type":"inspected","verdict":"failed"}));
    assert_eq!(retry["attempt"], 1);
    assert_eq!(retry["part"], 1);
    assert!(retry["checkpoint"].is_null());
    assert_eq!(
        exchange(
            &mut e,
            json!({"type":"compact_draft","attempt":0,"part":2,"level":1})
        )["type"],
        "failed"
    );
}
