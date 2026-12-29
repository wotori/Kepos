use kepos_core::chat::{Formats, Length, Power, Preferences, Thinking, plan};
use kepos_core::protocol::{Engine, Request};
use serde_json::{from_value, json, to_value};

fn defaults() -> Preferences {
    Preferences {
        length: Length::Auto,
        tokens: None,
        power: Power::Standard,
        cpus: 6,
        thinking: Thinking::Off,
        formats: Formats::default(),
    }
}

#[test]
fn power_caps_both_custom_and_default_generation() {
    for (power, limit, threads) in [
        (Power::Standard, None, None),
        (Power::Plugged, None, Some(6)),
        (Power::Fast, Some(256), Some(6)),
        (Power::Balanced, Some(128), Some(4)),
        (Power::Eco, Some(64), Some(2)),
    ] {
        let p = Preferences {
            power,
            thinking: Thinking::Quiet,
            ..defaults()
        };
        let result = plan(p).unwrap();
        assert_eq!(
            (result.requested, result.limit, result.threads),
            (None, limit, threads)
        );
        assert_eq!(
            result.thinking,
            if limit.is_none() {
                Thinking::Quiet
            } else {
                Thinking::Off
            }
        );
        let low = plan(Preferences {
            cpus: 1,
            tokens: Some(12),
            length: Length::Detailed,
            ..p
        })
        .unwrap();
        assert_eq!(low.limit, Some(12));
        assert_eq!(low.threads, threads.map(|_| 1));
        assert_eq!(low.thinking, Thinking::Off);
        assert!(low.system.contains("подробно"));
    }
}

#[test]
fn style_and_hard_ceiling_are_independent() {
    for (length, requested) in [
        (Length::Auto, None),
        (Length::Short, Some(256)),
        (Length::Medium, Some(1024)),
        (Length::Detailed, Some(4096)),
    ] {
        let p = Preferences {
            length,
            thinking: Thinking::Preview,
            ..defaults()
        };
        let preset = plan(p).unwrap();
        assert_eq!(preset.requested, requested);
        for n in [1, 1023, 1024, 4096] {
            let custom = plan(Preferences {
                tokens: Some(n),
                ..p
            })
            .unwrap();
            assert_eq!(custom.system, preset.system);
            assert_eq!(custom.limit, Some(n));
            assert_eq!(
                custom.thinking,
                if n < 1024 {
                    Thinking::Off
                } else {
                    Thinking::Preview
                }
            );
        }
    }
}

#[test]
fn wire_selects_only_known_inputs_and_closes_on_reply() {
    let mut engine = Engine::default();
    let mut msg = json!({"type":"chat_plan","preferences":{"length":"medium","power":"eco","cpus":2,
        "thinking":"preview","formats":{"plot":false,"diagram":false,"math":false},"tokens":null}});
    let request = from_value(msg.clone()).unwrap();
    let reply = to_value(engine.handle(request).unwrap()).unwrap();
    assert_eq!(reply["type"], "chat_ready");
    assert_eq!(reply["plan"]["limit"], 64);
    assert_eq!(reply["plan"]["thinking"], "off");
    assert!(engine.handle(from_value(msg.clone()).unwrap()).is_none());
    for (key, value) in [
        ("length", json!("huge")),
        ("power", json!("turbo")),
        ("thinking", json!(true)),
        ("length", json!({"short":null})),
        ("model", json!("private")),
        ("question", json!("private")),
        ("system", json!("private")),
        ("tokens", json!(1.5)),
    ] {
        let mut bad = msg.clone();
        bad["preferences"][key] = value;
        assert!(from_value::<Request>(bad).is_err());
    }
    for (key, value) in [("tokens", 0), ("tokens", 4097), ("cpus", 0)] {
        let mut bad = msg.clone();
        bad["preferences"][key] = json!(value);
        assert!(Engine::default().handle(from_value(bad).unwrap()).is_none());
    }
    msg["preferences"]["formats"]["text"] = json!("private");
    assert!(from_value::<Request>(msg).is_err());
}

#[cfg(feature = "library")]
#[test]
fn native_hosts_detect_formats_from_the_current_request_only() {
    for (question, expected) in [
        ("RS-485 и RS-232", (false, false, false)),
        ("Как устроена философия Эпикура?", (false, false, false)),
        (
            "Построй график функции и покажи производную",
            (true, false, true),
        ),
        ("ГРАФИК y = 2", (true, false, false)),
        ("Нарисуй блок-схему", (false, true, false)),
        ("draw a flowchart in mermaid", (false, true, false)),
        ("explain mermaidish", (false, false, false)),
        (
            "plot function cos(x), LaTeX and Mermaid",
            (true, true, true),
        ),
    ] {
        let formats = Formats::detect(question);
        assert_eq!(
            (formats.plot, formats.diagram, formats.math),
            expected,
            "{question}"
        );
        let result = plan(Preferences {
            formats,
            ..defaults()
        })
        .unwrap();
        assert_eq!(
            (
                result.system.contains("plot"),
                result.system.contains("mermaid"),
                result.system.contains("LaTeX")
            ),
            expected
        );
        assert!(!result.system.contains(question));
    }
}
