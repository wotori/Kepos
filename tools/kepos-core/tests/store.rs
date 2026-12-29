//! Exercise the public adapters from a native host without Node or a production database.
#![cfg(all(unix, feature = "sqlite"))]

use kepos_core::store::writer::{Change, Project, Writer};
use kepos_core::store::{Error, Identity, Query, Reader, Snapshot};
use rusqlite::Connection;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};

#[test]
fn writer_guard_serializes_changes_and_rolls_back_partial_lists() {
    let dir = std::env::temp_dir().join(format!("kepos-writer-test-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let file = dir.join("kepos.sqlite");
    let observer = Connection::open(&file).unwrap();
    observer.busy_timeout(std::time::Duration::ZERO).unwrap();
    observer
        .execute_batch(
            "PRAGMA application_id=0x4b45504f;
         PRAGMA user_version=1;
         CREATE TABLE projects(id TEXT PRIMARY KEY, position INTEGER, name TEXT);",
        )
        .unwrap();
    let meta = fs::symlink_metadata(&file).unwrap();
    let writer = Writer::open(
        &dir,
        Identity {
            dev: meta.dev().to_string(),
            ino: meta.ino().to_string(),
        },
    )
    .unwrap();
    let guard = writer.begin().unwrap();
    assert!(observer.execute_batch("BEGIN IMMEDIATE").is_err());
    drop(guard);
    observer.execute_batch("BEGIN IMMEDIATE; ROLLBACK").unwrap();
    let projects = |names: &[&str]| {
        Some(Change::Projects {
            rows: names
                .iter()
                .map(|name| Project {
                    id: "p".into(),
                    name: name.to_string(),
                })
                .collect(),
        })
    };
    writer
        .begin()
        .unwrap()
        .commit(projects(&["Original"]), None)
        .unwrap();
    assert!(
        writer
            .begin()
            .unwrap()
            .commit(projects(&["New", "Duplicate"]), None)
            .is_err()
    );
    let name: String = observer
        .query_row("SELECT name FROM projects", [], |r| r.get(0))
        .unwrap();
    assert_eq!(name, "Original");
    writer.begin().unwrap().rollback().unwrap();
    drop(writer);
    drop(observer);
    fs::remove_file(file).unwrap();
    fs::remove_dir(dir).unwrap();
}

#[test]
fn native_reader_follows_the_fork_and_observes_only_committed_changes() {
    let dir = std::env::temp_dir().join(format!("kepos-store-test-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let file = dir.join("kepos.sqlite");
    let writer = Connection::open(&file).unwrap();
    writer
        .execute_batch(
            r#"PRAGMA application_id=0x4b45504f;
               PRAGMA user_version=1;
               CREATE TABLE chats (id, metadata);
               CREATE TABLE turns (chat, position, data);
               CREATE TABLE branches (chat, position, data);
               CREATE TABLE notes (chat, position, data);
               CREATE TABLE topics (chat, position, data);
               INSERT INTO chats VALUES ('c', '{"id":"c","topics":[],"extra":42}');
               INSERT INTO turns VALUES ('c', 2, '{"id":"last","branch":"side"}'),
                                        ('c', 0, '{"id":"first","branch":"root"}'),
                                        ('c', 1, '{"id":"next","branch":"root"}');
               INSERT INTO branches VALUES ('c', 0, '{"id":"side","parent":"root","at":"first"}');"#,
        )
        .unwrap();
    let meta = fs::symlink_metadata(&file).unwrap();
    let reader = Reader::open(
        &dir,
        Identity {
            dev: meta.dev().to_string(),
            ino: meta.ino().to_string(),
        },
    )
    .unwrap();
    let query = || Query::Load {
        id: "c".into(),
        branch: Some("side".into()),
    };
    writer
        .execute_batch("BEGIN IMMEDIATE; DELETE FROM chats")
        .unwrap();
    let Snapshot::Chat { chat, path } = reader.snapshot(query()).unwrap() else {
        panic!("expected a conversation");
    };
    assert_eq!(path.unwrap(), vec![0, 2]);
    assert_eq!(chat["turns"][2]["id"], "last");
    assert_eq!(chat["extra"], 42);
    assert_eq!(chat["topics"], serde_json::json!([]));
    writer.execute_batch("COMMIT").unwrap();
    assert_eq!(reader.snapshot(query()).unwrap_err(), Error::Missing);
    drop(writer);
    fs::remove_file(file).unwrap();
    fs::remove_dir(dir).unwrap();
}
