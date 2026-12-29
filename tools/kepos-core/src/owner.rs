//! Same-user local client for the running Kepos owner on macOS and Linux.
//!
//! The client has no database handle, provider, file tools or HTTP session.
//! Discover once per explicit refresh. Each call opens a separate connection
//! to that exact socket and never retries a submission on another owner.
//! A failed read after sending a mutation leaves its outcome unknown.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs;
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

const INPUT: usize = 64 * 1024;
const REPLY: u64 = 24 * 1024 * 1024 - 256;
const LINE: u64 = 512 * 1024;

/// Exclusive scheduler lease. Separate from the short model-slot lock on the
/// conversations directory. The kernel drops it on close, including crashes.
/// The compatibility host passes its open descriptor on stdin and keeps the
/// same open file description alive after the helper exits.
pub fn lock_profile(fd: impl std::os::fd::AsFd) -> io::Result<()> {
    use rustix::fs::{FileType, FlockOperation, flock, fstat};
    let st = fstat(&fd)?;
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile
        || st.st_nlink != 1
        || st.st_uid != rustix::process::getuid().as_raw()
        || st.st_mode & 0o077 != 0
        || st.st_size != 0
    {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok(flock(fd, FlockOperation::NonBlockingLockExclusive)?)
}

/// Keep existing histories in place on Linux installations predating XDG.
/// All local clients resolve the same profile before processing any input.
pub fn local_profile() -> io::Result<PathBuf> {
    let home = std::env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or(ErrorKind::NotFound)?;
    let legacy = home.join("Library/Application Support/QwenRunner");
    if cfg!(target_os = "linux") && !legacy.join("conversations").try_exists()? {
        return Ok(home.join(".local/share/kepos"));
    }
    Ok(legacy)
}

/// Deliberately excludes execution, deletion, unloading, account and lifecycle commands.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Route {
    #[serde(rename = "/sessions")]
    Sessions,
    #[serde(rename = "/catalog")]
    Catalog,
    #[serde(rename = "/read")]
    Read,
    #[serde(rename = "/graph")]
    Graph,
    #[serde(rename = "/search")]
    Search,
    #[serde(rename = "/projects")]
    Projects,
    #[serde(rename = "/rename")]
    Rename,
    #[serde(rename = "/directions")]
    Directions,
    #[serde(rename = "/note")]
    Note,
    #[serde(rename = "/branch")]
    Branch,
    #[serde(rename = "/jobs")]
    Jobs,
    #[serde(rename = "/queue-chat")]
    Queue,
    #[serde(rename = "/live-chat")]
    Live,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub route: Route,
    pub data: Value,
}

#[derive(Debug)]
pub struct Client {
    profile: PathBuf,
    stamp: (u64, u64),
}

fn invalid() -> io::Error {
    ErrorKind::InvalidData.into()
}

fn socket_stamp(profile: &Path) -> io::Result<(u64, u64)> {
    socket_stamp_at(profile, "owner.sock")
}

pub(crate) fn socket_stamp_at(profile: &Path, name: &str) -> io::Result<(u64, u64)> {
    let uid = rustix::process::getuid().as_raw();
    let folder = profile.join("launcher");
    for (path, mask) in [
        (profile.to_owned(), 0o022),
        (profile.join("conversations"), 0o022),
        (folder.clone(), 0o077),
    ] {
        let info = fs::symlink_metadata(path)?;
        if !info.is_dir() || info.uid() != uid || info.mode() & mask != 0 {
            return Err(ErrorKind::PermissionDenied.into());
        }
    }
    let socket = fs::symlink_metadata(folder.join(name))?;
    if !socket.file_type().is_socket() || socket.uid() != uid {
        return Err(ErrorKind::PermissionDenied.into());
    }
    Ok((socket.dev(), socket.ino()))
}

fn response(stream: &mut UnixStream, limit: u64) -> io::Result<Value> {
    stream.shutdown(Shutdown::Write)?;
    let mut body = Vec::new();
    stream.take(limit + 1).read_to_end(&mut body)?;
    if body.is_empty() {
        return Err(ErrorKind::UnexpectedEof.into());
    }
    if body.len() as u64 > limit || body.first() != Some(&b'{') {
        return Err(invalid());
    }
    serde_json::from_slice(&body).map_err(|_| invalid())
}

