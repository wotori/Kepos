use super::*;

fn node<'a>(g: &'a mut Graph, id: &str) -> &'a mut Node {
    g.nodes.iter_mut().find(|n| n.id == id).unwrap()
}

fn run(graph: &Graph, outcomes: &[&str]) -> Cursor {
    let mut c = graph.start().unwrap();
    for outcome in outcomes {
        c.advance(graph, outcome).unwrap();
    }
    c
}

#[test]
fn preset_record_matches_ports_and_has_no_raw_data() {
    let graph = personal();
    let mut c = run(&graph, &["ok", "delivered", "candidate"]);
    assert_eq!(c.current(&graph).unwrap().kind, "owner.approval");
    let stored = serde_json::to_string(&c).unwrap();
    assert!(!stored.contains("assistant.v1"));
    c = serde_json::from_str(&stored).unwrap();
    c.advance(&graph, "approved").unwrap();
    c.advance(&graph, "saved").unwrap();
    assert_eq!(c.model_calls, 2);
    assert_eq!(c.current(&graph).unwrap().kind, "end");
    assert!(c.advance(&graph, "approved").is_err());
    let mut old = c.clone();
    old.graph_revision += 1;
    assert!(old.verify(&graph).is_err());
    let mut wrong = c.clone();
    wrong.history[3] = "declined".to_owned();
    assert!(wrong.verify(&graph).is_err());
    c.visit += 1;
    assert!(c.verify(&graph).is_err());
    for end in ["declined", "expired"] {
        assert_eq!(
            run(&graph, &["empty", "delivered", "candidate", end]).node_id,
            "end"
        );
    }
}

#[test]
fn rejects_bypass_using_any_named_port() {
    for (from, port, to) in [
        ("recall", "empty", "end"),
        ("recall", "unavailable", "extract"),
        ("extract", "candidate", "save"),
        ("extract", "none", "review"),
        ("review", "declined", "save"),
        ("review", "expired", "save"),
        ("save", "conflict", "save"),
        ("save", "saved", "extract"),
    ] {
        let mut g = personal();
        node(&mut g, from).next.insert(port.into(), to.into());
        assert!(g.validate().is_err(), "{from} {port} {to}");
    }
    let mut g = personal();
    node(&mut g, "extract").source = Some("model_output".into());
    assert_eq!(g.validate().unwrap_err().code, "invalid_parameters");
    let mut g = personal();
    node(&mut g, "answer").kind = "sql".into();
    assert_eq!(g.validate().unwrap_err().code, "unknown_kind");
    let mut imported = json!(personal());
    imported["nodes"][0]["grant"] = json!(true);
    assert!(serde_json::from_value::<Graph>(imported).is_err());
}

#[test]
fn prompt_only_and_condition() {
    let graph:Graph=serde_json::from_value(json!({
        "format":FORMAT,"id":"concierge","revision":4,"on":OWNER,"entry":"route",
        "budget":{"steps":2,"modelCalls":1,"tokens":100,"seconds":5},
        "nodes":[
            {"id":"route","kind":"branch.contains","text":"Кратко","next":{"yes":"brief","no":"normal"}},
            {"id":"brief","kind":"chat.reply","prompt":"Ответь в одном абзаце.","next":{"delivered":"done"}},
            {"id":"normal","kind":"chat.reply","prompt":"assistant.v1","next":{"delivered":"done"}},
            {"id":"done","kind":"end"}
        ]
    })).unwrap();
    let mut c = graph.start().unwrap();
    assert_eq!(c.automatic(&graph, "Не торопись").unwrap(), Some("no"));
    assert_eq!(c.automatic(&graph, "ответь КРАТКО").unwrap(), Some("yes"));
    c.advance_metered(&graph, "yes", 0, 10).unwrap();
    let before = c.clone();
    assert!(c.advance(&graph, "approved").is_err());
    assert!(c.advance_metered(&graph, "delivered", 101, 10).is_err());
    assert!(
        c.advance_metered(&graph, "delivered", 75, u64::MAX)
            .is_err()
    );
    assert_eq!(c, before);
    c.advance_metered(&graph, "delivered", 95, 4990).unwrap();
    assert_eq!(c.millis, 5000);
    assert_eq!(c.current(&graph).unwrap().kind, "end");
}

#[test]
fn bounded_loop_is_enforced_on_resume() {
    let mut graph = personal();
    graph.entry = "loop".into();
    graph.budget.steps = 9;
    graph.nodes.push(
        serde_json::from_value(json!({
            "kind":"loop.limit","id":"loop","limit":2,"next":{"again":"recall","done":"answer"}
        }))
        .unwrap(),
    );
    node(&mut graph, "recall")
        .next
        .insert("empty".into(), "loop".into());
    let mut c = run(&graph, &["again", "empty", "again", "empty"]);
    assert_eq!(c.visit(), 3);
    assert_eq!(c.automatic(&graph, "").unwrap(), Some("done"));
    assert!(c.advance(&graph, "again").is_err());
    c.advance(&graph, "done").unwrap();
    assert_eq!(c.node_id, "answer");
    graph.budget.steps = 8;
    assert_eq!(
        graph.validate().unwrap_err().code,
        "unbounded_or_over_budget"
    );
    graph.budget.steps = 64;
    node(&mut graph, "loop")
        .next
        .insert("done".into(), "loop".into());
    assert!(graph.validate().is_err());
}

#[test]
fn rejects_unreachable_malformed_or_ambiguous_routes() {
    let mut g = personal();
    g.budget.model_calls = 1;
    assert!(g.validate().is_err());
    let mut g = personal();
    g.nodes.push(g.nodes[0].clone());
    assert!(g.validate().is_err());
    let mut g = personal();
    node(&mut g, "recall").next.remove("empty");
    assert!(g.validate().is_err());
    let mut g = personal();
    node(&mut g, "recall")
        .next
        .insert("empty".into(), "foreign".into());
    assert!(g.validate().is_err());
    let mut g = personal();
    g.entry = "answer".into();
    assert_eq!(g.validate().unwrap_err().code, "unreachable_node");
    let mut g = personal();
    node(&mut g, "answer").prompt = Some("A".repeat(2001));
    assert!(g.validate().is_err());
}

#[test]
fn offline_npc_cannot_reach_model_or_owner_profile() {
    let mut g = npc();
    let c = run(
        &g,
        &["ready", "seen", "offline", "chosen", "applied", "saved"],
    );
    assert_eq!(c.current(&g).unwrap().kind, "end");
    assert_eq!(c.model_calls, 0);
    let fallback = run(
        &g,
        &[
            "ready",
            "seen",
            "online",
            "unavailable",
            "chosen",
            "applied",
            "saved",
        ],
    );
    assert_eq!(fallback.model_calls, 1);
    node(&mut g, "prepare")
        .next
        .insert("offline".into(), "choose".into());
    assert!(g.validate().is_err());
    let mut g = npc();
    node(&mut g, "rules").kind = "memory.read".into();
    assert_eq!(g.validate().unwrap_err().code, "unknown_kind");
    let mut g = npc();
    node(&mut g, "prepare")
        .next
        .insert("online".into(), "rules".into());
    g.nodes.retain(|n| n.id != "choose");
    g.budget.model_calls = 0;
    g.validate().unwrap();
    let kinds = catalog();
    for g in [personal(), npc()] {
        for node in g.nodes {
            assert!(
                kinds
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["kind"] == node.kind && e["on"] == g.on)
            );
        }
    }
}
