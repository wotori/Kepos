#![cfg(feature = "library")]
use kepos_core::library::topics::{Plan, directions, merge, prepare};
use serde_json::{Value, json};

fn input() -> Value {
    json!({
        "turns":[
            {"id":"a","branch":"root","question":"Old input","answer":"private"},
            {"id":"b","branch":"root","question":"Another topic"},
            {"id":"c","branch":"child","question":"   中文   вопрос   "},
            {"id":"d","branch":"root","question":format!("{}🌱","x".repeat(399))},
            {"id":"e","branch":"child","question":"More?"}
        ],
        "branches":[{"id":"child","at":"a","parent":"root","quote":"private"}],
        "topics":[{"title":"Порты","category":"Интерфейсы","future":1,"turns":["a"]},
            {"title":"Сад","turns":["b"]}]
    })
}

#[test]
fn hints_follow_nested_work_and_old_labels_never_come_from_model() {
    let mut chat = input();
    let plan = prepare(&chat).unwrap();
    let payload = json!(plan);
    assert_eq!(payload["hints"], json!([1, 2, 1]));
    assert_eq!(
        payload["questions"],
        json!([" 中文 вопрос ", "x".repeat(399), "More?"])
    );
    assert!(!payload.to_string().contains("private"));
    assert!(!payload.to_string().contains("Old input"));
    let raw = json!([
        {"title":"  Новый   сад ","questions":[2],"category":"# 自然","type":"СРАВНЕНИЕ",
         "tags":[null,42,"#", "### Тест","Тег","Третий","Четвёртый"],"turns":["a"],"sources":["a"]},
        {"title":"ПОРТЫ","questions":[3,1],"category":"fake","future":42,"tags":["fake"]}
    ]);
    let result = merge(&chat, &format!("```Json\n{raw}\n```")).unwrap();
    assert_eq!(
        json!(result),
        json!([
            {"title":"Порты","category":"Интерфейсы","future":1,"turns":["a","c","e"],"sources":["a"]},
            {"title":"Сад","turns":["b"]},
            {"title":"Новый сад","category":"自然","type":"Сравнение","tags":["Тест","Тег","Третий"],"turns":["d"]}
        ])
    );
    chat["topics"] = json!(result);
    assert!(matches!(prepare(&chat),Ok(Plan::Cached {topics}) if topics==result));
    assert!(merge(&chat, &raw.to_string()).is_err());
    chat["turns"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"f","branch":"child","question":"Again"}));
    let more = merge(&chat, r#"[{"title":"Порты","questions":[1.0]}]"#).unwrap();
    assert_eq!(more[0]["sources"], json!(["a"]));
    assert_eq!(more[0]["turns"], json!(["a", "c", "e", "f"]));
}

#[test]
fn invalid_partitions_and_metadata_cannot_change_existing_membership() {
    let chat = input();
    for raw in [
        "[]",
        "[null]",
        "{}",
        r#"[{"title":"T","questions":[1,2]}]"#,
        r#"[{"title":"A","questions":[1,2]},{"title":"a","questions":[3]}]"#,
        r#"[{"title":"T","questions":[1,2,3,3]}]"#,
        r#"[{"title":"T","questions":[0,1,2]}]"#,
        r#"[{"title":"T","questions":[1.5,2,3]}]"#,
        r#"[{"title":"T","questions":["1",2,3]}]"#,
        r#"[{"title":"T","questions":[1,2,4]}]"#,
        r#"[{"title":"  ","questions":[1,2,3]}]"#,
        r#"[{"$serde_json::private::RawValue":"[]"}]"#,
        r#"[["A",[1,2,3]]]"#,
    ] {
        assert!(merge(&chat, raw).is_err(), "{raw}");
    }
    let group = |title: String| {
        json!([{"title":title,"questions":[1,2,3],"tags":3,"type":"Unknown","category":"#"}])
            .to_string()
    };
    let good = group("😀".repeat(36));
    assert_eq!(
        merge(&chat, &good).unwrap()[2],
        json!({"title":"😀".repeat(36),"turns":["c","d","e"]})
    );
    assert!(merge(&chat, &group("😀".repeat(37))).is_err());
    assert!(merge(&chat, &format!("{}{good}", " ".repeat(12000))).is_err());
}

#[test]
fn manual_directions_follow_the_same_catalog_and_unicode_rules() {
    let goals = ["Образование".to_string()];
    let areas = [
        "  электроника  ",
        "Электроника",
        "Уче\u{308}ба",
        "учеба",
        " 物理　学 ",
    ]
    .map(str::to_string);
    assert_eq!(
        directions(&goals, &areas).unwrap(),
        json!({"goals":["Образование"],"areas":["Электроника","Учёба","物理 学"]})
    );
    assert!(directions(&["bogus".into()], &[]).is_err());
    for name in ["без   области", "a\u{0}", " ", "\u{200b}"] {
        assert!(directions(&[], &[name.into()]).is_err());
    }
    assert!(directions(&[], &["🌱".repeat(25)]).is_err());
    assert!(directions(&[], &vec!["x".into(); 33]).is_err());
}
