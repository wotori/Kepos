//! Public protocol boundary, independent of the Node adapter.
use kepos_core::protocol::{Engine, Request};
use serde_json::{Value, json};

fn call(engine: &mut Engine, event: Value) -> Option<Value> {
    let request: Request = serde_json::from_value(event).unwrap();
    engine
        .handle(request)
        .map(|r| serde_json::to_value(r).unwrap())
}

fn start() -> Value {
    json!({"type":"inference","settings":{
        "provider":"ollama","capacity":4096,"limit":512,"supported":true,
        "structured":false,"preview":true,"threads":null
    }})
}

#[test]
fn suppressed_output_never_crosses_the_response_boundary() {
    let mut engine = Engine::default();
    let config = call(&mut engine, start()).unwrap();
    assert_eq!(config["thinking"], false);
    let sample = json!({"message":{"content":"готово","thinking":"тест"},"done":true});
    let event = json!({"type":"provider_data","chunk":sample.to_string()});
    assert_eq!(
        call(&mut engine, event),
        Some(json!({"type":"provider_events","events":[],"outcome":null}))
    );
    let eof = json!({"type":"provider_end"});
    assert_eq!(
        call(&mut engine, eof.clone()),
        Some(json!({
            "type":"provider_events","events":[{"kind":"hidden","bytes":8},{"kind":"text","text":"готово"}],
            "outcome":{"status":"done","reason":"stop","prompt":null,"tokens":null}
        }))
    );
    assert!(call(&mut engine, eof).is_none());
}

#[test]
fn a_provider_cannot_skip_configuration_or_change_roles() {
    let bypass = json!({"type":"provider_start","provider":"ollama","preview":true});
    for event in [
        bypass.clone(),
        json!({"type":"provider_data","chunk":"{}\n"}),
        json!({"type":"provider_end"}),
    ] {
        assert!(call(&mut Engine::default(), event).is_none());
    }
    for event in [
        bypass,
        start(),
        json!({"type":"ping"}),
        json!({"type":"generate","purpose":"create","strategy":"once","max_repairs":0}),
        json!({"type":"reserve","probe":{"capacity":4096,"requested":512,"input":40,"remaining_pairs":0}}),
    ] {
        let mut engine = Engine::default();
        assert!(call(&mut engine, start()).is_some());
        assert!(call(&mut engine, event).is_none());
    }
}
