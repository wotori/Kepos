#![cfg(feature = "library")]

use kepos_core::library::{index_chat, short_title};
use serde_json::json;

#[test]
fn short_titles_respect_technical_terms_and_the_source_of_a_fork() {
    for (q, quote, parent, expected) in [
        ("Что такое Modbus?", "", "", "Основы Modbus"),
        ("как работает C++?", "", "", "Устройство C++"),
        ("Чем отличается RS-232?", "RS-485", "", "RS-232 и RS-485"),
        ("Compare TCP", "", "How does UDP work?", "TCP vs UDP"),
        (
            "Какие ещё есть аналоги?",
            "протокол",
            "Что такое MQTT?",
            "Аналоги MQTT",
        ),
        ("Как это?", "", "Что такое TLS?", "Подробнее про TLS"),
        ("", "", "", "Новая беседа"),
        ("什么是人工智能？", "", "", "什么是人工智能"),
    ] {
        assert_eq!(short_title(q, quote, parent), expected, "{q}");
    }
}

#[test]
fn only_questions_and_public_labels_contribute_to_the_library() {
    let chat = json!({
        "id":"a","turns":[
            {"id":"q1","branch":"root","question":"Что такое RS-485?","answer":"Python"},
            {"id":"q2","branch":"b","question":"Подробнее","execution":{"target":"private"}},
            {"id":"q3","branch":"root","question":"Зачем?"},
            {"id":"q4","branch":"c","question":"Ещё?"}
        ],
        "branches":[
            {"id":"b","at":"q1","parent":"root","title":"Моя ветка","titleMode":"manual"},
            {"id":"c","at":"q3","parent":"root","folder":"b","title":"Другая ветка","titleMode":"manual"}
        ],
        "notes":[{"at":"q2","insight":true,"text":"Философия"},{"at":"q4","text":"SQL"},{"at":"missing","insight":true}],
        "topics":[{"title":"Вопросы","turns":["q1","q2"],"tags":["#e\u{301}"," # # ","标记"],"type":"ОБЪЯСНЕНИЕ"}]
    });
    let index = index_chat(&chat.to_string()).unwrap();
    assert_eq!(index["row"]["questions"], 4);
    assert_eq!(index["row"]["insights"], 1);
    assert_eq!(index["row"]["branches"][0]["insights"], 1);
    assert_eq!(index["row"]["branches"][1]["forkAt"], 2);
    assert_eq!(index["row"]["branches"][1]["folder"], "b");
    assert_eq!(
        index["directions"],
        json!({"goals":["Образование"],"areas":["Электроника"]})
    );
    assert_eq!(
        index["labels"],
        json!({"categories":[],"types":["Объяснение"],"tags":["é","标记"]})
    );
    for private in ["private", "Философия", "SQL", "Python"] {
        assert!(!index.to_string().contains(private));
    }
    assert!(index_chat("{}").is_err());
    assert!(index_chat(r#"{"id":"empty","turns":[],"notes":[],"branches":[]}"#).is_err());
}
