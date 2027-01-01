use kepos_companion::{
    Action, Companion, Config, Drive, Error,
    world::{Line, Person, World},
};
use serde_json::{Value, json};
use std::f64::consts::FRAC_PI_2;

fn fixture() -> (World, Vec<Person>) {
    let world = serde_json::from_value(json!({
        "format":"kepos.world/1","title":"Поле","radius":5,
        "actors":[
            {"id":"human","avatar":"astronaut","x":0,"z":4,"yaw":0},
            {"id":"ivy","avatar":"kate","x":0,"z":0,"yaw":0},
            {"id":"ray","avatar":"david","x":3,"z":0,"yaw":0,"about":"Люблю прогулки"},
            {"id":"eve","avatar":"jennifer","x":-6,"z":0,"yaw":0,"about":"За горизонтом"}
        ]
    }))
    .unwrap();
    let people = ["ivy", "ray", "eve"].map(|id| {
        let mut config = Config::new(id);
        config.goal = format!("goal-{id}");
        Person {
            id: id.into(),
            traits: config.base,
            config,
        }
    });
    (world, people.into())
}

fn line(actor: &str, text: &str) -> Line {
    Line {
        actor: actor.into(),
        text: text.into(),
    }
}

fn decision(target: Option<&str>, dx: f64, dz: f64) -> Value {
    json!({"target":target,"action":"help","gesture":"wave","dx":dx,"dz":dz,"reply":"Помочь?"})
}

