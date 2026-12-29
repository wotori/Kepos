use kepos_core::generation::{Generation, Purpose, Request, Response, Strategy, Verdict};
use kepos_core::protocol;

fn start(purpose: Purpose, strategy: Strategy, max_repairs: u8) -> Generation {
    let mut machine = Generation::default();
    let first = machine.handle(Request::Generate {
        purpose,
        strategy,
        max_repairs,
    });
    assert!(matches!(
        first,
        Response::Draft {
            attempt: 0,
            part: 1,
            checkpoint: None,
            ..
        }
    ));
    machine
}

fn submit(raw: &str, truncated: bool) -> Request {
    Request::Submit {
        raw: raw.into(),
        truncated,
    }
}

#[test]
fn rejects_positional_and_extra_output_fields() {
    for raw in [
        r#"["data"]"#,
        r#"{"source":"x","command":"no"}"#,
        r#"{"source":"a","source":"b"}"#,
        r#"{"source":"a\u0000b"}"#,
    ] {
        let mut machine = start(Purpose::Create, Strategy::Once, 0);
        assert!(matches!(
            machine.handle(submit(raw, false)),
            Response::Failed {
                code: "invalid_output"
            }
        ));
        assert!(matches!(
            machine.handle(submit("{}", false)),
            Response::Failed { code: "closed" }
        ));
    }
}

#[test]
fn rejects_steps_out_of_order_or_without_a_check() {
    let mut machine = start(Purpose::Create, Strategy::Repair, 1);
    assert!(matches!(
        machine.handle(Request::Inspected {
            verdict: Verdict::Passed
        }),
        Response::Failed {
            code: "invalid_state"
        }
    ));
    let mut machine = start(Purpose::Edit, Strategy::Once, 0);
    let response = machine.handle(submit(r#"{"source":"ok"}"#, false));
    assert!(matches!(response, Response::Verify { .. }));
    assert!(matches!(
        machine.handle(submit("{}", false)),
        Response::Failed {
            code: "invalid_state"
        }
    ));
}

#[test]
fn member_may_only_assemble_and_must_not_own_retries() {
    let mut machine = Generation::default();
    assert!(matches!(
        machine.handle(Request::Generate {
            purpose: Purpose::Member,
            strategy: Strategy::Repair,
            max_repairs: 1
        }),
        Response::Failed {
            code: "invalid_limits"
        }
    ));
    let mut machine = start(Purpose::Member, Strategy::Repair, 0);
    assert!(matches!(machine.handle(submit(r#"{"source":"x\nb"#, true)),
        Response::Draft { part: 2, checkpoint:Some(c), .. } if c.tail == "x\n"));
    assert!(matches!(machine.handle(submit(r#"{"source":"b"}"#,false)),
        Response::Assembled{source} if source=="x\nb"));
    assert!(matches!(
        machine.handle(Request::Inspected {
            verdict: Verdict::Passed
        }),
        Response::Failed { code: "closed" }
    ));
}

#[test]
fn no_check_for_an_edit_is_terminal_even_with_retries_left() {
    let mut machine = start(Purpose::Edit, Strategy::Repair, 5);
    machine.handle(submit(r#"{"source":"ok"}"#, false));
    assert!(matches!(
        machine.handle(Request::Inspected {
            verdict: Verdict::Unavailable
        }),
        Response::Failed {
            code: "check_unavailable"
        }
    ));
}

#[test]
fn rejects_a_change_of_executor_mid_stream() {
    let mut engine = protocol::Engine::default();
    let event = serde_json::from_str(
        r#"{"type":"generate","purpose":"create","strategy":"repair","max_repairs":1}"#,
    )
    .unwrap();
    assert!(engine.handle(event).is_some());
    let event =
        serde_json::from_str(r#"{"type":"start","source":"no","at":1,"max_repairs":1}"#).unwrap();
    assert!(engine.handle(event).is_none());
}

#[test]
fn repair_resets_prefix_but_never_resets_global_call_budget() {
    let mut machine = start(Purpose::Create, Strategy::Repair, 5);
    for attempt in 0..3 {
        for line in ["one", "two", "three"] {
            let cut = format!("{{\"source\":\"{line}\\n");
            let next = machine.handle(submit(&cut, true));
            assert!(matches!(
                next,
                Response::Draft {
                    checkpoint: Some(_),
                    ..
                }
            ));
        }
        let candidate = machine.handle(submit(r#"{"source":"four"}"#, false));
        assert!(matches!(candidate,Response::Verify{ source } if source=="one\ntwo\nthree\nfour"));
        let next = machine.handle(Request::Inspected {
            verdict: Verdict::Failed,
        });
        if attempt < 2 {
            assert!(matches!(
                next,
                Response::Draft {
                    part: 1,
                    checkpoint: None,
                    ..
                }
            ));
        } else {
            assert!(matches!(next, Response::Failed { code: "step_limit" }));
        }
    }
}
