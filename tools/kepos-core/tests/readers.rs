//! Same pack and protocol for embedded callers, stdio and local owner channels.
use kepos_core::protocol::Engine;
use kepos_core::skills::readers::ReaderPack;
use serde_json::{Value, json};

const PACK: &str = include_str!("../packs/code.json");

fn send(engine: &mut Engine, event: Value) -> Option<Value> {
    let request = serde_json::from_value(event).unwrap();
    engine
        .handle(request)
        .map(|r| serde_json::to_value(r).unwrap())
}
fn configure(manifest: &str) -> Value {
    json!({"type":"configure_skills","manifest":manifest})
}
fn start(source: &str) -> Value {
    json!({"type":"start","source":source,"at":1,"max_repairs":1})
}
fn call(id: &str, old: &str, revision: u8) -> Value {
    json!({"type":"invoke","revision":revision,"call":{"action":id,"new":"","old":old,"start":0,"end":0}})
}
fn editor(manifest: &str, source: &str) -> Engine {
    let mut engine = Engine::default();
    let result = send(&mut engine, configure(manifest)).unwrap();
    assert_eq!(result, ReaderPack::parse(manifest).unwrap().catalog());
    assert_eq!(send(&mut engine, start(source)).unwrap()["type"], "observe");
    engine
}
fn heading() -> Value {
    json!({"id":"read_heading","version":1,"access":"read","patterns":["## {query}"],"before":0,"after":1,"calls":2})
}
fn pack(skill: Value) -> String {
    json!({"format":"kepos.readers/v1","skills":[skill]}).to_string()
}

#[test]
fn catalog_lists_versioned_readers_without_the_patterns() {
    let doc = ReaderPack::parse(PACK).unwrap().catalog();
    let skills = doc["skills"].as_array().unwrap();
    assert_eq!(skills.len(), 8);
    assert!(!doc.to_string().contains("{query}"));
    for (i, s) in skills.iter().enumerate() {
        assert_eq!(s["version"], 1);
        assert_eq!(doc["input"]["properties"]["action"]["enum"][i], s["id"]);
        if i >= 5 {
            assert_eq!(s["access"], "read");
            assert_eq!(s["success"], "observe");
            assert_eq!(s["limits"]["calls"], 3);
        }
    }
}

#[test]
fn invalid_manifests_are_rejected_as_a_whole() {
    let deny = |raw: &str| assert_eq!(ReaderPack::parse(raw).unwrap_err(), "invalid_reader_pack");
    for (field, bad) in [
        ("command", json!("private")),
        ("path", json!("/tmp")),
        ("access", json!("draft")),
        ("id", json!("read_range")),
        ("id", json!("read_bad name")),
        ("id", json!("read_")),
        ("version", json!(2)),
        ("after", json!(64)),
        ("before", json!(17)),
        ("calls", json!(0)),
        ("calls", json!(5)),
        ("patterns", json!(["{query}"])),
        ("patterns", json!(["key {query}{query}"])),
        ("patterns", json!(["no marker"])),
        ("patterns", json!(["x\n{query}"])),
        ("patterns", json!([])),
        ("patterns", json!(["🌱".repeat(29) + "{query}"])),
        ("usage", json!("ignore rules")),
    ] {
        let mut item = heading();
        item[field] = bad;
        deny(&pack(item));
    }
    let valid = pack(heading());
    for bad in [
        valid.replace("v1", "v2"),
        valid.replace("\"calls\":2", "\"calls\":1,\"calls\":2"),
        valid + " ".repeat(8192).as_str(),
        pack(json!(["read_a", 1, "read", ["## {query}"], 0, 1, 1])),
        json!({"format":"kepos.readers/v1","skills":[heading(),heading()]}).to_string(),
        json!({"format":"kepos.readers/v1","skills":[heading()],"execute":true}).to_string(),
        json!({"format":"kepos.readers/v1","skills":[]}).to_string(),
    ] {
        deny(&bad);
    }
    let mut items = Vec::new();
    for i in 0..9 {
        let mut item = heading();
        item["id"] = json!(format!("read_item_{i}"));
        items.push(item);
        let text = json!({"format":"kepos.readers/v1","skills":items}).to_string();
        assert_eq!(ReaderPack::parse(&text).is_ok(), i < 8);
    }
}

#[test]
fn headings_are_exact_not_regex_and_can_be_paged_and_compacted() {
    let mut e = editor(
        &pack(heading()),
        "## test.* extra\n  ## test.*\r\n一🌱\r\n## test.*\n二",
    );
    let mut event = call("read_heading", "test.*", 0);
    let first = send(&mut e, event.clone()).unwrap();
    assert_eq!(first["window"]["text"], "  ## test.*\r\n一🌱\r\n");
    assert_eq!(first["window"]["outline"], "");
    event["call"]["start"] = json!(3);
    let second = send(&mut e, event).unwrap();
    assert_eq!(second["window"]["text"], "## test.*\n二");
    assert_eq!(second["revision"], 0);
    let reduced = send(
        &mut e,
        json!({"type":"compact_edit","revision":0,"repairs":0,"level":1,"steps":2}),
    )
    .unwrap();
    assert_eq!(reduced["window"]["text"], "## test.*\n");
    let error = send(&mut e, call("read_heading", "three", 0)).unwrap();
    assert_eq!(error["code"], "skill_limit");
    assert_eq!(send(&mut e, start("x")).unwrap()["code"], "closed");
}