impl Client {
    /// The profile contains both conversations/ and launcher/. None means
    /// absent or older owner. No profile files or folders are created.
    pub fn discover(profile: &Path) -> io::Result<Option<Self>> {
        let path = profile.join("launcher/owner.sock");
        if !profile.is_absolute() {
            return Err(ErrorKind::InvalidInput.into());
        }
        if !path.try_exists()? {
            return Ok(None);
        }
        let client = Self {
            profile: profile.to_owned(),
            stamp: socket_stamp(profile)?,
        };
        let mut stream = match client.connect(2) {
            Ok(stream) => stream,
            Err(e) if matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::NotFound) => {
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        stream.write_all(b"chat ?")?;
        // A pre-library launcher closes unknown verbs without sending a
        // greeting. No user request has been submitted at this point.
        let menu = match response(&mut stream, 512) {
            Err(error) if error.kind() == ErrorKind::UnexpectedEof => return Ok(None),
            result => result?,
        };
        if menu["version"] != 1 {
            return Err(invalid());
        }
        match (menu.get("live"), menu.get("library")) {
            (None, None) => Ok(None),
            (Some(live), None) if live == 1 => Ok(None),
            (Some(live), Some(library)) if live == 1 && library == 1 => Ok(Some(client)),
            _ => Err(invalid()),
        }
    }

    fn connect(&self, seconds: u64) -> io::Result<UnixStream> {
        let check = || {
            if socket_stamp(&self.profile)? != self.stamp {
                return Err(io::Error::from(ErrorKind::NotConnected));
            }
            Ok(())
        };
        check()?;
        let stream = UnixStream::connect(self.profile.join("launcher/owner.sock"))?;
        check()?;
        stream.set_read_timeout(Some(Duration::from_secs(seconds)))?;
        stream.set_write_timeout(Some(Duration::from_secs(5)))?;
        Ok(stream)
    }

    /// Only Live invokes on_text. Dropping the connection cancels unfinished
    /// live work. A successful response for Live contains a persisted turn.
    pub fn call(
        &self,
        request: &Request,
        mut on_text: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<Value> {
        let data = &request.data;
        if !data.is_object() {
            return Err(ErrorKind::InvalidInput.into());
        }
        let mut payload = match request.route {
            Route::Live => b"live ".to_vec(),
            Route::Queue => b"chat ".to_vec(),
            _ => b"book ".to_vec(),
        };
        if matches!(request.route, Route::Live | Route::Queue) {
            if !uuid(&data["requestId"]) {
                return Ok(json!({"status":403}));
            }
            serde_json::to_writer(&mut payload, data)?;
        } else {
            serde_json::to_writer(&mut payload, request)?;
        }
        let live = request.route == Route::Live;
        if live {
            payload.push(b'\n')
        }
        if payload.len() > INPUT {
            return Ok(json!({"status":413}));
        }
        let mut stream = self.connect(if live { 310 } else { 25 })?;
        stream.write_all(&payload)?;
        match request.route {
            Route::Live => receive(BufReader::new(stream), data, &mut on_text),
            Route::Queue => {
                let reply = response(&mut stream, 512)?;
                if reply["status"].is_u64() {
                    return Ok(json!({"status":reply["status"]}));
                }
                if reply["version"] != 1
                    || reply["requestId"] != data["requestId"]
                    || !reply["state"].is_string()
                {
                    return Err(invalid());
                }
                Ok(json!({"requestId":reply["requestId"],"state":reply["state"]}))
            }
            _ => response(&mut stream, REPLY),
        }
    }
}

fn uuid(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 36
            && s.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
                }
            })
    })
}

fn receive(
    mut input: impl BufRead,
    data: &Value,
    emit: &mut impl FnMut(&str) -> io::Result<()>,
) -> io::Result<Value> {
    let mut line = Vec::new();
    let mut units = 0;
    for seq in 1..=64001 {
        line.clear();
        input.by_ref().take(LINE + 1).read_until(b'\n', &mut line)?;
        if line.pop() != Some(b'\n') {
            return Err(invalid());
        }
        let frame: Value = serde_json::from_slice(&line).map_err(|_| invalid())?;
        if frame.as_object().map(|o| o.len()) != Some(3)
            || frame["requestId"] != data["requestId"]
            || frame["seq"] != seq
        {
            return Err(invalid());
        }
        if let Some(text) = frame["text"].as_str() {
            units += text.encode_utf16().count();
            if text.is_empty() || units > 64000 {
                return Err(invalid());
            }
            emit(text)?;
            continue;
        }
        if !input.fill_buf()?.is_empty() {
            return Err(invalid());
        }
        if let Some(status @ (400 | 403 | 409 | 412 | 413 | 422 | 503 | 504)) =
            frame["status"].as_u64()
        {
            return Ok(json!({"status":status}));
        }
        let saved = &frame["receipt"];
        if units == 0
            || !uuid(&saved["turn"])
            || !uuid(&saved["id"])
            || (data["id"] != "" && data["id"] != saved["id"])
        {
            return Err(invalid());
        }
        let mut receipt = json!({"id":saved["id"],"turn":saved["turn"]});
        if let Some(meter) = saved.get("energy") {
            receipt["energy"] = meter.clone();
        }
        return Ok(receipt);
    }
    Err(invalid())
}
