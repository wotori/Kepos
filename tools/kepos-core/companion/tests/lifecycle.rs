use kepos_companion::{Companion, Config, Error, Traits};
use serde_json::{Value, json};
use std::path::PathBuf;

struct Fixture(PathBuf);
impl Fixture {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("kepos-pet-{}-{name}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn create(&self, name: &str) -> Companion {
        Companion::create(self.0.join(name), name, Config::new(name)).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn input(c: &Companion) -> Value {
    let v = c.view().unwrap();
    serde_json::from_str(
        &c.prepare(v.revision, "Что ты помнишь?")
            .unwrap()
            .prompt
            .user,
    )
    .unwrap()
}
fn answer(quote: &str) -> String {
    json!({"signal":"help","action":"ask","target":1,"reply":"Что тебе интересно?","memory":quote})
        .to_string()
}

#[test]
fn memory_requires_both_evidence_and_consent_then_outlives_recent_turns() {
    let f = Fixture::new("memory");
    let c = f.create("ivy");
    let quote = "Я люблю живопись";
    let view = c
        .commit(c.prepare(0, quote).unwrap(), &answer("Я люблю спорт"))
        .unwrap();
    assert!(view.memories.is_empty());
    let v = c
        .commit(c.prepare(1, quote).unwrap(), &answer(quote))
        .unwrap();
    assert_eq!(v.memories.len(), 1);
    assert_eq!(input(&c)["remembered"], json!([]));
    let memory = v.memories[0].id;
    let v = c.approve(v.revision, memory).unwrap();
    let mut rev = v.revision;
    for _ in 0..8 {
        rev = c
            .commit(c.prepare(rev, "Уточни").unwrap(), &answer(""))
            .unwrap()
            .revision;
    }
    drop(c);
    let restored = Companion::open(f.0.join("ivy")).unwrap();
    let prompt = input(&restored);
    assert!(!prompt["recent"].to_string().contains(quote));
    assert_eq!(prompt["remembered"], json!([quote]));
    assert_eq!(
        prompt["self"]["profile"]["behavior"]["empathy"],
        restored.view().unwrap().traits.empathy
    );
    let before = restored.prepare(rev, "Привет").unwrap();
    restored.forget(rev, memory).unwrap();
    assert_eq!(
        restored.commit(before, &answer("")).unwrap_err(),
        Error::Stale
    );
    assert!(!input(&restored).to_string().contains(quote));
    assert!(
        !restored
            .view()
            .unwrap()
            .graph(true)
            .to_string()
            .contains(quote)
    );
}

#[test]
fn turns_are_atomic_bound_to_identity_and_stale_after_a_write_from_another_process() {
    let f = Fixture::new("atomic");
    let a = f.create("a");
    let b = f.create("b");
    let turn = a.prepare(0, "Личное сообщение").unwrap();
    assert_eq!(b.commit(turn, &answer("")).unwrap_err(), Error::Stale);
    for raw in [
        "{}",
        r#"{"target":0,"action":"help","reply":"Hi"}"#,
        r#"{"target":1,"action":"help","reply":"Hi","trust":100}"#,
        r#"{"target":1,"action":"help","reply":""}"#,
    ] {
        assert_eq!(
            a.commit(a.prepare(0, "Привет").unwrap(), raw).unwrap_err(),
            Error::Decision
        );
    }
    let turn = a.prepare(0, "Привет").unwrap();
    let other = Companion::open(f.0.join("a")).unwrap();
    let next = other.tick(0, &[]).unwrap();
    assert_eq!(a.commit(turn, &answer("")).unwrap_err(), Error::Stale);
    assert_eq!(a.summary().unwrap(), ("a".into(), "a".into(), next.traits));
    assert_eq!(a.view().unwrap().history.len(), 1);
    assert_eq!(input(&a)["recent"], json!([]));
    assert!(!input(&b).to_string().contains("Личное сообщение"));
    assert!(Companion::create(f.0.join("a"), "new", Config::new("Мира")).is_err());
    assert_eq!(a.view().unwrap().revision, 1);
}

#[test]
fn retuning_freezes_drift_without_resetting_conversations_and_bounds_long_lives() {
    let f = Fixture::new("retune");
    let c = f.create("Ivy");
    let v = c
        .commit(c.prepare(0, "Мой вопрос").unwrap(), &answer(""))
        .unwrap();
    assert!(v.trust > 50);
    assert_ne!(v.traits, v.config.base);
    let mut cfg = v.config.clone();
    cfg.goal = "Исследовать космос".into();
    cfg.plasticity = 0;
    let tuned = c.tune(v.revision, cfg.clone()).unwrap();
    assert_eq!(tuned.traits, v.traits);
    let mut rev = tuned.revision;
    for _ in 0..10 {
        let after = c.tick(rev, &[]).unwrap();
        assert_eq!(after.traits, v.traits);
        assert_eq!(after.trust, v.trust);
        rev = after.revision;
    }
    assert!(input(&c).to_string().contains("Мой вопрос"));
    assert_eq!(input(&c)["self"]["profile"]["goal"], cfg.goal);
    cfg.plasticity = 100;
    cfg.base = Traits {
        empathy: 0,
        resolve: 99,
        curiosity: 10,
    };
    let mut v = c.tune(rev, cfg.clone()).unwrap();
    assert_eq!(v.traits, cfg.base);
    for _ in 0..100 {
        v = c.tick(v.revision, &[]).unwrap();
        assert!(
            v.traits.empathy <= 20
                && v.traits.curiosity <= 30
                && (79..=100).contains(&v.traits.resolve)
        );
    }
    assert_eq!(v.history.len(), 30);
    assert_eq!(v.trust, tuned.trust);
    assert!(v.history.windows(2).any(|w| w[0].action != w[1].action));
    cfg.plasticity = 101;
    assert_eq!(c.tune(v.revision, cfg).unwrap_err(), Error::Invalid);
}

#[test]
fn worlds_respond_to_numeric_neighbours_only() {
    let f = Fixture::new("peers");
    let curious = Traits {
        empathy: 0,
        resolve: 0,
        curiosity: 100,
    };
    let emphatic = Traits {
        empathy: 100,
        resolve: 0,
        curiosity: 0,
    };
    let a = f.create("a").tick(0, &[curious]).unwrap();
    let b = f.create("b").tick(0, &[emphatic]).unwrap();
    assert_ne!(a.history[0].message, b.history[0].message);
    assert_eq!((a.trust, a.stress), (b.trust, b.stress));
    assert!(a.memories.is_empty() && b.memories.is_empty());
}

#[test]
#[cfg(unix)]
fn database_is_private_and_never_opens_links() {
    use std::os::unix::fs::{MetadataExt, symlink};
    let f = Fixture::new("links");
    let _c = f.create("real");
    let path = f.0.join("real");
    assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o077, 0);
    symlink(&path, f.0.join("link")).unwrap();
    assert!(Companion::open(f.0.join("link")).is_err());
    std::fs::hard_link(&path, f.0.join("alias")).unwrap();
    assert!(Companion::open(path).is_err());
}

fn harness(context: u8) -> kepos_companion::Harness {
    kepos_companion::Harness {
        graph: None,
        name: "Следопыт".into(),
        instruction: "Найди одну ускользнувшую деталь".into(),
        context,
        initiative: kepos_companion::Initiative::Ask,
    }
}

#[test]
fn template_is_a_strict_allowlist_with_bounded_experience() {
    use kepos_companion::Character;
    let mut profile = Character::new(Config::new("Спутник"));
    profile.harness = Some(harness(8));
    profile.traits = Some(Traits {
        empathy: 80,
        resolve: 25,
        curiosity: 88,
    });
    let raw = json!(profile);
    assert_eq!(Character::parse(raw.clone()).unwrap(), profile);
    for (path, value) in [
        ("/format", json!("kepos.character/2")),
        ("/config/name", json!("вы")),
        ("/config/goal", json!(" ")),
        ("/config/role", json!("a\nb")),
        ("/config/drive", json!({"learn":null})),
        ("/config/plasticity", json!(101)),
        ("/config/base", json!([60, 45, 68])),
        ("/config/base/resolve", json!(110)),
        ("/avatar", json!("../avatar.vrm")),
        ("/about", json!("ш".repeat(121))),
        ("/about", json!("a\u{202e}b")),
        ("/style", json!("warm")),
        ("/traits", Value::Null),
        ("/traits", json!([60, 45, 68])),
        ("/traits/empathy", json!(81)),
        ("/traits/resolve", json!(24)),
        ("/traits/curiosity", json!(89)),
        ("/harness", Value::Null),
        ("/harness/name", json!("x".repeat(37))),
        ("/harness/instruction", json!("x".repeat(401))),
        ("/harness/context", json!(9)),
        ("/harness/initiative", json!("execute")),
    ] {
        let mut bad = raw.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert_eq!(Character::parse(bad), Err(Error::Invalid), "{path}");
    }
    for path in ["", "/config", "/config/base", "/traits", "/harness"] {
        let mut bad = raw.clone();
        bad.pointer_mut(path).unwrap()["memory"] = json!("quote");
        assert_eq!(Character::parse(bad), Err(Error::Invalid), "{path}");
    }
    let mut high = raw;
    high["config"]["base"]["empathy"] = json!(100);
    high["traits"]["empathy"] = json!(101);
    assert_eq!(Character::parse(high), Err(Error::Invalid));
}

#[test]
fn legacy_appearance_is_lazy_and_survives_tuning_and_reopening() {
    use kepos_companion::{Avatar, Style};
    let f = Fixture::new("legacy");
    let path = f.0.join("old");
    let c = f.create("old");
    let quote = "Я люблю лето";
    c.commit(c.prepare(0, quote).unwrap(), &answer(quote))
        .unwrap();
    drop(c);
    // The existing version 1 database was created before appearances.
    rusqlite::Connection::open(&path).unwrap().execute(
        "UPDATE companion SET state=json_remove(state,'$.view.avatar','$.view.about','$.view.style')", []
    ).unwrap();
    let c = Companion::open(&path).unwrap();
    assert_eq!(c.listing().unwrap().avatar, Avatar::Astronaut);
    assert_eq!(c.view().unwrap().style, Style::Reflective);
    assert_eq!(
        c.appearance(1, Avatar::Kate, " ".into(), Style::Concise)
            .unwrap_err(),
        Error::Invalid
    );
    let v = c
        .appearance(
            1,
            Avatar::Orbit,
            "Открыт к беседе".into(),
            Style::Storyteller,
        )
        .unwrap();
    assert_eq!(
        c.appearance(1, Avatar::Kate, "".into(), Style::Concise)
            .unwrap_err(),
        Error::Stale
    );
    c.tune(v.revision, Config::new("Луна")).unwrap();
    drop(c);
    let c = Companion::open(path).unwrap();
    let listing = c.listing().unwrap();
    assert_eq!(listing.avatar, Avatar::Orbit);
    assert_eq!(listing.about, "Открыт к беседе");
    let view = c.view().unwrap();
    assert_eq!(view.style, Style::Storyteller);
    assert_eq!(view.memories[0].text, quote);
    assert_eq!(input(&c)["self"]["profile"]["style"], "storyteller");
}

#[test]
fn portable_copies_have_fresh_sessions_and_optional_trait_drift() {
    use kepos_companion::{Avatar, Character, Style};
    let f = Fixture::new("copies");
    let c = f.create("source-id");
    let v = c.tune(0, Config::new("Умка")).unwrap();
    let v = c
        .appearance(
            v.revision,
            Avatar::Kitten,
            "Люблю зиму".into(),
            Style::Concise,
        )
        .unwrap();
    let v = c.harness(v.revision, Some(harness(3))).unwrap();
    let quote = "Я люблю живопись";
    let v = c
        .commit(c.prepare(v.revision, quote).unwrap(), &answer(quote))
        .unwrap();
    let v = c.approve(v.revision, v.memories[0].id).unwrap();
    assert_ne!(v.traits, v.config.base);
    let fresh = json!(v.template(false));
    assert!(fresh.get("traits").is_none());
    let experienced = json!(v.template(true));
    for raw in [&fresh, &experienced] {
        for private in [
            quote,
            "source-id",
            "Что тебе интересно?",
            "history",
            "memories",
            "stress",
            "trust",
            "revision",
        ] {
            assert!(!raw.to_string().contains(private));
        }
    }
    let blueprint = Character::parse(experienced).unwrap();
    let a = blueprint
        .instantiate(f.0.join("A"), "A", "Лёд", true)
        .unwrap();
    let b = blueprint
        .instantiate(f.0.join("B"), "B", "Снег", false)
        .unwrap();
    for companion in [&a, &b] {
        let copy = companion.view().unwrap();
        assert_eq!(copy.revision, 0);
        assert!(copy.history.is_empty() && copy.memories.is_empty());
        assert_eq!(copy.avatar, Avatar::Kitten);
        assert_eq!(copy.style, Style::Concise);
        assert_eq!(copy.harness, Some(harness(3)));
        assert_eq!(input(companion)["recent"], json!([]));
        assert_eq!(input(companion)["remembered"], json!([]));
    }
    assert_eq!(a.view().unwrap().traits, v.traits);
    assert_eq!(b.view().unwrap().traits, v.config.base);
    assert_eq!(
        input(&a)["self"]["profile"]["behavior"]["curiosity"],
        v.traits.curiosity
    );
    a.tick(0, &[]).unwrap();
    assert_eq!(b.view().unwrap().revision, 0);
    assert_eq!(c.view().unwrap().revision, v.revision);
    let invalid = f.0.join("invalid");
    assert!(matches!(
        blueprint.instantiate(&invalid, "C", "Вы", true),
        Err(Error::Invalid)
    ));
    assert!(!invalid.exists());
}

#[test]
fn harness_caps_recall_and_recent_turns_without_destroying_approved_memory() {
    let f = Fixture::new("policy");
    let c = f.create("ivy");
    let quote = "Я люблю север";
    let v = c
        .commit(c.prepare(0, quote).unwrap(), &answer(quote))
        .unwrap();
    let v = c.approve(v.revision, v.memories[0].id).unwrap();
    let v = c.tick(v.revision, &[]).unwrap();
    let v = c.harness(v.revision, Some(harness(1))).unwrap();
    let turn = c.prepare(v.revision, "Привет").unwrap();
    assert!(!turn.prompt.system.contains(&harness(1).instruction));
    let data: Value = serde_json::from_str(&turn.prompt.user).unwrap();
    assert_eq!(data["self"]["harness"]["initiative"], "ask");
    assert_eq!(data["recent"].as_array().unwrap().len(), 1);
    assert_eq!(data["remembered"], json!([quote]));
    assert!(!data["lastWorldEvent"].is_null());
    let v = c.harness(v.revision, Some(harness(0))).unwrap();
    assert_eq!(c.commit(turn, &answer("")).unwrap_err(), Error::Stale);
    let data = input(&c);
    assert!(data["lastWorldEvent"].is_null());
    assert_eq!(data["recent"], json!([]));
    assert_eq!(data["remembered"], json!([]));
    let another = "Я люблю юг";
    let v = c
        .commit(c.prepare(v.revision, another).unwrap(), &answer(another))
        .unwrap();
    assert_eq!(v.memories.len(), 1);
    assert_eq!(
        c.harness(v.revision, Some(harness(9))).unwrap_err(),
        Error::Invalid
    );
    let v = c.harness(v.revision, None).unwrap();
    assert!(json!(v.template(false)).get("harness").is_none());
    assert_eq!(input(&c)["remembered"], json!([quote]));
}
