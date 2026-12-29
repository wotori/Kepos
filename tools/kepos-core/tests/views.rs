#![cfg(feature = "library")]

use kepos_core::library::{
    title::{Request, clean_title},
    view,
};
use serde_json::{Value, json};

fn tree() -> Value {
    json!({
        "id":"c","custom":true,
        "turns":[
            {"id":"a","branch":"root","question":"Что такое Modbus?","answer":format!("{}🌱private-tail","x".repeat(319)),
                "execution":{"mode":"chat","outcome":"completed"},"ideas":[{"text":"tag","quote":"x","start":0,"private":true}]},
            {"id":"b","branch":"root","question":"Later","answer":"hidden","ideas":[]},
            {"id":"f","branch":"child","question":"Какие ещё есть аналоги?","answer":"fork","extension":7,
              "execution":{"mode":"agent","outcome":"completed","operation":"edit","check":"passed","path":"private-path"}},
            {"id":"g","branch":"nested","question":"More","answer":"nested","execution":{"mode":"agent","outcome":"failed","operation":"run","check":"failed"}}
        ],
        "branches":[
            {"id":"child","parent":"root","at":"a","quote":"Modbus","title":"Modbus","future":1},
            {"id":"nested","parent":"child","at":"f","title":"Мне нравится этот заголовок?","titleMode":"manual","quote":"a"}
        ],
        "notes":[
            {"id":"n","at":"a","text":"x","quote":"x","marker":"unknown"},
            {"id":"r","at":"a","parent":"n","text":"reply"},
            {"id":"s","at":"a","parent":"n","text":"private-star","insight":true,"marker":"rose"},
            {"id":"h","at":"b","text":"private-sibling"}
        ],
        "topics":[{"title":"private-topic","turns":["a","b","f","g"]}]
    })
}

#[test]
fn branch_catalog_and_local_extensions_survive_but_sibling_turns_do_not() {
    let chat = view::conversation(tree(), "nested").unwrap();
    assert_eq!(chat["custom"], true);
    assert_eq!(
        chat["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["a", "f", "g"]
    );
    assert_eq!(chat["turns"][1]["extension"], 7);
    assert!(chat["turns"][1].get("execution").is_none());
    assert_eq!(chat["turns"][2]["execution"]["operation"], "run");
    assert_eq!(chat["notes"].as_array().unwrap().len(), 3);
    assert_eq!(chat["branches"][0]["future"], 1);
    assert_eq!(chat["branches"][0]["originalTitle"], "Modbus");
    assert_eq!(chat["branches"][0]["title"], "Аналоги Modbus");
    assert_eq!(chat["branches"][1]["title"], "Мне нравится этот заголовок?");
    assert!(!chat.to_string().contains("private-sibling"));
    assert!(view::conversation(tree(), "missing").is_err());
}

#[test]
fn compact_is_an_explicit_allowlist_and_detailed_highlights_retain_meaning() {
    let chat = tree();
    let compact = view::graph(&chat, false).unwrap();
    let first = &compact["turns"][0];
    assert_eq!(first["notes"], 3);
    assert_eq!(first["preview"], format!("{}…", "x".repeat(319)));
    assert_eq!(first["execution"]["mode"], "chat");
    assert!(!compact.to_string().contains("private"));
    for key in ["topics", "notes", "custom"] {
        assert!(compact.get(key).is_none());
    }
    assert!(first.get("ideas").is_none());
    let detail = view::graph(&chat, true).unwrap();
    assert_eq!(detail["topics"], chat["topics"]);
    let first = &detail["turns"][0];
    assert_eq!(first["insights"], 1);
    assert_eq!(first["ideas"][0]["marker"], "blue");
    assert_eq!(first["ideas"][1]["marker"], "rose");
    assert_eq!(first["ideas"][1]["insight"], true);
    assert_eq!(
        first["ideas"][2],
        json!({"text":"tag","quote":"x","start":0,"kind":"model","side":"answer"})
    );
    assert_eq!(detail["turns"][1]["analyzed"], true);
    assert_eq!(detail["turns"][2]["analyzed"], false);
}

#[test]
fn bounded_titles_accept_technical_terms_and_do_not_name_an_inherited_question() {
    assert_eq!(
        clean_title(" «аналоги\t Modbus» ").as_deref(),
        Some("Аналоги Modbus")
    );
    assert_eq!(
        clean_title("RS-232 и RS-485").as_deref(),
        Some("RS-232 и RS-485")
    );
    assert_eq!(clean_title("学习 C++").as_deref(), Some("学习 C++"));
    for raw in [
        "One",
        "many too many words",
        "**bad title**",
        "a\nb",
        "<b>bad title</b>",
        "a: b",
    ] {
        assert!(clean_title(raw).is_none());
    }
    let mut first = json!({"id":"t","branch":"root","model":"m","question":format!("{}🌱","q".repeat(899)),"answer":format!("{}🌱","a".repeat(419))});
    let target = json!({"id":"c"});
    let job = Request::prepare("c", "root", "t", &target, &first).unwrap();
    assert_eq!((job.question.len(), job.answer.len()), (899, 419));
    let child = json!({"id":"f","titleMode":"auto","quote":"example"});
    assert!(Request::prepare("c", "f", "t", &child, &first).is_none());
    first["branch"] = "f".into();
    assert_eq!(
        Request::prepare("c", "f", "t", &child, &first)
            .unwrap()
            .quote,
        "example"
    );
    assert!(
        Request::prepare(
            "c",
            "f",
            "t",
            &json!({"id":"f","titleMode":"manual"}),
            &first
        )
        .is_none()
    );
}
