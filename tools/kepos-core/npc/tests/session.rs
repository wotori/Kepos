use kepos_npc::{Action, Error, Session, TurnError};
use serde_json::{Value, json};

fn room() -> Session {
    Session::new(serde_json::from_str(include_str!("../examples/scene.json")).unwrap()).unwrap()
}
const VALID: &str = r#"{"target":2,"action":"press","reply":"Вернись к радио!"}"#;

#[test]
fn private_prompt_and_atomic_validation() {
    let mut s = room();
    let ticket = s.prepare(0, "Слышен сигнал.").unwrap();
    assert!(ticket.prompt.user.contains("Вернуть связь"));
    assert!(!ticket.prompt.user.contains("резерв энергии"));
    assert_eq!(
        ticket.prompt.schema["properties"]["target"]["enum"],
        json!([1, 2])
    );
    let before = s.save();
    for raw in [
        "error",
        r#"{"target":0,"action":"press","reply":"Я"}"#,
        r#"{"target":4,"action":"ask","reply":"Кто?"}"#,
        r#"{"target":2,"action":"move","reply":"Иди!"}"#,
        r#"{"target":2,"action":"help","reply":"Да.","trust":99}"#,
        r#"{"target":2,"action":"press","reply":" "}"#,
    ] {
        assert!(s.commit(&ticket, raw).is_err());
        assert_eq!(s.save(), before);
    }
    assert_eq!(room().commit(&ticket, VALID), Err(Error::Stale));
    let event = s.commit(&ticket, VALID).unwrap();
    assert_eq!(event.interaction.target, 2);
    assert_eq!(s.commit(&ticket, VALID), Err(Error::Stale));
    let mut reload = Session::restore(&s.save()).unwrap();
    let input: Value = serde_json::from_str(&reload.prepare(2, "").unwrap().prompt.user).unwrap();
    assert_eq!(input["recent"][0], json!(event));
    assert_eq!(input["others"][0]["trust"], event.interaction.trust);
    assert_eq!(input["self"]["stress"], event.interaction.stress);
    assert_eq!(reload.world().trust(0, 2), Some(50));
    assert_eq!(reload.commit(&ticket, VALID), Err(Error::Stale));
}

#[test]
fn player_preempts_pending_turn_and_memory_is_bounded() {
    let mut s = room();
    let t = s.prepare(0, "").unwrap();
    for _ in 0..15 {
        s.observe(1, 0, Action::Help, "Есть идея.").unwrap();
    }
    assert_eq!(s.commit(&t, VALID), Err(Error::Stale));
    assert_eq!(s.recent().len(), 12);
    let restored = Session::restore(&s.save()).unwrap();
    assert_eq!(restored.revision(), 15);
    assert_eq!(restored.world().trust(0, 1), Some(100));
    assert!(Session::restore(&s.save().replace("npc/1", "npc/2")).is_err());
    assert!(s.prepare(3, "").is_err());
    assert!(s.prepare(0, &"x".repeat(1025)).is_err());
}

#[test]
fn async_model_is_replaceable() {
    use std::{
        pin::pin,
        task::{Context, Poll, Waker},
    };
    fn ready<T>(f: impl Future<Output = T>) -> T {
        let Poll::Ready(value) = pin!(f).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!()
        };
        value
    }
    let mut s = room();
    assert!(matches!(
        ready(s.turn(0, "", async |_| Err("timeout"))),
        Err(TurnError::Model("timeout"))
    ));
    assert_eq!(s.revision(), 0);
    let e = ready(s.turn(0, "", async |prompt| {
        assert!(!prompt.system.is_empty());
        Ok::<_, ()>(VALID.into())
    }))
    .unwrap();
    assert_eq!(e.interaction.action, Action::Press);
}

#[test]
fn retuning_preserves_encounter_and_rejects_old_tickets() {
    let mut scene = room();
    scene.observe(1, 0, Action::Help, "Привет").unwrap();
    let pending = scene.prepare(0, "").unwrap();
    let mut actor = scene.scene().participants[0].clone();
    actor.name = "Лея".into();
    scene.retune(0, actor.clone()).unwrap();
    assert_eq!(scene.commit(&pending, VALID), Err(Error::Stale));
    let restored = Session::restore(&scene.save()).unwrap();
    assert_eq!(restored.scene().participants[0], actor);
    assert_eq!(restored.world().trust(0, 1), scene.world().trust(0, 1));
    assert_eq!(restored.recent(), scene.recent());
    actor.name.clear();
    assert_eq!(scene.retune(0, actor), Err(Error::Scene));
    assert_eq!(scene.save(), restored.save());
}
