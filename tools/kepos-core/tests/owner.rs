//! Exercise the real terminal bridge in an isolated profile.
#![cfg(all(feature = "web-host", any(target_os = "linux", target_os = "macos")))]

use serde_json::{Value, json};
use std::{
    fs,
    io::{ErrorKind, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, PermissionsExt, symlink},
        net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

struct Profile {
    home: tempfile::TempDir,
    root: PathBuf,
}
impl Profile {
    fn new() -> Self {
        // Keep paths short enough for macOS Unix sockets.
        let home = tempfile::tempdir_in("/tmp").unwrap();
        let root = home.path().join("Library/Application Support/QwenRunner");
        for name in ["conversations", "launcher"] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(root.join(name))
                .unwrap();
        }
        Self { home, root }
    }
    fn socket(&self) -> PathBuf {
        self.root.join("launcher/native.sock")
    }

    fn bridge(&self) -> Child {
        let mut child = Command::new(env!("CARGO_BIN_EXE_kepos-native"))
            .arg("bridge")
            .env_clear()
            .env("HOME", self.home.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let _ = child
            .stdin
            .take()
            .unwrap()
            .write_all(b"{\"route\":\"/sessions\",\"data\":{}}\n");
        child
    }
    fn check_unopened(&self) {
        for entry in fs::read_dir(self.root.join("conversations")).unwrap() {
            assert_eq!(entry.unwrap().file_name(), ".owner.lock");
        }
    }
}

fn accept(listener: &UnixListener) -> UnixStream {
    listener.set_nonblocking(true).unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        match listener.accept() {
            Ok((peer, _)) => {
                peer.set_nonblocking(false).unwrap();
                return peer;
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(5))
            }
            Err(e) => panic!("missing connection: {e}"),
        }
    }
}
#[test]
fn unknown_greeting_or_replaced_socket_never_receives_a_request() {
    for replace in [false, true] {
        let profile = Profile::new();
        let listener = UnixListener::bind(profile.socket()).unwrap();
        let child = profile.bridge();
        let mut peer = accept(&listener);
        peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let _replacement = replace.then(|| {
            fs::rename(profile.socket(), profile.root.join("old.sock")).unwrap();
            UnixListener::bind(profile.socket()).unwrap()
        });
        peer.write_all(if replace {
            b"kepos-native 1\n"
        } else {
            b"kepos-native 0\n"
        })
        .unwrap();
        let mut data = Vec::new();
        peer.read_to_end(&mut data).unwrap();
        assert!(data.is_empty());
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success() && output.stdout.is_empty());
        profile.check_unopened();
    }
}

#[test]
fn rejects_broad_permissions_and_symlinks_before_connecting() {
    let profile = Profile::new();
    let dir = profile.root.join("launcher");
    let listener = UnixListener::bind(profile.socket()).unwrap();
    listener.set_nonblocking(true).unwrap();
    for link in [false, true] {
        if link {
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
            let moved = profile.root.join("renamed");
            fs::rename(&dir, &moved).unwrap();
            symlink(moved, &dir).unwrap();
        } else {
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let output = profile.bridge().wait_with_output().unwrap();
        assert!(!output.status.success() && output.stdout.is_empty());
        assert_eq!(listener.accept().unwrap_err().kind(), ErrorKind::WouldBlock);
        profile.check_unopened();
    }
}

#[test]
fn live_old_owner_blocks_a_second_writer_without_receiving_data() {
    let profile = Profile::new();
    let listener = UnixListener::bind(profile.root.join("launcher/owner.sock")).unwrap();
    let output = profile.bridge().wait_with_output().unwrap();
    assert!(output.status.success());
    let lines: Vec<Value> = serde_json::Deserializer::from_slice(&output.stdout)
        .into_iter()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(
        lines,
        [
            json!({"owner":0,"transport":"native"}),
            json!({"body":{"status":423}})
        ]
    );
    assert_eq!(accept(&listener).read(&mut [0]).unwrap(), 0);
    profile.check_unopened();
}