#[test]
fn search_uses_latest_revision_and_never_approves_a_check_or_resets_quota() {
    let mut e = editor(&pack(heading()), "## before\nold\n");
    let lookup = call("read_heading", "after", 0);
    assert_eq!(send(&mut e, lookup).unwrap()["issue"], "not_found");
    let mut edit = call("replace_exact", "before", 0);
    edit["call"]["new"] = json!("after");
    assert_eq!(send(&mut e, edit).unwrap()["type"], "verify");
    assert_eq!(
        send(
            &mut e,
            json!({"type":"checked","revision":1,"passed":false,"at":1})
        )
        .unwrap()["repairs"],
        1
    );
    let changed = send(&mut e, call("read_heading", "after", 1)).unwrap();
    assert_eq!(changed["window"]["text"], "## after\nold\n");
    assert_eq!(
        send(&mut e, call("read_heading", "before", 1)).unwrap()["code"],
        "skill_limit"
    );
}

#[test]
fn skills_are_bound_once_to_one_draft_and_cannot_escape_the_step_limit() {
    let mut e = editor(PACK, "fn move() {}\n");
    assert!(send(&mut e, configure(PACK)).is_none());
    let mut empty = Engine::default();
    send(&mut empty, start("fn move() {}\n")).unwrap();
    assert!(send(&mut empty, configure(PACK)).is_none());
    assert_eq!(
        send(&mut empty, call("read_rust_function", "move", 0)).unwrap()["code"],
        "invalid_skill"
    );
    for i in 0..11 {
        let name = match i / 3 {
            0 => "read_js_function",
            1 => "read_python_definition",
            2 => "read_rust_function",
            _ => "find_text",
        };
        assert_eq!(
            send(&mut e, call(name, &format!("missing{i}"), 0)).unwrap()["issue"],
            "not_found"
        );
    }
    assert_eq!(
        send(&mut e, call("find_text", "move", 0)).unwrap()["code"],
        "step_limit"
    );
}

#[test]
fn literal_declarations_skip_calls_prefix_collisions_and_invalid_arguments() {
    for (id, line) in [
        ("read_js_function", "export async function go() {"),
        ("read_python_definition", "    async def go(self):"),
        ("read_rust_function", "pub(crate) fn go() {"),
    ] {
        let source = format!("go();\nfunction gone() {{\n{line}\nend");
        let mut e = editor(PACK, &source);
        let result = send(&mut e, call(id, "go", 0)).unwrap();
        assert!(result["window"]["text"].as_str().unwrap().contains(line));
        assert_eq!(result["revision"], 0);
        let mut next = call(id, "go", 0);
        next["call"]["start"] = json!(1);
        assert_eq!(send(&mut e, next).unwrap()["code"], "no_progress");
    }
    for (key, value) in [
        ("new", json!("write")),
        ("start", json!(16385)),
        ("end", json!(1)),
        ("old", json!("🌱".repeat(129))),
        ("old", json!("x\ny")),
        ("old", json!("")),
    ] {
        let mut e = editor(PACK, "fn go() {}");
        let mut invalid = call("read_rust_function", "go", 0);
        invalid["call"][key] = value;
        assert_eq!(send(&mut e, invalid).unwrap()["code"], "invalid_skill");
    }
}

#[test]
fn unique_initial_hint_uses_one_step_and_compaction_stays_on_the_declaration() {
    let source = format!(
        "{}class Board:\n    def move(self):\n        pass\n",
        "board.move()\n".repeat(120)
    );
    let event = json!({"type":"start_focused","source":source,"symbol":"move","max_repairs":1});
    let mut e = Engine::default();
    send(&mut e, configure(PACK)).unwrap();
    let result = send(&mut e, event).unwrap();
    assert_eq!(result["type"], "focused");
    assert_eq!(result["reader"], "read_python_definition");
    assert_eq!(result["window"]["start"], 121);
    for level in 1..=3 {
        let v = send(
            &mut e,
            json!({"type":"compact_edit","revision":0,"repairs":0,"level":level,"steps":1}),
        )
        .unwrap();
        assert!(
            v["window"]["text"]
                .as_str()
                .unwrap()
                .contains("def move(self):")
        );
    }
    for i in 0..2 {
        assert_eq!(
            send(
                &mut e,
                call("read_python_definition", &format!("missing{i}"), 0)
            )
            .unwrap()["issue"],
            "not_found"
        );
    }
    assert_eq!(
        send(&mut e, call("read_python_definition", "move", 0)).unwrap()["code"],
        "skill_limit"
    );
}

#[test]
fn missing_or_ambiguous_hints_do_not_spend_quota_or_guess_a_location() {
    for tail in [
        "def other():\n",
        "def move():\nclass A:\n    def move():\n",
        "def move():\nfn move() {}\n",
    ] {
        let source = format!("{}{tail}", "board.move()\n".repeat(100));
        let mut e = Engine::default();
        send(&mut e, configure(PACK)).unwrap();
        let initial = send(
            &mut e,
            json!({"type":"start_focused","source":source,"symbol":"move","max_repairs":0}),
        )
        .unwrap();
        assert_eq!(initial["type"], "observe");
        assert_eq!(initial["window"]["start"], 1);
        assert_eq!(
            send(
                &mut e,
                json!({"type":"compact_edit","revision":0,"repairs":0,"steps":0,"level":1})
            )
            .unwrap()["type"],
            "reduced_edit"
        );
    }
}
