//! Public socket client without an HTTP server, SQLite or Node.
#![cfg(any(target_os = "linux", target_os = "macos"))]
use kepos_core::owner::{Client, Request, Route};
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::PathBuf;
use std::thread;

const KEY: &str = "abcdef00-1111-2222-3333-444444444444";
struct Profile(PathBuf);
impl Profile {
    fn new(name: &str) -> Self {
        let base = PathBuf::from(format!("/tmp/kepos-native-{}-{name}", std::process::id()));
        for path in [&base, &base.join("conversations"), &base.join("launcher")] {
            fs::DirBuilder::new().mode(0o700).create(path).unwrap();
        }
        Self(base)
    }
    fn socket(&self) -> PathBuf {
        self.0.join("launcher/owner.sock")
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn receive(listener: &UnixListener, expected: &str, reply: &str) {
    let (mut stream, _) = listener.accept().unwrap();
    let mut text = String::new();
    stream.read_to_string(&mut text).unwrap();
    assert_eq!(text, expected);
    stream.write_all(reply.as_bytes()).unwrap();
}
fn probe(listener: &UnixListener) {
    receive(listener, "chat ?", r#"{"version":1,"live":1,"library":1}"#);
}
#[test]
fn rejects_broad_permissions_and_a_replaced_socket_before_sending() {
    let home = Profile::new("stamp");
    assert!(Client::discover(&home.0).unwrap().is_none());
    let listener = UnixListener::bind(home.socket()).unwrap();
    let dir = home.0.join("launcher");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        Client::discover(&home.0).unwrap_err().kind(),
        ErrorKind::PermissionDenied
    );
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let task = thread::spawn(move || probe(&listener));
    let client = Client::discover(&home.0).unwrap().unwrap();
    task.join().unwrap();
    fs::rename(home.socket(), home.0.join("old.sock")).unwrap();
    let replacement = UnixListener::bind(home.socket()).unwrap();
    replacement.set_nonblocking(true).unwrap();
    let q = Request {
        route: Route::Sessions,
        data: json!({}),
    };
    assert_eq!(
        client.call(&q, |_| Ok(())).unwrap_err().kind(),
        ErrorKind::NotConnected
    );
    assert_eq!(
        replacement.accept().unwrap_err().kind(),
        ErrorKind::WouldBlock
    );
}

#[test]
fn older_launcher_receives_only_discovery() {
    let home = Profile::new("old");
    let listener = UnixListener::bind(home.socket()).unwrap();
    let task = thread::spawn(move || {
        for reply in [
            "",
            r#"{"version":1}"#,
            r#"{"version":1,"live":1}"#,
            r#"{"version":1,"live":true,"library":1}"#,
            r#"{"version":2,"live":1,"library":1}"#,
            r#"{"status":503}"#,
        ] {
            receive(&listener, "chat ?", reply);
        }
    });
    for _ in 0..3 {
        assert!(Client::discover(&home.0).unwrap().is_none());
    }
    for _ in 0..3 {
        assert_eq!(
            Client::discover(&home.0).unwrap_err().kind(),
            ErrorKind::InvalidData
        );
    }
    task.join().unwrap();
}

#[test]
fn embeds_history_and_streams_only_complete_receipts() {
    let home = Profile::new("stream");
    let listener = UnixListener::bind(home.socket()).unwrap();
    let task = thread::spawn(move || {
        probe(&listener);
        let (mut book, _) = listener.accept().unwrap();
        let mut req = String::new();
        book.read_to_string(&mut req).unwrap();
        let query: Value = serde_json::from_str(req.strip_prefix("book ").unwrap()).unwrap();
        assert_eq!(query, json!({"route":"/sessions","data":{}}));
        book.write_all(br#"{"chats":[]}"#).unwrap();
        drop(book);
        let delta = json!({"seq":1,"requestId":KEY,"text":"中文 🌱"}).to_string() + "\n";
        let end =
            json!({"seq":2,"requestId":KEY,"receipt":{"id":KEY,"turn":KEY}}).to_string() + "\n";
        for reply in [
            delta.clone() + &end,
            delta.clone(),
            delta.clone() + &end + &end,
            delta.clone() + &delta,
            delta + &end.replace(KEY, "invalid"),
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            assert!(line.starts_with("live "));
            for part in reply.as_bytes().chunks(3) {
                if stream.write_all(part).is_err() {
                    break;
                }
            }
        }
    });
    let owner = Client::discover(&home.0).unwrap().unwrap();
    let rows = owner
        .call(
            &Request {
                route: Route::Sessions,
                data: json!({}),
            },
            |_| panic!(),
        )
        .unwrap();
    assert_eq!(rows, json!({"chats":[]}));
    let msg = Request {
        route: Route::Live,
        data: json!({"id":"","requestId":KEY}),
    };
    let mut answer = String::new();
    let saved = owner
        .call(&msg, |text| {
            answer.push_str(text);
            Ok(())
        })
        .unwrap();
    assert_eq!(answer, "中文 🌱");
    assert_eq!(saved, json!({"id":KEY,"turn":KEY}));
    for _ in 0..4 {
        assert!(owner.call(&msg, |_| Ok(())).is_err());
    }
    task.join().unwrap();
}

#[test]
fn closed_routes_and_request_budget_apply_before_submission() {
    for route in ["/turn", "/files", "/delete", "/send", "/load", "/memory"] {
        assert!(serde_json::from_value::<Request>(json!({"route":route,"data":{}})).is_err());
    }
    let home = Profile::new("size");
    let listener = UnixListener::bind(home.socket()).unwrap();
    let task = thread::spawn(move || probe(&listener));
    let client = Client::discover(&home.0).unwrap().unwrap();
    task.join().unwrap();
    let oversized = Request {
        route: Route::Note,
        data: json!({"text":"大".repeat(22000)}),
    };
    assert_eq!(
        client.call(&oversized, |_| panic!()).unwrap()["status"],
        413
    );
}
