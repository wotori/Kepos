#![cfg(feature = "library")]
use kepos_core::library::ideas::{excerpt, parse};
use serde_json::json;

#[test]
fn ideas_use_exact_source_order_and_utf16_positions() {
    let source = "🌱 想法 и **цитата** — конец";
    let proposal = json!({"ideas":[false,{},{"text":"A","quote":"конец","start":0},
        {"text":"\u{feff}текст \n здесь ","quote":" **цитата** "},
        {"text":"A","quote":"и"},{"text":"B","quote":"конец"},
        {"text":"C","quote":"想法","command":"ignored"},
        {"text":"D","quote":"и"}]});
    let raw = format!(" ```JSON\n{proposal}\n``` ");
    assert_eq!(
        json!(parse(&raw, source).unwrap()),
        json!([
            {"text":"C","quote":"想法","start":3},
            {"text":"текст здесь","quote":"**цитата**","start":8},
            {"text":"A","quote":"конец","start":21}
        ])
    );
}

#[test]
fn empty_is_explicit_and_never_inferred_from_invalid_output() {
    assert!(parse("[]", "").unwrap().is_empty());
    assert!(parse("{\"ideas\":[]}", "").unwrap().is_empty());
    for bad in [
        "",
        "[null]",
        "{",
        "[{}]",
        "true",
        "{}",
        "[1,2]",
        "[[\"a\"]]",
        "[[\"title\",\"a\"]]",
        r#"{"$serde_json::private::RawValue":"[]"}"#,
        r#"[{"text":"a","quote":"x"}]"#,
        r#"[{"text":"  ","quote":"a"}]"#,
    ] {
        assert!(parse(bad, "abc").is_err(), "{bad}");
    }
    assert!(parse(&format!("{}[]", " ".repeat(8190)), "").is_ok());
    assert!(parse(&format!("{}[]", " ".repeat(8191)), "").is_err());
}

#[test]
fn budgets_do_not_cut_astral_characters_or_cite_unseen_text() {
    let source = format!("{}🌱hidden", "a".repeat(7999));
    assert_eq!(excerpt(&source).len(), 7999);
    assert!(parse(r#"[{"text":"ok","quote":"hidden"}]"#, &source).is_err());
    let proposal = |a, b| json!([{"text":"😀".repeat(a),"quote":"x".repeat(b)}]).to_string();
    let source = "x".repeat(241);
    assert!(parse(&proposal(50, 240), &source).is_ok());
    assert!(parse(&proposal(51, 240), &source).is_err());
    assert!(parse(&proposal(50, 241), &source).is_err());
}
