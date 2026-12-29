//! Public Rust API, without a JS adapter or an inference runtime.
#![cfg(all(feature = "sqlite", any(target_os = "linux", target_os = "macos")))]
use kepos_core::{
    library::topics::Plan,
    store::{
        Error, Identity, Query, Reader, Snapshot,
        bootstrap::Bootstrap,
        writer::{Change, Edit, Writer},
    },
};
use rusqlite::Connection;
use serde_json::json;
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, MetadataExt},
};

#[test]
fn validate_saved_inputs_and_commit_only_topics_and_summary() {
    let dir = std::env::temp_dir().join(format!("kepos-topics-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let file = dir.join("kepos.sqlite");
    let meta = fs::File::create_new(&file).unwrap().metadata().unwrap();
    let ident = || Identity {
        dev: meta.dev().to_string(),
        ino: meta.ino().to_string(),
    };
    let id = "f".repeat(36);
    let chat = json!({
        "id":id,"topics":[],"turns":[
            {"id":"a","question":"First","answer":"private-answer"},
            {"id":"b","question":"Second","answer":"private-answer","future":42},
            {"id":"c","branch":"child","question":"Other","answer":"private-other"}
        ],
        "branches":[{"id":"child","title":"private-title","parent":"root","at":"a","quote":"private-answer"}],
        "notes":[{"id":"n","at":"a","text":"private-note"}]
    });
    fs::write(dir.join(format!("{id}.json")), chat.to_string()).unwrap();
    Bootstrap::open(&dir, ident())
        .unwrap()
        .initialize()
        .unwrap();
    let db = Connection::open(&file).unwrap();
    let reader = Reader::open(&dir, ident()).unwrap();
    let writer = Writer::open(&dir, ident()).unwrap();
    let plan = || {
        reader
            .snapshot(Query::Reflection { id: id.clone() })
            .unwrap()
    };
    let edit = |edit| {
        writer.begin().unwrap().commit(
            Some(Change::Edit {
                id: id.clone(),
                updated: 99,
                edit,
            }),
            None,
        )
    };
    let pending = plan();
    assert!(!json!(pending).to_string().contains("private-"));
    let Snapshot::Reflection {
        guard: Some(first),
        plan: Plan::Pending { questions, .. },
        ..
    } = pending
    else {
        panic!()
    };
    assert_eq!(questions, ["First", "Second", "Other"]);
    let raw = r#"[{"title":"Test","questions":[1,2,3],"category":"Физика"}]"#;
    let reflect = |guard: &str, raw: &str| {
        edit(Edit::Reflect {
            guard: guard.to_owned(),
            raw: raw.to_owned(),
        })
    };
    // A changed question with the same ID and unchanged total is stale.
    db.execute(
        "UPDATE turns SET data=json_set(data,'$.question','Changed') WHERE id='b'",
        [],
    )
    .unwrap();
    assert_eq!(reflect(&first, raw), Err(Error::Stale));
    let Snapshot::Reflection {
        guard: Some(guard), ..
    } = plan()
    else {
        panic!()
    };
    assert_eq!(
        reflect(&guard, r#"[{"title":"Test","questions":[1,2]}]"#),
        Err(Error::Invalid)
    );
    assert_eq!(
        edit(Edit::Directions {
            branch: "root".into(),
            goals: vec!["bad".into()],
            areas: vec![]
        }),
        Err(Error::Invalid)
    );
    assert_eq!(
        edit(Edit::ResetDirections {
            branch: "missing".into()
        }),
        Err(Error::Branch)
    );
    edit(Edit::Directions {
        branch: "root".into(),
        goals: vec!["Образование".into()],
        areas: vec!["中文".into()],
    })
    .unwrap();
    // Force failure after writing the topic but before refreshing the index.
    db.execute_batch(
        "CREATE TRIGGER stop_update BEFORE UPDATE ON chats BEGIN SELECT RAISE(ABORT,'stop'); END;",
    )
    .unwrap();
    assert!(reflect(&guard, raw).is_err());
    assert_eq!(
        db.query_row("SELECT count(*) FROM topics", [], |r| r.get::<_, usize>(0))
            .unwrap(),
        0
    );
    db.execute_batch("DROP TRIGGER stop_update").unwrap();
    reflect(&guard, raw).unwrap();
    assert_eq!(reflect(&guard, raw), Err(Error::Stale));
    let Snapshot::Reflection {
        guard: None,
        plan: Plan::Cached { topics },
        ..
    } = plan()
    else {
        panic!()
    };
    assert_eq!(topics[0]["turns"], json!(["a", "b", "c"]));
    let Snapshot::Index { entries, .. } = reader.snapshot(Query::Index {}).unwrap() else {
        panic!()
    };
    assert_eq!(entries[0]["directions"]["areas"], json!(["中文"]));
    assert_eq!(entries[0]["labels"]["categories"], json!(["Физика"]));
    let Snapshot::Chat { chat, .. } = reader
        .snapshot(Query::Load {
            id: id.clone(),
            branch: None,
        })
        .unwrap()
    else {
        panic!()
    };
    assert_eq!(chat["turns"][1]["future"], 42);
    assert_eq!(chat["notes"][0]["text"], "private-note");
    db.execute_batch("INSERT INTO messages(messages,rank) VALUES('integrity-check',1)")
        .unwrap();
    drop(db);
    drop(writer);
    fs::remove_dir_all(dir).unwrap();
}
