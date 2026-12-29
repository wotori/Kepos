//! Public commands exercised against a private, pre-migration archive.
#![cfg(all(feature = "sqlite", any(target_os = "linux", target_os = "macos")))]
use kepos_core::store::{
    Error, Identity, Query, Reader, Snapshot,
    bootstrap::Bootstrap,
    writer::{Change, Edit, Writer},
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};

#[test]
fn edit_keeps_ancestry_and_untouched_rows_and_rolls_back_bad_references() {
    let dir = std::env::temp_dir().join(format!("kepos-edit-test-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let db_path = dir.join("kepos.sqlite");
    let meta = fs::File::create_new(&db_path).unwrap().metadata().unwrap();
    let identity = || Identity {
        dev: meta.dev().to_string(),
        ino: meta.ino().to_string(),
    };
    let id = "e".repeat(36);
    let chat = json!({
        "id":id, "custom":{"extra":[true,null]}, "createdAt":7,
        "turns":[
            {"id":"a","question":"First","answer":"one"},
            {"id":"b","question":"Second","answer":"two"},
            {"id":"c","branch":"fork","question":"Third","answer":"three","future":{"k":5}}
        ],
        "branches":[{"id":"fork","title":"Other","parent":"root","at":"a","quote":"one"}],
        "notes":[{"id":"n","at":"a","text":"shared"},{"id":"m","at":"b","text":"later"}]
    });
    fs::write(dir.join(format!("{id}.json")), chat.to_string()).unwrap();
    fs::write(dir.join("projects"), r#"[{"id":"p","name":"项目"}]"#).unwrap();
    Bootstrap::open(&dir, identity())
        .unwrap()
        .initialize()
        .unwrap();
    let writer = Writer::open(&dir, identity()).unwrap();
    let reader = Reader::open(&dir, identity()).unwrap();
    let db = Connection::open(&db_path).unwrap();
    let rows = || {
        db.query_row("SELECT rowid, data FROM turns WHERE id='c'", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
        })
        .unwrap()
    };
    let untouched = rows();
    let read = || {
        let Snapshot::Chat { chat, .. } = reader
            .snapshot(Query::Load {
                id: id.clone(),
                branch: None,
            })
            .unwrap()
        else {
            panic!()
        };
        chat
    };
    let edit = |edit, updated| {
        writer.begin().unwrap().commit(
            Some(Change::Edit {
                id: id.clone(),
                updated,
                edit,
            }),
            None,
        )
    };
    let rename = |branch: &str, title: &str| Edit::Rename {
        branch: branch.into(),
        title: title.into(),
    };
    let star = |note: &str, enabled| Edit::Insight {
        branch: "fork".into(),
        note: note.into(),
        enabled,
    };
    let project = |project: &str| Edit::Project {
        project: project.into(),
    };
    let original = read();
    assert_eq!(edit(rename("missing", "x"), 9), Err(Error::Branch));
    assert_eq!(
        edit(rename("root", &"💡".repeat(51)), 9),
        Err(Error::Invalid)
    );
    assert_eq!(edit(star("m", true), 9), Err(Error::Branch));
    assert_eq!(edit(project("unknown"), 9), Err(Error::Missing));
    assert_eq!(read(), original);
    edit(rename("root", "  Чат  "), 10).unwrap();
    edit(rename("fork", "分支"), 11).unwrap();
    edit(project("p"), 12).unwrap();
    edit(star("n", true), 13).unwrap();
    edit(star("n", true), 14).unwrap();
    let after = read();
    assert_eq!(after["title"], "Чат");
    assert_eq!(after["branches"][0]["title"], "分支");
    assert_eq!(after["branches"][0]["titleMode"], "manual");
    assert_eq!(after["project"], "p");
    assert_eq!(after["custom"], chat["custom"]);
    assert_eq!(after["notes"][0]["insightAt"], 13);
    let Snapshot::Index { entries, .. } = reader.snapshot(Query::Index {}).unwrap() else {
        panic!()
    };
    assert_eq!(entries[0]["row"]["insights"], 1);
    assert_eq!(entries[0]["row"]["project"], "p");
    edit(star("n", false), 15).unwrap();
    edit(project(""), 16).unwrap();
    let before = read();
    assert!(before.get("project").is_none());
    assert!(before["notes"][0].get("insightAt").is_none());
    let compact = |turns: Value, notes: Value| {
        writer.begin().unwrap().commit(
            Some(Change::Compact {
                updated: 22,
                data: json!({"id":id,"turns":turns,"branches":[0],"notes":notes,"topics":[]})
                    .to_string(),
            }),
            None,
        )
    };
    for invalid in [
        json!([0, 2, 2]),
        json!([0, 2, 1]),
        json!([0, 4]),
        json!([0, 1, 2, 3]),
        json!([0, null]),
        json!([0, -1]),
    ] {
        assert!(compact(invalid, json!([0])).is_err());
        assert_eq!(read(), before);
        assert_eq!(rows(), untouched);
    }
    // A bad reference in a later collection rolls back previously shifted turns.
    assert!(compact(json!([0, 2]), json!([10])).is_err());
    assert_eq!(read(), before);
    compact(json!([0, 2]), json!([0])).unwrap();
    assert_eq!(rows(), untouched);
    let saved = read();
    assert_eq!(saved["turns"][1], before["turns"][2]);
    assert_eq!(saved["notes"], json!([before["notes"][0]]));
    assert_eq!(saved["topics"], json!([]));
    db.execute(
        "INSERT INTO messages(messages,rank) VALUES('integrity-check',1)",
        [],
    )
    .unwrap();
    drop((db, reader, writer));
    fs::remove_dir_all(dir).unwrap();
}
