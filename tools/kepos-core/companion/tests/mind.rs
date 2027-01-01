use kepos_companion::{
    Action, Channel, Character, Checkpoint, Companion, Config, Error, Harness, Initiative,
    PrivateSnapshot, View,
    world::{Line, Person, World},
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;

struct Fixture(PathBuf);
impl Fixture {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("kepos-mind-{}-{name}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn create(&self) -> Companion {
        Companion::create(self.0.join("ivy"), "owner-ivy", Config::new("Ива")).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn prepare(v: &View, lines: &[Line], distance: f64) -> kepos_companion::world::Turn {
    let w: World = serde_json::from_value(json!({
    "format":"kepos.world/1","title":"Поле","radius":5,
    "actors":[{"id":"human","avatar":"kate","x":0,"z":1,"yaw":0},
        {"id":v.id,"avatar":"orbit","x":0,"z":0,"yaw":0},
        {"id":"old-ray","avatar":"david","x":distance,"z":0,"yaw":0}]
    }))
    .unwrap();
    let peer = Config::new("Ясень");
    let people = [
        Person {
            id: v.id.clone(),
            config: v.config.clone(),
            traits: v.traits,
        },
        Person {
            id: "old-ray".into(),
            traits: peer.base,
            config: peer,
        },
    ];
    w.prepare_with_mind(
        &v.id,
        &people,
        false,
        lines,
        v.style,
        v.harness.as_ref(),
        &v.mind,
    )
    .unwrap()
}
fn line() -> Line {
    Line {
        actor: "old-ray".into(),
        text: "Повременим?".into(),
    }
}
fn step(db: &Companion, lines: &[Line], target: &str, signal: &str, action: &str) -> View {
    let v = db.view().unwrap();
    let raw = json!({"target":target,"action":action,"signal":signal,"gesture":"nod","dx":0,"dz":0,"reply":"Сейчас?"});
    let out = prepare(&v, lines, 2.0)
        .finish(Some(&raw.to_string()))
        .unwrap();
    assert!(!json!(out).to_string().contains("signal"));
    assert!(!json!(out).to_string().contains("Ясень"));
    db.apply_world(v.revision, &out).unwrap()
}
fn talk(db: &Companion, quote: &str) -> View {
    let raw = json!({"memory":quote,"action":"ask","signal":"help","target":1,"reply":"Расскажи о своих планах"});
    let turn = db.prepare(db.view().unwrap().revision, quote).unwrap();
    db.commit(turn, &raw.to_string()).unwrap()
}
fn test_quote(db: &Companion) -> View {
    let v = talk(db, "Запомни акварель");
    db.approve(v.revision, v.memories[0].id).unwrap();
    talk(db, "Секретные планы")
}

#[test]
fn the_next_turn_uses_revised_goals_and_per_contact_responses_without_overwriting_owner_goals() {
    let f = Fixture::new("adapt");
    let db = f.create();
    let v = db
        .outlook(
            0,
            "Наблюдательная".into(),
            "Уважение к чужому выбору".into(),
        )
        .unwrap();
    assert!(matches!(
        db.outlook(0, "".into(), "".into()),
        Err(Error::Stale)
    ));
    assert!(matches!(
        db.outlook(1, "".into(), "a".repeat(161)),
        Err(Error::Invalid)
    ));
    let t = step(&db, &[], "old-ray", "press", "press");
    assert_eq!(t.mind.episodes[0].signal, None);
    let r = step(&db, &[line()], "old-ray", "resist", "ask");
    assert_eq!(r.mind.bonds.len(), 1);
    assert_eq!(r.mind.bonds[0].name, "Ясень");
    assert!(r.mind.bonds[0].trust < 50);
    assert!(r.mind.bonds[0].tension > 20);
    assert_eq!(r.mind.bonds[0].encounters, 2);
    assert_ne!(r.mind.focus, t.mind.focus);
    assert!(r.mind.mood < t.mind.mood);
    assert!(r.mind.reflection.contains("отказ"));
    assert_eq!(r.config.goal, v.config.goal);
    let o = step(&db, &[line()], "human", "resist", "help");
    assert_eq!(o.mind.bonds[0].trust, 52);
    assert_eq!(o.mind.bonds[1].trust, r.mind.bonds[0].trust);
    let visible: Value = serde_json::from_str(&prepare(&o, &[], 2.0).prompt.user).unwrap();
    assert_eq!(visible["self"]["mind"]["values"], o.mind.values);
    assert_eq!(visible["self"]["mind"]["focus"], o.mind.focus);
    assert_eq!(
        visible["nearby"][1]["myView"]["trust"],
        r.mind.bonds[0].trust
    );
    let distant = prepare(&o, &[], 20.0).prompt.user;
    assert!(!distant.contains("old-ray") && !distant.contains("Ясень"));
    let v = step(
        &db,
        &[
            line(),
            Line {
                actor: "owner-ivy".into(),
                text: "Понял".into(),
            },
        ],
        "old-ray",
        "press",
        "ask",
    );
    assert_eq!(v.mind.episodes.last().unwrap().signal, None);
    let _ = step(&db, &[line()], "old-ray", "press", "resist");
    let v = step(&db, &[line()], "old-ray", "press", "resist");
    let rules = prepare(&v, &[line()], 2.0).finish(None).unwrap();
    assert_eq!(rules.action, Action::Reconcile);
}

#[test]
fn context_is_bounded_by_graph_and_harness_and_isolated_between_domains() {
    let f = Fixture::new("context");
    let db = f.create();
    test_quote(&db);
    let v = step(&db, &[line()], "old-ray", "resist", "press");
    assert!(
        !prepare(&v, &[], 2.0)
            .prompt
            .user
            .contains("Секретные планы")
    );
    for _ in 0..15 {
        talk(&db, "Акварель");
    }
    let v = db.view().unwrap();
    assert_eq!(v.mind.compacted, 9);
    assert!(v.mind.episodes.len() <= 9);
    assert!(!v.mind.summary.is_empty());
    let private: Value = serde_json::from_str(
        &db.prepare_with_limit(v.revision, "Акварель?", 1)
            .unwrap()
            .prompt
            .user,
    )
    .unwrap();
    assert_eq!(private["self"]["mind"]["summary"], v.mind.summary);
    assert_eq!(private["recent"].as_array().unwrap().len(), 1);
    assert_eq!(private["remembered"], json!(["Запомни акварель"]));
    assert!(!private.to_string().contains("old-ray"));
    let public: Value = serde_json::from_str(&prepare(&v, &[], 2.0).prompt.user).unwrap();
    assert!(public["self"]["mind"].get("summary").is_none());
    assert!(!public.to_string().contains("акварель"));
    let mut redacted = v.mind.clone();
    redacted.redact_for_field();
    assert_eq!(redacted.episodes.len(), 1);
    assert_eq!(redacted.episodes[0].channel, Channel::Field);
    assert_eq!(redacted.compacted, 0);
    assert!(db.prepare_with_limit(v.revision, "х", 13).is_err());
    let off = db
        .prepare_with_limit(v.revision, "Увлекаюсь спортом", 0)
        .unwrap();
    assert!(!off.prompt.user.contains("Запомни акварель"));
    assert_eq!(
        off.prompt.schema["properties"]["memory"]["enum"],
        json!([""])
    );
    let v = db
        .commit(
            off,
            r#"{"target":1,"action":"help","reply":"Каким?","memory":"Увлекаюсь спортом"}"#,
        )
        .unwrap();
    assert!(!v.memories.iter().any(|m| m.text == "Увлекаюсь спортом"));
    let h = Harness {
        name: "Наблюдатель".into(),
        instruction: "Слушай".into(),
        context: 0,
        initiative: Initiative::Observe,
        graph: None,
    };
    let v = db.harness(v.revision, Some(h)).unwrap();
    let w = prepare(&v, &[line()], 2.0);
    for marker in ["myView", "lessons", "focus", "Повременим"] {
        assert!(!w.prompt.user.contains(marker));
    }
}

#[test]
fn private_file_never_restores_foreign_ids_and_only_includes_approved_quotes() {
    let f = Fixture::new("transfer");
    let db = f.create();
    test_quote(&db);
    let v = step(&db, &[line()], "old-ray", "press", "ask");
    assert!(matches!(db.private_snapshot(0), Err(Error::Stale)));
    let backup = json!(db.private_snapshot(v.revision).unwrap());
    assert!(Character::parse(backup.clone()).is_err());
    for text in [
        "old-ray",
        "owner-ivy",
        "Секретные планы",
        "Повременим",
        "Сейчас?",
        "Расскажи о своих планах",
    ] {
        assert!(!backup.to_string().contains(text));
    }
    assert_eq!(backup["memories"], json!(["Запомни акварель"]));
    for (path, value) in [
        ("/mind/episodes/0/lesson", json!("Неизвестная инструкция")),
        ("/mind/bonds/0/peer", json!("old-ray")),
        ("/mind/bonds/0/trust", json!(140)),
        ("/mind/mood", json!(101)),
        ("/mind/episodes/0/step", json!(0)),
        ("/mind/values", json!("a\nb")),
        ("/memories", json!(["", ""])),
        ("/memories", json!(["люблю", "люблю"])),
        ("/format", json!("kepos.character/1")),
    ] {
        let mut bad = backup.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(PrivateSnapshot::parse(bad).is_err(), "{path}");
    }
    let mut bad = backup.clone();
    bad["mind"]["token"] = json!("foreign-credential");
    assert!(PrivateSnapshot::parse(bad).is_err());
    let copy = PrivateSnapshot::parse(backup)
        .unwrap()
        .instantiate(f.0.join("copy"), "copy", "Луна")
        .unwrap();
    let v = copy.view().unwrap();
    assert_eq!(v.mind.bonds[0].peer, "#1");
    assert!(v.history.is_empty());
    assert!(!prepare(&v, &[], 2.0).prompt.user.contains("myView"));
    assert_eq!(v.memories.len(), 1);
    assert!(
        copy.prepare(v.revision, "Что ты помнишь?")
            .unwrap()
            .prompt
            .user
            .contains("Запомни акварель")
    );
    copy.forget(v.revision, v.memories[0].id).unwrap();
    assert!(db.view().unwrap().memories.iter().any(|m| m.approved));
    let v = step(&copy, &[line()], "old-ray", "help", "ask");
    assert_eq!(v.mind.bonds.len(), 2);
    assert_eq!(v.mind.bonds[0].encounters, 1);
}

#[test]
fn checkpoints_remap_only_the_maps_contacts_and_replay_without_owner_context() {
    let f = Fixture::new("fork");
    let db = f.create();
    test_quote(&db);
    step(&db, &[], "human", "resist", "ask");
    let v = step(&db, &[line()], "old-ray", "press", "help");
    let data = json!(db.checkpoint(v.revision, &["old-ray".into()]).unwrap());
    let wire = data.to_string();
    for marker in [
        "human",
        "talk",
        "Запомни акварель",
        "Секретные планы",
        "owner-ivy",
    ] {
        assert!(!wire.contains(marker));
    }
    let checkpoint: Checkpoint = serde_json::from_value(data).unwrap();
    let file = f.0.join("fork");
    let peers = |id: &str| BTreeMap::from([("old-ray".into(), id.to_owned())]);
    for invalid in ["human", "copy", "../x"] {
        assert!(
            checkpoint
                .fork(&file, "copy", "Тина", &peers(invalid))
                .is_err()
        );
        assert!(!file.exists());
    }
    let clone = checkpoint
        .fork(&file, "copy", "Тина", &peers("new-ray"))
        .unwrap();
    let restored = clone.view().unwrap();
    assert_eq!(restored.mind.bonds[0].peer, "new-ray");
    assert_eq!(restored.mind.bonds[0].trust, v.mind.bonds[0].trust);
    assert_eq!(restored.mind.focus, v.mind.focus);
    assert!(restored.memories.is_empty() && restored.history.is_empty());
    assert_eq!(restored.mind.episodes.len(), 2);
    clone.tick(restored.revision, &[]).unwrap();
    assert_eq!(db.view().unwrap().revision, v.revision);
    assert!(
        checkpoint
            .fork(&file, "copy", "Тина", &peers("other"))
            .is_err()
    );
}

#[test]
fn old_database_migrates_lazily_and_local_invalid_memory_is_refused() {
    let f = Fixture::new("legacy");
    let path = f.0.join("ivy");
    drop(f.create());
    let write = |sql| {
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute(sql, [])
            .unwrap();
    };
    write("UPDATE companion SET state=json_remove(state,'$.view.mind')");
    let db = Companion::open(&path).unwrap();
    assert!(db.view().unwrap().mind.episodes.is_empty());
    let v = db.tick(0, &[]).unwrap();
    assert_eq!(v.mind.episodes[0].channel, Channel::Simulation);
    drop(db);
    let db = Companion::open(&path).unwrap();
    assert_eq!(db.view().unwrap().mind.focus, v.mind.focus);
    write("UPDATE companion SET state=json_set(state,'$.view.mind.mood',900)");
    assert!(matches!(db.view(), Err(Error::Storage)));
}

#[test]
fn blueprint_includes_only_its_authored_outlook_while_legacy_omits_it() {
    let f = Fixture::new("outlook");
    let db = f.create();
    assert!(
        json!(db.view().unwrap().template(false))
            .get("outlook")
            .is_none()
    );
    db.outlook(0, "Сдержанный".into(), "Уважение".into())
        .unwrap();
    test_quote(&db);
    let v = step(&db, &[line()], "old-ray", "ask", "help");
    let raw = json!(v.template(false));
    assert_eq!(
        raw["outlook"],
        json!({"temperament":"Сдержанный","values":"Уважение"})
    );
    for private in [
        "Запомни акварель",
        "Ясень",
        "old-ray",
        "compacted",
        "focus",
        "episodes",
        "mood",
        "reflection",
    ] {
        assert!(!raw.to_string().contains(private));
    }
    let copy = Character::parse(raw.clone())
        .unwrap()
        .instantiate(f.0.join("copy"), "copy", "Ирис", true)
        .unwrap();
    let mind = copy.view().unwrap().mind;
    assert_eq!(mind.temperament, v.mind.temperament);
    assert_eq!(mind.values, v.mind.values);
    assert!(mind.episodes.is_empty() && mind.bonds.is_empty());
    let mut backup = json!(db.private_snapshot(v.revision).unwrap());
    backup["character"]["outlook"]["values"] = json!("Тайное правило");
    assert!(PrivateSnapshot::parse(backup).is_err());
    for invalid in [
        json!({"temperament":"","values":""}),
        json!({"temperament":"x"}),
        json!({"temperament":"x","values":"\u{202e}"}),
        json!({"temperament":"x","values":"добро","memory":"утечка"}),
        json!({"temperament":"x","values":"a".repeat(161)}),
        Value::Null,
    ] {
        let mut bad = raw.clone();
        bad["outlook"] = invalid;
        assert!(Character::parse(bad).is_err());
    }
}

#[test]
fn switching_models_and_approving_a_quote_keep_its_origin_even_after_history_rolls_over() {
    use kepos_companion::Source;
    let f = Fixture::new("source");
    let db = f.create();
    let digest = "a".repeat(64);
    let first = Source::inference("ollama:gemma4:26b", Some(&digest), false).unwrap();
    let next = Source::model("openrouter:example/other").unwrap();
    let quote = "Люблю акварель";
    let raw = json!({"target":1,"signal":"ask","action":"help","reply":"Расскажи о красках.","memory":quote}).to_string();
    let v = db
        .commit_from(db.prepare(0, quote).unwrap(), &raw, first.clone())
        .unwrap();
    let v = db
        .commit_from(db.prepare(v.revision, quote).unwrap(), &raw, next.clone())
        .unwrap();
    assert_eq!(v.history[0].source, first);
    assert_eq!(v.history[1].source, next);
    assert_eq!(v.mind.episodes.last().unwrap().source, next);
    assert_eq!(v.memories.len(), 1);
    let v = db.approve(v.revision, v.memories[0].id).unwrap();
    assert_eq!(v.memories[0].source, first);
    for text in [
        json!(v.template(true)).to_string(),
        v.graph(true).to_string(),
        db.prepare(v.revision, "Что ты помнишь?")
            .unwrap()
            .prompt
            .user,
        prepare(&v, &[], 2.0).prompt.user,
    ] {
        assert!(
            !text.contains("gemma4") && !text.contains(&digest) && !text.contains("example/other")
        );
    }
    let v = db.tune(v.revision, v.config).unwrap();
    assert_eq!(v.history.last().unwrap().source, Source::Owner);
    for i in 0..31 {
        db.tick(v.revision + i, &[]).unwrap();
    }
    let db = Companion::open(f.0.join("ivy")).unwrap();
    let v = db.view().unwrap();
    assert!(v.history.iter().all(|e| e.source == Source::Simulation));
    assert_eq!(v.memories[0].source, first);
    let backup = json!(db.private_snapshot(v.revision).unwrap());
    assert_eq!(backup["memorySources"], json!([first]));
    let restored = PrivateSnapshot::parse(backup)
        .unwrap()
        .instantiate(f.0.join("copy"), "copy", "Ива")
        .unwrap()
        .view()
        .unwrap();
    assert_eq!(restored.memories[0].source, first);
    assert_eq!(restored.mind.episodes[0].source, first);
    assert_eq!(restored.mind.episodes[1].source, next);
}

#[test]
fn only_the_latest_encounter_labels_the_bond_and_each_episode_keeps_its_own_source() {
    use kepos_companion::Source;
    let f = Fixture::new("bondsource");
    let db = f.create();
    let raw = json!({"target":"old-ray","action":"ask","signal":"help","gesture":"nod","dx":0,"dz":0,"reply":"Сейчас?"}).to_string();
    let model = Source::model("ollama:actor").unwrap();
    let out = prepare(&db.view().unwrap(), &[line()], 2.0)
        .finish_from(&raw, model.clone())
        .unwrap();
    assert!(!json!(out).to_string().contains("ollama:actor"));
    let v = db.apply_world(0, &out).unwrap();
    assert_eq!(v.history[0].source, model);
    assert_eq!(v.mind.bonds[0].source, model);
    assert!(
        !prepare(&v, &[line()], 2.0)
            .prompt
            .user
            .contains("ollama:actor")
    );
    let peers = BTreeMap::from([("old-ray".into(), "new-ray".into())]);
    let fork = db
        .checkpoint(v.revision, &["old-ray".into()])
        .unwrap()
        .fork(f.0.join("fork"), "copy", "Тина", &peers)
        .unwrap()
        .view()
        .unwrap();
    assert_eq!(fork.mind.bonds[0].source, model);
    assert_eq!(fork.mind.episodes[0].source, model);
    let rules = prepare(&v, &[line()], 2.0).finish(None).unwrap();
    let v = db.apply_world(v.revision, &rules).unwrap();
    assert_eq!(v.history[1].source, Source::Rules);
    assert_eq!(v.mind.episodes[0].source, model);
    assert_eq!(v.mind.episodes[1].source, Source::Rules);
    assert_eq!(v.mind.bonds[0].source, Source::Rules);
}

#[test]
fn untrusted_model_output_cannot_annotate_itself_and_legacy_sources_stay_unknown() {
    use kepos_companion::Source;
    let f = Fixture::new("unknown");
    let db = f.create();
    for invalid in [
        "",
        "http://example.org",
        "ollama:/home/a",
        "llama:abc:/Users/a",
        "openrouter:a/sk-secret",
        "a:b?token=value",
    ] {
        assert!(Source::model(invalid).is_err());
    }
    assert!(Source::inference("ollama:example", Some("abcdef"), false).is_err());
    let fake = json!({"target":1,"action":"help","reply":"Я здесь","source":{"kind":"model","model":"ollama:fake"}});
    assert!(
        db.commit_from(
            db.prepare(0, "Привет").unwrap(),
            &fake.to_string(),
            Source::Rules
        )
        .is_err()
    );
    assert_eq!(db.view().unwrap().revision, 0);
    let v = test_quote(&db);
    let mut backup = json!(db.private_snapshot(v.revision).unwrap());
    assert!(backup.get("memorySources").is_none());
    let old = PrivateSnapshot::parse(backup.clone()).unwrap();
    assert_eq!(old.mind.episodes[0].source, Source::Unknown);
    for invalid in [
        json!([]),
        json!([{"kind":"owner"}]),
        json!([{"kind":"model","model":"ollama:fake","token":"oops"}]),
    ] {
        backup["memorySources"] = invalid;
        assert!(PrivateSnapshot::parse(backup.clone()).is_err());
    }
}
