#![cfg(feature = "library")]
use kepos_core::library::transfer::{self, Error, Ids, export, import, parse};
use serde_json::{Value, json};

fn sample() -> Value {
    json!({
        "format":"kepos.tree/v2","title":"Сигнал 信号",
        "turns":[
            {"id":"q1","question":"Почему?","answer":"🌿 **Земля**","branch":"root",
             "ideas":[{"text":"Заземление","quote":"Земля","start":5}]},
            {"id":"q2","question":"电缆","answer":"Да","branch":"b1","ideas":[]},
            {"id":"q3","question":"跟进","answer":"","branch":"root"},
            {"id":"q4","question":"Далее","answer":"Да","branch":"b2"}
        ],
        "branches":[
           {"id":"b1","parent":"root","at":"q1","title":"Кабель","side":"answer","start":3,"quote":"Земля"},
           {"id":"b2","parent":"root","folder":"b1","at":"q1","title":"Сравнение","side":"question","start":0,"quote":"Почему?"},
           {"id":"b3","parent":"b2","variant":true,"at":"q4","title":"Вариант","side":"answer","start":0,"quote":"Да"}
        ],
        "topics":[{"title":"Основы","turns":["q1","q4"]}],
        "view":{"layout":"crown","structure":"topics"}
    })
}
fn ids() -> Ids {
    Ids {
        id: "local".into(),
        turns: (1..=4).map(|i| format!("local-q{i}")).collect(),
        branches: (1..=3).map(|i| format!("local-b{i}")).collect(),
    }
}

#[test]
fn round_trip_remaps_every_reference_and_preserves_partial_topics() {
    let doc = sample();
    let mut chat = import(&doc.to_string(), ids(), 42).unwrap();
    assert_eq!(chat["treeView"], doc["view"]);
    assert_eq!(chat["createdAt"], 42);
    assert_eq!(chat["turns"][0]["model"], "");
    assert_eq!(chat["branches"][2]["titleMode"], "manual");
    assert_eq!(chat["branches"][1]["folder"], "local-b1");
    assert_eq!(chat["branches"][1]["parent"], "root");
    assert_eq!(chat["topics"][0]["turns"], json!(["local-q1", "local-q4"]));
    chat["notes"] = json!([{"text":"private"}]);
    chat["turns"][0]["execution"] = json!({"path":"private"});
    chat["turns"][0]["ideas"][0]["extension"] = json!("private");
    chat["branches"][1]["originalTitle"] = json!("private");
    chat["topics"][0]["tags"] = json!(["private"]);
    assert_eq!(export(&chat, Some(&doc["view"])).unwrap(), doc);
    let basic = export(&chat, None).unwrap();
    assert_eq!(basic["format"], "kepos.tree/v1");
    assert!(
        ![
            "private", "local", "ideas", "topics", "view", "notes", "model"
        ]
        .iter()
        .any(|key| basic.to_string().contains(key))
    );
    let copy = import(&basic.to_string(), ids(), 43).unwrap();
    assert_eq!(export(&copy, None).unwrap(), basic);
    assert_eq!(
        export(&copy, Some(&doc["view"])).unwrap()["view"]["structure"],
        "original"
    );
}

#[test]
fn reject_invalid_offsets_graph_and_extra_fields() {
    let changes: [(&str, Value); 17] = [
        ("/branches/1/at", json!("q3")),
        ("/branches/1/folder", json!("b3")),
        ("/branches/1/parent", json!("b1")),
        ("/branches/0/id", json!("root")),
        ("/branches/2/variant", json!(false)),
        ("/branches/2/side", json!("question")),
        ("/turns/0/branch", json!("b1")),
        ("/turns/0/ideas/0/start", json!(4)),
        ("/turns/0/ideas/0/start", json!(5.5)),
        ("/turns/0/ideas/0/text", json!({"path":"private"})),
        ("/turns/1/ideas", Value::Null),
        ("/turns/1/id", json!("q1")),
        ("/topics/0/turns/1", json!("q1")),
        ("/topics/0/turns/1", json!("unknown")),
        ("/title", json!("😀".repeat(51))),
        ("/view/layout", json!("unknown")),
        ("/format", json!("kepos.tree/v1")),
    ];
    for (path, value) in changes {
        let mut doc = sample();
        *doc.pointer_mut(path).unwrap() = value;
        assert_eq!(parse(&doc.to_string()), Err(Error::Invalid), "{path}");
    }
    for path in [
        "",
        "/turns/0",
        "/turns/0/ideas/0",
        "/branches/0",
        "/topics/0",
        "/view",
    ] {
        let mut doc = sample();
        doc.pointer_mut(path).unwrap()["notes"] = json!([]);
        assert!(parse(&doc.to_string()).is_err(), "{path}");
    }
}

#[test]
fn parse_enforces_raw_limits_duplicate_keys_and_no_raw_json_extensions() {
    let doc = sample().to_string();
    assert_eq!(
        parse(&format!("{}{doc}", " ".repeat(transfer::MAX_BYTES))),
        Err(Error::Limit)
    );
    assert!(parse(&doc.replacen('{', r#"{"title":"other","#, 1)).is_err());
    let fake = json!({"$serde_json::private::RawValue":doc});
    assert!(parse(&fake.to_string().replace('$', r"\u0024")).is_err());
    assert!(parse(&format!("{}{}", "[".repeat(135), "]".repeat(135))).is_err());
}

#[test]
fn host_must_provide_a_complete_fresh_key_set() {
    let raw = sample().to_string();
    let mut bad = ids();
    bad.turns.pop();
    assert_eq!(import(&raw, bad, 42), Err(Error::Identity));
    for id in ["root", "local-q2", "local-b2", "", "a/b"] {
        assert_eq!(
            import(
                &raw,
                Ids {
                    id: id.into(),
                    ..ids()
                },
                42
            ),
            Err(Error::Identity)
        );
    }
}
