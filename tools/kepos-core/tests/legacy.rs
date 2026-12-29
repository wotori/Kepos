//! Native startup uses only an authorized temporary profile, with no JS runtime.
#![cfg(all(feature = "sqlite", any(target_os = "linux", target_os = "macos")))]

use kepos_core::store::{Error, Identity, Query, Reader, Snapshot, bootstrap::Bootstrap};
use rusqlite::Connection;
use serde_json::json;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, symlink};
use std::path::PathBuf;
use std::time::{Duration, UNIX_EPOCH};

struct Profile(PathBuf);

impl Profile {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("kepos-native-{name}-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        fs::File::create_new(dir.join("kepos.sqlite")).unwrap();
        Self(dir)
    }

    fn identity(&self) -> Identity {
        let meta = fs::symlink_metadata(self.0.join("kepos.sqlite")).unwrap();
        Identity {
            dev: meta.dev().to_string(),
            ino: meta.ino().to_string(),
        }
    }

    fn db(&self) -> Connection {
        Connection::open(self.0.join("kepos.sqlite")).unwrap()
    }
}

impl Drop for Profile {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn native_startup_normalizes_old_chats_and_backfills_from_sqlite_only() {
    let dir = Profile::new("decode");
    let id = "a".repeat(36);
    let path = dir.0.join(format!("{id}.json"));
    let data = json!({
        "id":id, "createdAt":"unknown", "branches":null, "project":"p",
        "turns":[{"question":"Привет", "answer":"你好", "id":null},
                 {"question":"分支","answer":"Ветка", "branch":null, "extra":[4,2]}],
        "custom":{"nested":"树"}, "topics":[]
    })
    .to_string();
    fs::write(&path, &data).unwrap();
    fs::File::open(&path)
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_micros(1_600_000_000_123_456))
        .unwrap();
    let projects = dir.0.join("projects");
    fs::write(&projects, r#"[{"name":"教育","id":"p"}]"#).unwrap();
    let bootstrap = Bootstrap::open(&dir.0, dir.identity()).unwrap();
    bootstrap.initialize().unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), data);
    let db = dir.db();
    let name: String = db
        .query_row("SELECT name FROM projects", [], |row| row.get(0))
        .unwrap();
    assert_eq!(name, "教育");
    let summary = || {
        db.query_row("SELECT summary FROM chats", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap()
    };
    let expected = summary();
    db.execute(
        "UPDATE chats SET summary=json_remove(summary,'$.directions')",
        [],
    )
    .unwrap();
    fs::write(&path, "{").unwrap();
    fs::write(&projects, "invalid").unwrap();
    bootstrap.initialize().unwrap();
    assert_eq!(summary(), expected);
    let reader = Reader::open(&dir.0, dir.identity()).unwrap();
    let Snapshot::Chat { chat, .. } = reader.snapshot(Query::Load { id, branch: None }).unwrap()
    else {
        panic!()
    };
    assert_eq!(chat["createdAt"], 1_600_000_000_123_i64);
    assert_eq!(chat["estimatedDate"], true);
    for key in ["notes", "branches", "topics"] {
        assert_eq!(chat[key], json!([]));
    }
    assert_eq!(chat["custom"]["nested"], "树");
    assert_eq!(chat["turns"][0]["id"], "t0");
    assert_eq!(chat["turns"][0]["answer"], "你好");
    assert_eq!(chat["turns"][1]["id"], "t1");
    assert_eq!(chat["turns"][1]["branch"], "root");
    assert_eq!(chat["turns"][1]["extra"], json!([4, 2]));
}

#[test]
fn native_startup_refuses_unlisted_changed_oversize_or_incompatible_sources() {
    let dir = Profile::new("reject");
    let id = "b".repeat(36);
    let path = dir.0.join(format!("{id}.json"));
    let marker = dir.0.join("kepos.sqlite.migrated");
    let startup = Bootstrap::open(&dir.0, dir.identity()).unwrap();
    let chat = json!({"id":id,"turns":[{"question":"q","answer":"a"}]}).to_string();
    fs::write(&path, &chat).unwrap();
    let tx = startup.begin().unwrap();
    let catalog = tx.decode(None).unwrap();
    let tx = tx.apply(catalog).unwrap();
    for invalid in ["../other", "projects", "unknown"] {
        assert!(matches!(tx.decode(Some(invalid)), Err(Error::Invalid)));
    }
    let backup = dir.0.join("backup");
    fs::rename(&path, &backup).unwrap();
    fs::write(&path, &chat).unwrap();
    assert!(matches!(tx.decode(Some(&id)), Err(Error::Unavailable)));
    drop(tx);
    fs::remove_file(&path).unwrap();
    symlink(&backup, &path).unwrap();
    assert_eq!(startup.initialize(), Err(Error::Unavailable));
    fs::remove_file(&path).unwrap();
    fs::File::create_new(&path)
        .unwrap()
        .set_len(4 * 1024 * 1024 + 1)
        .unwrap();
    assert_eq!(startup.initialize(), Err(Error::Limit));
    fs::write(&path, chat.replace("\"a\"", r#""\ud800""#)).unwrap();
    assert_eq!(startup.initialize(), Err(Error::Incompatible));
    fs::write(&path, chat.replace("\"a\"", "null")).unwrap();
    assert_eq!(startup.initialize(), Err(Error::Invalid));
    assert!(!marker.exists());
    assert_eq!(
        dir.db()
            .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        0
    );
    fs::write(&path, chat).unwrap();
    startup.initialize().unwrap();
    assert!(marker.exists());
}
