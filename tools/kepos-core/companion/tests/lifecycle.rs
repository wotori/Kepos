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
