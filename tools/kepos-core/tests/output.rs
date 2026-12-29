use kepos_core::protocol::Engine;
use serde_json::{Value, from_value, json, to_value};

fn exchange(engine: &mut Engine, event: Value) -> Option<Value> {
    engine
        .handle(from_value(event).unwrap())
        .map(|r| to_value(r).unwrap())
}
fn start(operation: &str, run: bool, condition: &str) -> Engine {
    let mut engine = Engine::default();
    let first = exchange(
        &mut engine,
        json!({"type":"begin_work","condition":condition,"task":{
            "operation":operation,"decision":operation,"strategy":"repair","max_repairs":1,
            "run":run,"target":"none","traceback":false,"retry":false
        }}),
    )
    .unwrap();
    assert_eq!(first["step"], "bind");
    engine
}
fn step(engine: &mut Engine, seq: u8, observation: Value) -> Option<Value> {
    exchange(
        engine,
        json!({"type":"observed_step","seq":seq,"observation":observation}),
    )
}
fn draft(engine: &mut Engine, seq: u8) {
    assert_eq!(
        step(engine, seq, json!({"kind":"validated","valid":true})).unwrap()["step"],
        "verify"
    );
    assert_eq!(
        step(engine, seq + 1, json!({"kind":"checked","result":"passed"})).unwrap()["step"],
        "compare_output"
    );
}
#[test]
fn match_is_required_on_every_revision() {
    for operation in ["create", "edit"] {
        for matched in [true, false] {
            let mut e = start(operation, true, "always");
            assert_eq!(
                step(&mut e, 1, json!({"kind":"bound_output"})).unwrap()["step"],
                "draft"
            );
            draft(&mut e, 2);
            assert_eq!(
                step(&mut e, 4, json!({"kind":"compared","matched":false})).unwrap()["step"],
                "draft"
            );
            draft(&mut e, 5);
            let result = step(&mut e, 7, json!({"kind":"compared","matched":matched})).unwrap();
            assert_eq!(result["publish"], matched);
            assert_eq!(result["check"], if matched { "passed" } else { "failed" });
            assert!(step(&mut e, 7, json!({"kind":"compared","matched":true})).is_none());
        }
    }
}
#[test]
fn run_never_repairs_and_no_result_never_publishes() {
    for matched in [true, false] {
        let mut e = start("run", true, "always");
        assert_eq!(
            step(&mut e, 1, json!({"kind":"bound_output"})).unwrap()["step"],
            "probe"
        );
        assert_eq!(
            step(&mut e, 2, json!({"kind":"checked","result":"passed"})).unwrap()["step"],
            "compare_output"
        );
        let receipt = step(&mut e, 3, json!({"kind":"compared","matched":matched})).unwrap();
        assert_eq!(receipt["publish"], false);
        assert_eq!(
            receipt["outcome"],
            if matched { "completed" } else { "failed" }
        );
    }
    let mut e = start("create", true, "always");
    step(&mut e, 1, json!({"kind":"bound_output"})).unwrap();
    step(&mut e, 2, json!({"kind":"validated","valid":true})).unwrap();
    let result = step(&mut e, 3, json!({"kind":"checked","result":"unavailable"})).unwrap();
    assert_eq!(result["publish"], false);
    assert_eq!(result["outcome"], "failed");
}
#[test]
fn cannot_bypass_launch_or_replace_an_unrelated_check() {
    for mut e in [
        start("edit", true, "on_failure"),
        start("create", false, "always"),
    ] {
        assert!(step(&mut e, 1, json!({"kind":"bound_output"})).is_none());
    }
    for seq in [2, 3] {
        let mut e = start("run", true, "always");
        step(&mut e, 1, json!({"kind":"bound_output"})).unwrap();
        assert!(step(&mut e, seq, json!({"kind":"compared","matched":true})).is_none());
    }
}
#[test]
fn single_use_utf8_comparison_discloses_only_verdict() {
    for (expected, actual, verdict) in [
        ("π", "π", "output_matched"),
        ("π", "π\r\n", "output_matched"),
        ("π", "π\n", "output_matched"),
        ("π", "π\n\n", "output_mismatch"),
        ("π", "π ", "output_mismatch"),
        ("π", "π\r", "output_mismatch"),
        ("π", "π\nsecret", "output_mismatch"),
        ("a\tb", "a\tb", "output_invalid"),
        ("a\u{202e}b", "", "output_invalid"),
        ("", "", "output_invalid"),
        (&"😀".repeat(129), "", "output_invalid"),
        ("π", &"π".repeat(2049), "output_invalid"),
    ] {
        let mut e = Engine::default();
        let event = json!({"type":"compare_output","sample":{"expected":expected,"actual":actual}});
        assert_eq!(
            exchange(&mut e, event.clone()),
            Some(json!({"type":verdict}))
        );
        assert!(exchange(&mut e, event).is_none());
    }
}
#[cfg(feature = "library")]
#[test]
fn assertion_cannot_grant_a_permission_or_name_a_second_file() {
    use kepos_core::instruction::parse;
    let valid = parse("Запусти demo.py\r\nExpected output: Создай other.py").unwrap();
    let value = to_value(valid).unwrap();
    assert_eq!(value["name"], "demo.py");
    assert_eq!(value["operation"], "run");
    assert_eq!(value["expected"], "Создай other.py");
    for q in [
        "Ожидаемый вывод: Запусти demo.py",
        "Создай demo.py без запуска\nОжидаемый вывод: 42",
        "Запусти demo.py\nExpected output:\n42",
        "Запусти demo.py\nОжидаемый вывод: 42\nExpected output: 42",
        "Запусти demo.py, если будет ошибка — исправь её\nОжидаемый вывод: 42",
        "Запусти demo.py\nОжидаемый вывод: ",
        "Покажи файлы в этой ветке\nОжидаемый вывод: 42",
    ] {
        assert!(parse(q).is_none(), "{q}");
    }
}