#[test]
fn map_rejects_embedded_profiles_bad_geometry_and_unbound_actors() {
    let (w, people) = fixture();
    assert_eq!(w.validate(), Ok(()));
    let mut raw = serde_json::to_value(&w).unwrap();
    raw["actors"][0]["traits"] = json!({});
    assert!(serde_json::from_value::<World>(raw).is_err());
    for (field, value) in [
        ("id", json!("ivy")),
        ("id", json!("../x")),
        ("x", json!(10001)),
        ("z", json!(0.69)),
        ("avatar", json!("x.vrm")),
        ("about", json!("я".repeat(121))),
    ] {
        let mut raw = serde_json::to_value(&w).unwrap();
        raw["actors"][0][field] = value;
        assert_eq!(
            serde_json::from_value::<World>(raw).unwrap().validate(),
            Err(Error::Invalid)
        );
    }
    assert!(w.perceive("human", &people[..2], false).is_err());
    assert!(w.prepare("human", &people, false, &[]).is_err());
    assert!(
        w.prepare("ivy", &people, false, &[line("intruder", "Шум")])
            .is_err()
    );
    assert!(
        w.prepare("ivy", &people, false, &[line("human", "Звуки\nполя")])
            .is_err()
    );
    assert!(
        w.prepare("ivy", &people, false, &vec![line("human", "Шум"); 9])
            .is_err()
    );
    let mut broken = w.clone();
    broken.actors[0].yaw = f64::NAN;
    assert_eq!(broken.validate(), Err(Error::Invalid));
    broken.actors = w.actors[..1].to_vec();
    assert!(
        broken.perceive("human", &[], false).unwrap()["nearby"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn radius_applies_to_profiles_recent_lines_and_targets_even_in_debug() {
    let (w, p) = fixture();
    let visible = w.perceive("ivy", &p, false).unwrap();
    assert_eq!(visible["nearby"][0]["about"], "Люблю прогулки");
    assert_eq!(visible["nearby"][0]["distance"], 3.0);
    assert_eq!(visible["nearby"][1]["name"], "Вы");
    assert!(!visible.to_string().contains("traits"));
    assert!(!visible.to_string().contains("goal-"));
    let player = w.perceive("human", &p, true).unwrap();
    assert_eq!(player["nearby"][1]["distance"], 5.0);
    assert_eq!(player["nearby"][1]["goal"], "goal-ray");
    assert!(player["self"].get("goal").is_none());

    let recent = [
        line("human", "Привет!"),
        line("eve", "Далёкий голос"),
        line("ray", "Прогуляемся?"),
    ];
    for debug in [false, true] {
        let t = w.prepare("ivy", &p, debug, &recent).unwrap();
        assert_eq!(
            t.prompt.schema["properties"]["target"]["enum"],
            json!(["ray", "human"])
        );
        assert!(t.prompt.user.contains("goal-ivy"));
        assert_eq!(t.prompt.user.contains("goal-ray"), debug);
        assert!(t.prompt.user.contains("Прогуляемся?"));
        for hidden in ["За горизонтом", "Далёкий голос", "goal-eve"] {
            assert!(!t.prompt.user.contains(hidden));
        }
        let out = t.finish(None).unwrap();
        assert_eq!(out.target.as_deref(), Some("ray"));
        assert_eq!(out.gesture, "wave");
        assert_eq!(out.world.actors[1].yaw, FRAC_PI_2);
        let wire = serde_json::to_string(&out).unwrap();
        assert!(!wire.contains("goal-") && !wire.contains("debug"));
    }
}

#[test]
fn model_cannot_impersonate_move_peers_or_control_the_host() {
    let (w, p) = fixture();
    let valid = decision(Some("ray"), 0.0, 0.0);
    let rejected = |value: Value| {
        assert_eq!(
            w.prepare("ivy", &p, false, &[])
                .unwrap()
                .finish(Some(&value.to_string()))
                .unwrap_err(),
            Error::Decision
        )
    };
    for (field, value) in [
        ("target", json!(null)),
        ("target", json!("eve")),
        ("target", json!("ivy")),
        ("gesture", json!("x.vrma")),
        ("action", json!("write")),
        ("actor", json!("ray")),
        ("trust", json!(100)),
        ("reply", json!("\u{202e}")),
        ("reply", json!("x".repeat(561))),
    ] {
        let mut invalid = valid.clone();
        invalid[field] = value;
        rejected(invalid);
    }
    let raw = decision(Some("ray"), 500.0, 0.0);
    let out = w
        .prepare("ivy", &p, false, &[])
        .unwrap()
        .finish(Some(&raw.to_string()))
        .unwrap();
    for i in [0, 2, 3] {
        assert_eq!(out.world.actors[i], w.actors[i]);
    }
    assert_eq!(out.action, Action::Help);
    assert_eq!(out.world.actors[1].yaw, FRAC_PI_2);
    assert!((1.84..1.86).contains(&out.world.actors[1].x));
}

#[test]
fn alone_has_no_implicit_target_and_motion_sweeps_unseen_obstacles() {
    let (mut w, p) = fixture();
    w.radius = 1.0;
    w.actors[2].x = 1.5;
    let run = |w: &World, d: Value| {
        w.prepare("ivy", &p, false, &[])
            .unwrap()
            .finish(Some(&d.to_string()))
    };
    let mut missing = decision(None, 0.0, 0.0);
    missing.as_object_mut().unwrap().remove("target");
    assert_eq!(run(&w, missing).unwrap_err(), Error::Decision);
    let out = run(&w, decision(None, 3.0, 0.0)).unwrap();
    assert!((0.79..0.81).contains(&out.world.actors[1].x));
    assert_eq!(out.target, None);
    let out = run(&w, decision(None, -50.0, -50.0)).unwrap();
    let a = &out.world.actors[1];
    assert!((a.x.hypot(a.z) - 3.0).abs() < 1e-8);
    w.actors[1].x = -9999.5;
    let out = run(&w, decision(None, -3.0, 0.0)).unwrap();
    assert_eq!(out.world.actors[1].x, -10000.0);
}

#[test]
fn offline_step_follows_own_motives_and_reacts_to_last_visible_speaker() {
    let (w, mut p) = fixture();
    p[0].config.drive = Drive::Bond;
    p[0].traits.empathy = 70;
    let recent = [line("human", "Помоги!"), line("eve", "Посмотри на меня")];
    let out = w
        .prepare("ivy", &p, false, &recent)
        .unwrap()
        .finish(None)
        .unwrap();
    assert_eq!(out.target.as_deref(), Some("human"));
    assert_eq!(out.action, Action::Help);
    let next = out
        .world
        .prepare("ivy", &p, false, &[line("ivy", &out.reply)])
        .unwrap()
        .finish(None)
        .unwrap();
    assert_ne!(out.action, next.action);
    assert_eq!(next.gesture, "nod");
}

#[test]
fn simulation_changes_only_the_matching_companion_and_keeps_chat_private() {
    let (w, mut p) = fixture();
    let path = std::env::temp_dir().join(format!("kepos-world-{}.sqlite", std::process::id()));
    let c = Companion::create(&path, "ivy", p[0].config.clone()).unwrap();
    let private = "Я люблю ночной джаз";
    let view = c
        .commit(
            c.prepare(0, private).unwrap(),
            &json!({
                "action":"ask","target":1,"signal":"help","reply":"Какие записи?", "memory":private
            })
            .to_string(),
        )
        .unwrap();
    let v = c.approve(view.revision, view.memories[0].id).unwrap();
    p[0].traits = v.traits;
    let simulate = |actor: &str, debug: bool| {
        let t = w
            .prepare(actor, &p, debug, &[line("human", "Публичный вопрос")])
            .unwrap();
        assert!(!t.prompt.user.contains(private));
        t.finish(Some(&decision(Some("human"), 0.0, 0.0).to_string()))
            .unwrap()
    };
    assert_eq!(
        c.apply_world(v.revision, &simulate("ray", false))
            .unwrap_err(),
        Error::Stale
    );
    assert_eq!(
        c.apply_world(v.revision, &simulate("ivy", true))
            .unwrap_err(),
        Error::Invalid
    );
    let out = simulate("ivy", false);
    let updated = c.apply_world(v.revision, &out).unwrap();
    assert_eq!(c.apply_world(v.revision, &out).unwrap_err(), Error::Stale);
    assert_eq!(updated.revision, v.revision + 1);
    assert_eq!((updated.trust, updated.stress), (v.trust, v.stress));
    assert!(updated.traits.empathy > v.traits.empathy);
    assert_eq!(updated.memories[0].text, private);
    let tick = updated.history.last().unwrap();
    assert_eq!(tick.kind, "tick");
    assert!(!tick.message.contains("Публичный вопрос"));
    assert!(!tick.reply.contains(&out.reply));
    let private_prompt = c
        .prepare(updated.revision, "Что ты помнишь?")
        .unwrap()
        .prompt
        .user;
    assert!(!private_prompt.contains("Публичный вопрос") && !private_prompt.contains(&out.reply));
    drop(c);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn world_accepts_new_avatars_and_gestures_and_honours_the_actors_policy() {
    use kepos_companion::{Harness, Initiative, Style};
    let (mut w, people) = fixture();
    w.actors[0].avatar = "orbit".into();
    w.actors[1].avatar = "kitten".into();
    let h = Harness {
        graph: None,
        name: "Тишина".into(),
        instruction: "Присмотрись".into(),
        context: 1,
        initiative: Initiative::Observe,
    };
    let recent = [line("ivy", "Раз"), line("ray", "Два"), line("eve", "Три")];
    let turn = || {
        w.prepare_with_behavior("ivy", &people, false, &recent, Style::Concise, Some(&h))
            .unwrap()
    };
    let t = turn();
    let data: Value = serde_json::from_str(&t.prompt.user).unwrap();
    assert_eq!(data["recent"], json!([recent[1]]));
    assert_eq!(data["self"]["style"], "concise");
    assert_eq!(data["self"]["harness"]["initiative"], "observe");
    assert!(
        !w.perceive("ray", &people, true)
            .unwrap()
            .to_string()
            .contains("Присмотрись")
    );
    let event = t.finish(None).unwrap();
    assert_eq!(event.gesture, "nod");
    assert_eq!(event.world.actors[1].x, 0.0);
    for gesture in ["idle", "nod", "wave", "happy", "surprised"] {
        let mut raw = decision(Some("ray"), 0.0, 0.0);
        raw["gesture"] = json!(gesture);
        assert_eq!(
            turn().finish(Some(&raw.to_string())).unwrap().gesture,
            gesture
        );
    }
}
