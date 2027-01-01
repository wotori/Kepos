use super::*;
use crate::store::native::tests::fixture;
use std::time::{Duration, Instant};

pub(super) fn web(base: &Host) -> Host {
    let mut host = Host::attach(base.profile()).unwrap();
    host.terminal = false;
    host.projects = Some(Default::default());
    host
}
fn op(host: &Host, command: Value) -> Value {
    host.studio_request(json!({"action":"companion","command":command}), &|| true)
        .unwrap()
}
fn call(host: &Host, request: Value) -> Value {
    let mut v = op(host, json!({"op":"life","request":request}));
    if v.get("issue").is_some() {
        v
    } else {
        v["life"].take()
    }
}
pub(super) fn start(host: &Host) -> Value {
    let a = op(host, json!({"op":"create","name":"Ива"}));
    let b = op(host, json!({"op":"create","name":"Ясень"}));
    json!({"action":"start","world":{"format":"kepos.world/1","title":"Река","radius":5,
        "actors":[{"id":"human","avatar":"orbit","x":0,"z":0,"yaw":0},
          {"id":a["companion"]["id"],"avatar":"astronaut","x":0,"z":1,"yaw":0},
          {"id":b["companion"]["id"],"avatar":"kitten","x":1,"z":0,"yaw":0}]},
          "opening":"Как переправиться?","interval":2,"turns":2,"minutes":1,"calls":0,"confirm":true})
}
fn poll(host: &Host, predicate: impl Fn(&Value) -> bool) -> Value {
    let start = Instant::now();
    loop {
        let v = call(host, json!({"action":"status"}));
        if predicate(&v) {
            return v;
        }
        assert!(start.elapsed() < Duration::from_secs(8), "timeout {v:?}");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn disconnected_client_keeps_rotating_and_replay_does_not_repeat_steps() {
    fixture(|owner| {
        let first = web(owner);
        let turn = start(&first);
        let a = &turn["world"]["actors"][1]["id"];
        let b = &turn["world"]["actors"][2]["id"];
        let run = call(&first, turn.clone());
        let id = &run["current"]["id"];
        assert!(id.is_string(), "{run}");
        drop(first);

        let other = web(owner);
        assert_eq!(call(&other, turn.clone())["issue"], "busy");
        let s = poll(&other, |v| v["current"]["completed"] == 1);
        assert_eq!(s["events"][1]["actor"], *a);
        assert!(!s["events"][1]["trace"].as_array().unwrap().is_empty());
        assert_eq!(s["events"][1]["modelUsed"], false);
        call(
            &other,
            json!({"action":"say","id":id,"text":"Пойдём к мосту"}),
        );
        let done = poll(&other, |v| v["current"]["status"] == "done");
        assert_eq!(done["events"][2]["actor"], "human");
        assert_eq!(done["events"][3]["actor"], *b);
        assert_eq!(done["current"]["reason"], "turns");
        assert_eq!(done["current"]["usedCalls"], 0);
        let snapshot = op(&other, json!({"op":"open","id":a}));
        assert_eq!(snapshot["companion"]["revision"], 1);
        let tail = call(&other, json!({"action":"status","id":id,"after":3}));
        assert_eq!(tail["events"], json!([done["events"][3]]));
        assert_eq!(call(&other, json!({"action":"list"}))["events"], json!([]));
        assert_eq!(
            op(&other, json!({"op":"open","id":a}))["companion"],
            snapshot["companion"]
        );
        let fork = call(&other, json!({"action":"fork","id":id,"seq":2,"turns":1}));
        let copy = &fork["current"]["id"];
        assert_ne!(copy, id);
        assert_eq!(fork["current"]["status"], "paused", "{fork:?}");
        assert_eq!(fork["current"]["parent"]["seq"], 2);
        let clone_world = &fork["events"][0]["world"]["actors"];
        let second = &clone_world[2]["id"];
        assert_ne!(second, b);
        let resumed = call(&other, json!({"action":"resume","id":copy}));
        assert_eq!(resumed["current"]["turns"], 1);
        let child = poll(&other, |v| v["current"]["status"] == "done");
        assert_eq!(child["events"][1]["actor"], *second);
        assert_eq!(
            op(&other, json!({"op":"open","id":a}))["companion"],
            snapshot["companion"]
        );
        let remaining = call(&other, json!({"action":"remove","id":id}));
        assert_eq!(remaining["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(remaining["current"]["id"], *copy);
        assert_eq!(
            op(&other, json!({"op":"open","id":a}))["companion"],
            snapshot["companion"]
        );
    });
}

#[test]
fn consent_and_budgets_are_validated_before_admission() {
    fixture(|owner| {
        let host = web(owner);
        let mut start = start(&host);
        let a = start["world"]["actors"][1]["id"]
            .as_str()
            .unwrap()
            .to_string();
        for (k, v) in [
            ("turns", json!(0)),
            ("turns", json!(1001)),
            ("minutes", json!(1441)),
            ("calls", json!(1001)),
            ("interval", json!(1)),
            ("interval", json!(3601)),
            ("confirm", json!(false)),
            ("models", json!({"human":"ollama:test"})),
            ("models", json!({"wrong":"ollama:test"})),
            ("opening", json!("hello\nworld")),
        ] {
            let mut bad = start.clone();
            bad[k] = v;
            assert!(call(&host, bad)["issue"].is_string(), "{k}");
        }
        start["models"] = json!({a.clone():"openrouter:provider/model"});
        start["calls"] = json!(2);
        start["external"] = json!({a.clone():{"token":"demo-not-a-real-key"}});
        assert_eq!(call(&host, start.clone())["issue"], "credential");
        start["paid"] = json!(true);
        start["external"][&a]["token"] = json!("short");
        assert_eq!(call(&host, start)["issue"], "credential");
        assert_eq!(call(&host, json!({"action":"list"}))["sessions"], json!([]));
    });
}

#[test]
fn pause_rebind_stop_and_fork_with_budget_override() {
    fixture(|owner| {
        let host = web(owner);
        let initial = start(&host);
        let a = initial["world"]["actors"][1]["id"].as_str().unwrap();
        let launch = call(&host, initial.clone());
        let id = &launch["current"]["id"];
        poll(&host, |v| v["current"]["completed"] == 1);
        assert_eq!(
            call(&host, json!({"action":"pause","id":id}))["current"]["status"],
            "paused"
        );
        assert!(owner.reader.life_worker.lock().unwrap().is_none());
        assert_eq!(
            call(&host, json!({"action":"remove","id":id}))["issue"],
            "busy"
        );
        assert_eq!(
            call(&host, json!({"action":"say","id":id,"text":"Разворот"}))["events"][2]["text"],
            "Разворот"
        );
        assert_eq!(
            call(&host, json!({"action":"stop","id":id}))["current"]["status"],
            "stopped"
        );
        assert_eq!(
            call(&host, json!({"action":"resume","id":id}))["issue"],
            "revision"
        );
        let fork = call(
            &host,
            json!({"action":"fork","id":id,"seq":1,"models":{a:"ollama:test"},"calls":1,"turns":1}),
        );
        let new_id = fork["events"][0]["world"]["actors"][1]["id"]
            .as_str()
            .unwrap();
        assert_ne!(new_id, a);
        assert_eq!(fork["current"]["models"][new_id], "ollama:test");
        assert_eq!(fork["current"]["calls"], 1);
        assert_eq!(fork["current"]["status"], "paused");
        assert!(owner.reader.life_worker.lock().unwrap().is_none());
    });
}

#[test]
fn recovery_between_decisions_requires_fresh_consent_for_paid_models() {
    fixture(|owner| {
        let host = web(owner);
        let initial = start(&host);
        let a = initial["world"]["actors"][1]["id"].as_str().unwrap();
        let mut short = initial.clone();
        short["turns"] = json!(1);
        call(&host, short);
        let done = poll(&host, |v| v["current"]["status"] == "done");
        let id = &done["current"]["id"];
        let tx = host.writer.begin().unwrap();
        let db = tx.journal();
        let mut s = journal::load(db, id.as_str().unwrap()).unwrap();
        s.models.insert(a.into(), "openrouter:example/demo".into());
        s.turns = 4;
        s.used_calls = 1;
        s.calls = 2;
        s.status = Running;
        s.acting = None;
        journal::save(db, &s).unwrap();
        recover(db).unwrap();
        tx.finish().unwrap();
        let now = call(&host, json!({"action":"status"}));
        assert_eq!(now["current"]["status"], "paused");
        assert_eq!(now["current"]["reason"], "restart");
        assert!(now["current"]["acting"].is_null());
        assert_eq!(now["current"]["usedCalls"], 1);
        assert_eq!(
            call(&host, json!({"action":"resume","id":id}))["issue"],
            "credential"
        );
        assert_eq!(call(&host, json!({"action":"status"})), now);
    });
}

#[test]
fn interrupted_actor_is_sealed_and_only_a_checkpoint_fork_can_continue() {
    fixture(|owner| {
        let host = web(owner);
        let mut input = start(&host);
        input["turns"] = json!(1);
        let actor = input["world"]["actors"][2]["id"]
            .as_str()
            .unwrap()
            .to_string();
        call(&host, input);
        let done = poll(&host, |v| v["current"]["status"] == "done");
        let id = done["current"]["id"].as_str().unwrap();
        let seq = &done["current"]["seq"];
        let prior = op(&host, json!({"op":"open","id":actor}));
        let tx = host.writer.begin().unwrap();
        let mut s = journal::load(tx.journal(), id).unwrap();
        s.models
            .insert(actor.clone(), "openrouter:example/demo".into());
        s.status = Running;
        s.acting = Some(actor.clone());
        s.turns = 3;
        s.calls = 2;
        s.used_calls = 1;
        journal::save(tx.journal(), &s).unwrap();
        tx.finish().unwrap();

        // Simulate a crash after the character file changed but before
        // the corresponding world event reached the owner's journal.
        let changed = op(
            &host,
            json!({"op":"outlook","id":actor,
            "revision":prior["companion"]["revision"],"temperament":"changed","values":"new"}),
        );
        assert_eq!(changed["companion"]["mind"]["temperament"], "changed");
        let tx = host.writer.begin().unwrap();
        recover(tx.journal()).unwrap();
        recover(tx.journal()).unwrap();
        tx.finish().unwrap();

        let sealed = call(&host, json!({"action":"status","id":id}));
        assert_eq!(sealed["current"]["status"], "failed");
        assert_eq!(sealed["current"]["reason"], "restart");
        assert!(sealed["current"]["acting"].is_null());
        assert_eq!(sealed["current"]["usedCalls"], 1);
        assert_eq!(sealed["events"], done["events"]);
        assert_eq!(
            call(&host, json!({"action":"resume","id":id}))["issue"],
            "revision"
        );
        let fork = call(
            &host,
            json!({"action":"fork","id":id,"seq":seq,"models":{},"calls":0}),
        );
        assert_eq!(fork["current"]["status"], "paused");
        let copy = &fork["events"][0]["world"]["actors"][2]["id"];
        assert_ne!(copy, &actor);
        let restored = op(&host, json!({"op":"open","id":copy}));
        assert_eq!(
            restored["companion"]["mind"]["temperament"],
            prior["companion"]["mind"]["temperament"]
        );
        assert_eq!(
            op(&host, json!({"op":"open","id":actor}))["companion"],
            changed["companion"]
        );
    });
}
