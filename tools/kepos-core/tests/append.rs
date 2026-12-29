//! A native host can start and continue a chat without reading old answers.
#![cfg(all(feature = "sqlite", any(target_os = "linux", target_os = "macos")))]
use kepos_core::store::{
    Error, Identity, Query, Reader, Snapshot,
    bootstrap::Bootstrap,
    writer::{Change, Job, NewChat, TurnTarget, Writer},
};
use serde_json::json;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};

#[test]
fn guarded_append_pins_the_path_and_is_atomic_with_the_receipt() {
    let dir = std::env::temp_dir().join(format!("kepos-append-test-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let file = dir.join("kepos.sqlite");
    let meta = fs::File::create_new(&file).unwrap().metadata().unwrap();
    let identity = || Identity {
        dev: meta.dev().to_string(),
        ino: meta.ino().to_string(),
    };
    fs::write(dir.join("projects"), r#"[{"id":"p","name":"项目"}]"#).unwrap();
    Bootstrap::open(&dir, identity())
        .unwrap()
        .initialize()
        .unwrap();
    let writer = Writer::open(&dir, identity()).unwrap();
    let reader = Reader::open(&dir, identity()).unwrap();
    let target = |next: &str, prev: &[&str]| TurnTarget {
        id: "chat".into(),
        branch: "root".into(),
        turn: next.into(),
        path: prev.iter().map(|s| s.to_string()).collect(),
        create: None,
    };
    let start = || TurnTarget {
        create: Some(NewChat {
            created_at: 10,
            project: Some("p".into()),
        }),
        ..target("a", &[])
    };
    let append = |turn: &str, branch: &str| {
        Some(Change::Append{
        updated:11,data:json!({"id":turn,"branch":branch,"model":"m","question":"新问题","answer":"Ответ","extension":[null,42]}).to_string()
    })
    };
    let receipt = |turn: &str| {
        Some(Job::Receipt {
            request: "job".into(),
            id: "chat".into(),
            branch: "root".into(),
            turn: turn.into(),
            stamp: 12,
        })
    };
    let view = || {
        let Snapshot::Chat { chat, .. } = reader
            .snapshot(Query::Load {
                id: "chat".into(),
                branch: Some("root".into()),
            })
            .unwrap()
        else {
            panic!()
        };
        chat
    };
    assert_eq!(
        writer.begin().unwrap().commit(append("a", "root"), None),
        Err(Error::Invalid)
    );
    assert_eq!(
        writer.begin().unwrap().prepare_turn(target("a", &[])),
        Err(Error::Missing)
    );
    let mut tx = writer.begin().unwrap();
    tx.prepare_turn(start()).unwrap();
    tx.commit(append("a", "root"), None).unwrap();
    let before = view();
    assert_eq!(before["project"], "p");
    assert_eq!(before["createdAt"], 10);
    assert_eq!(before["turns"][0]["extension"], json!([null, 42]));
    assert_eq!(
        writer.begin().unwrap().prepare_turn(start()),
        Err(Error::Invalid)
    );
    for rejected in [
        target("b", &["replaced"]),
        target("b", &[]),
        target("a", &["a"]),
    ] {
        assert_eq!(
            writer.begin().unwrap().prepare_turn(rejected),
            Err(Error::Invalid)
        );
    }
    writer
        .job(Job::Prepare {
            request: "job".into(),
            id: "chat".into(),
            branch: "root".into(),
            stamp: 11,
            paths: json!([{"name":"test.py","before":null,"after":"f".repeat(64)}]).to_string(),
        })
        .unwrap();
    let reserve = || {
        let mut tx = writer.begin().unwrap();
        tx.prepare_turn(target("b", &["a"])).unwrap();
        tx
    };
    reserve().rollback().unwrap();
    for change in [
        append("a", "root"),
        append("b", "sibling"),
        Some(Change::Delete { id: "chat".into() }),
        Some(Change::Append {
            updated: 13,
            data: r#"{"id":"b","branch":"root","question":"test","answer":42}"#.into(),
        }),
    ] {
        assert_eq!(reserve().commit(change, None), Err(Error::Invalid));
    }
    assert_eq!(
        reserve().commit(append("b", "root"), receipt("a")),
        Err(Error::Invalid)
    );
    assert_eq!(view(), before);
    reserve().commit(append("b", "root"), receipt("b")).unwrap();
    let after = view();
    assert_eq!(after["turns"][0], before["turns"][0]);
    assert_eq!(after["turns"][1]["id"], "b");
    let db = rusqlite::Connection::open(file).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT turn FROM owner_receipts WHERE request='job'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "b"
    );
    db.execute_batch("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
        .unwrap();
    drop((db, reader, writer));
    fs::remove_dir_all(dir).unwrap();
}
