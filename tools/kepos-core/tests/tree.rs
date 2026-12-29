#![cfg(feature = "library")]

use kepos_core::library::tree::{self, Error, Outcome};
use serde_json::{Value, json};

fn sample() -> Value {
    json!({"id":"chat", "turns":[
        {"id":"a","branch":"root","question":"Про связь","answer":"RS-485"},
        {"id":"b","branch":"root","question":"Продолжим?","answer":"Да"},
        {"id":"c","branch":"fork","question":"Как устроен Modbus?","answer":"..."}
    ], "branches":[{"id":"fork","parent":"root","at":"a","quote":"RS-485","title":"Связь"}], "notes":[]})
}

fn anchor(at: &str) -> Value {
    json!({"at":at,"side":"answer","start":0,"quote":"RS-485"})
}

fn run(doc: Value, branch: &str, op: Value) -> Result<Outcome, Error> {
    tree::apply(doc, branch, serde_json::from_value(op).unwrap(), 123)
}

fn updated(doc: Value, branch: &str, op: Value, target: &str) -> Value {
    let Outcome::Updated { chat, branch } = run(doc, branch, op).unwrap() else {
        panic!("unexpected deletion")
    };
    assert_eq!(branch, target);
    chat
}

#[test]
fn inherited_fork_has_separate_context_and_sidebar_parents() {
    let fork = |at: &str| json!({"type":"fork","id":"sub","anchor":anchor(at),"question":"Как сравнить протоколы?"});
    assert_eq!(run(sample(), "fork", fork("b")), Err(Error::Anchor));
    let chat = updated(sample(), "fork", fork("a"), "sub");
    let child = &chat["branches"][1];
    assert_eq!(child["folder"], "fork");
    assert_eq!(child["parent"], "root");
    assert_eq!(child["titleMode"], "auto");
    assert_eq!(tree::path(&chat, "sub").unwrap(), vec![0]);
    assert_eq!(tree::path(&chat, "root").unwrap(), vec![0, 1]);
    let mut op = json!({"type":"cut","branches":["fork","sub"],"turns":["replacement"],"notes":[],"confirm":true});
    assert_eq!(run(chat.clone(), "fork", op.clone()), Err(Error::Stale));
    op["turns"] = json!(["c"]);
    let after = updated(chat, "fork", op, "root");
    assert_eq!(after["branches"], json!([]));
    assert_eq!(after["turns"][0]["answer"], "RS-485");
}

#[test]
fn comparison_must_start_at_own_head() {
    let fork = |at: &str| json!({"type":"fork","id":"alt","variant":true,"anchor":anchor(at),"question":"Другой ответ"});
    assert_eq!(run(sample(), "root", fork("a")), Err(Error::Stale));
    let doc = updated(sample(), "root", fork("b"), "alt");
    assert_eq!(tree::path(&doc, "alt").unwrap(), vec![0, 1]);
    assert_eq!(doc["branches"][1]["variant"], true);
}

#[test]
fn comments_keep_the_original_insight_date_and_replies_follow_the_anchor() {
    let mut op = json!({"type":"add_note","anchor":anchor("c"),"id":"n","text":"  связь ","marker":"red","insight":true});
    let chat = updated(sample(), "fork", op.clone(), "fork");
    assert_eq!(chat["notes"][0]["text"], "связь");
    op["id"] = "reply".into();
    op["parent"] = "n".into();
    op["anchor"] = anchor("a");
    assert_eq!(run(chat.clone(), "fork", op.clone()), Err(Error::Anchor));
    op["anchor"] = anchor("c");
    let mut chat = updated(chat, "fork", op, "fork");
    chat["notes"][0]["insightAt"] = 1.into();
    let mut edit = json!({"type":"update_note","note":"n","text":"Протокол","marker":"unknown","insight":true});
    assert_eq!(run(chat.clone(), "fork", edit.clone()), Err(Error::Invalid));
    edit["marker"] = "blue".into();
    let chat = updated(chat, "fork", edit, "fork");
    assert_eq!(chat["notes"][0]["insightAt"], 1);
    let chat = updated(
        chat,
        "fork",
        json!({"type":"underline","note":"n","enabled":false}),
        "fork",
    );
    assert_eq!(chat["notes"][0]["underline"], false);
    let delete = json!({"type":"remove_note","note":"n","confirm":true});
    assert_eq!(
        run(chat.clone(), "root", delete.clone()),
        Err(Error::Branch)
    );
    let chat = updated(chat, "fork", delete, "fork");
    assert_eq!(chat["notes"], json!([]));
}

#[test]
fn pruning_respects_anchors_reflection_sources_and_last_pair_confirmation() {
    let mut chat = sample();
    chat["topics"] = json!([{"turns":["a"],"sources":["a","b"]}]);
    chat["treeView"] = json!({"structure":"topics"});
    let remove = |turn: &str, last: bool| json!({"type":"remove_turn","turn":turn,"notes":[],"last":last,"confirm":true});
    assert_eq!(
        run(chat.clone(), "root", remove("a", false)),
        Err(Error::Anchored)
    );
    assert_eq!(
        run(chat.clone(), "root", remove("b", true)),
        Err(Error::Stale)
    );
    let chat = updated(chat, "root", remove("b", false), "root");
    assert!(chat.get("topics").is_none());
    assert_eq!(chat["treeView"]["structure"], "original");
    let mut chat = updated(
        chat,
        "fork",
        json!({"type":"cut","branches":["fork"],"turns":["c"],"notes":[],"confirm":true}),
        "root",
    );
    chat["notes"] = json!([{"id":"n","at":"a"}]);
    let mut op = remove("a", true);
    assert_eq!(run(chat.clone(), "root", op.clone()), Err(Error::Stale));
    op["notes"] = json!(["n"]);
    op["confirm"] = false.into();
    assert_eq!(run(chat.clone(), "root", op.clone()), Err(Error::Invalid));
    op["confirm"] = true.into();
    assert_eq!(run(chat, "root", op), Ok(Outcome::Deleted));
}

#[test]
fn append_checks_the_visible_path_and_global_limit() {
    let mut chat = sample();
    let expected = ["a".to_string(), "c".to_string()];
    assert_eq!(tree::check_append(&chat, "fork", &expected, "d"), Ok(()));
    assert_eq!(
        tree::check_append(&chat, "fork", &expected, "b"),
        Err(Error::Invalid)
    );
    assert_eq!(
        tree::check_append(&chat, "root", &expected, "d"),
        Err(Error::Stale)
    );
    for i in 3..200 {
        chat["turns"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":format!("x{i}"),"branch":"root"}));
    }
    assert_eq!(
        tree::check_append(&chat, "fork", &expected, "d"),
        Err(Error::Limit)
    );
}
