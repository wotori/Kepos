//! Same framed private protocol for a standalone terminal and the native
//! web host's local terminal clients. No session key crosses this socket.
pub mod admin;
use super::{Error, Failure, Host, Reader, background::Queue, generation};
use crate::owner::{local_profile, socket_stamp_at};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt},
        net::{UnixListener, UnixStream},
    },
    path::Path,
    sync::Arc,
    thread,
    time::Duration,
};

pub(super) const SOCKET: &str = "native.sock";
const HELLO: &[u8] = b"kepos-native 1\n";

pub fn serve(host: Result<Host, Error>, input: impl BufRead, output: impl Write) -> io::Result<()> {
    process(Some(host), input, output, None)
}

pub type Opener = Arc<dyn Fn(&str) -> bool + Send + Sync>;

fn process(
    owner: Option<Result<Host, Error>>,
    mut input: impl BufRead,
    mut output: impl Write,
    opener: Option<&Opener>,
) -> io::Result<()> {
    fn send(output: &mut impl Write, body: Value) -> io::Result<()> {
        let bytes = serde_json::to_vec(&body)?;
        if bytes.len() >= 24 * 1024 * 1024 {
            output.write_all(br#"{"body":{"status":413}}"#)?
        } else {
            output.write_all(&bytes)?
        }
        output.write_all(b"\n")?;
        output.flush()
    }

    let mut local = None;
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if input
            .by_ref()
            .take(256 * 1024 + 1)
            .read_until(b'\n', &mut bytes)?
            == 0
        {
            return Ok(());
        }
        if bytes.pop() != Some(b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if let Some(line) = bytes.strip_prefix(b"open ") {
            let ok = opener.is_some_and(|open| {
                line.len() <= 4096 && std::str::from_utf8(line).is_ok_and(|s| open(s))
            });
            return output.write_all(if ok { b"1" } else { b"0" });
        }
        // A terminal opened first must not prevent a later web launch while
        // idle. Recheck ownership before every standalone command and keep
        // the pinned reader. Never transfer an in-flight command.
        let _lease;
        let host = if let Some(host) = &owner {
            host
        } else {
            match Host::acquire() {
                Ok(file) => _lease = file,
                Err(error) => {
                    let code = if error == Failure::Busy {
                        423
                    } else {
                        error.status()
                    };
                    send(&mut output, json!({"body":{"status":code}}))?;
                    continue;
                }
            }
            local.get_or_insert_with(Host::local)
        };
        let result = match host {
            Ok(host) if bytes.starts_with(b"models ") && owner.is_some() => {
                admin::handle(host, &bytes[b"models ".len()..])
            }
            Ok(host) => host.request(&bytes, |event| {
                send(&mut output, json!({"event":event})).is_ok()
            }),
            Err(e) => Err(Failure::Store(*e)),
        };
        let body = result.unwrap_or_else(|e| json!({"status":e.status()}));
        send(&mut output, json!({"body":body}))?;
    }
}

/// A rejected or ambiguous connection never triggers an independent writer.
fn discover(profile: &Path) -> io::Result<Option<UnixStream>> {
    let path = profile.join("launcher").join(SOCKET);
    if !path.try_exists()? {
        return Ok(None);
    }
    let stamp = socket_stamp_at(profile, SOCKET)?;
    let mut peer = match UnixStream::connect(&path) {
        Ok(peer) => peer,
        Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => return Ok(None),
        Err(e) => return Err(e),
    };
    peer.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut hello = [0; HELLO.len()];
    peer.read_exact(&mut hello)?;
    if hello != HELLO || socket_stamp_at(profile, SOCKET)? != stamp {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    peer.set_read_timeout(None)?;
    Ok(Some(peer))
}

// A persistent Python client waits for the response before writing more.
// Avoid kernel bulk-copy paths that can wait for more pipe input on Linux.
fn relay(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut buffer = [0; 8192];
    loop {
        match input.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(n) => {
                output.write_all(&buffer[..n])?;
                output.flush()?;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

pub fn terminal() -> io::Result<()> {
    connect(discover(&local_profile()?)?)
}

/// Only the owner opens the browser. The launcher receives one status byte.
pub fn reopen(link: &str) -> io::Result<bool> {
    if link.len() > 4096 || link.chars().any(char::is_control) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let Some(mut peer) = discover(&local_profile()?)? else {
        return Ok(false);
    };
    peer.set_read_timeout(Some(Duration::from_secs(8)))?;
    peer.set_write_timeout(Some(Duration::from_secs(2)))?;
    writeln!(peer, "open {link}")?;
    peer.shutdown(Shutdown::Write)?;
    let mut status = [0];
    peer.read_exact(&mut status)?;
    if status == *b"1" {
        Ok(true)
    } else {
        Err(io::ErrorKind::PermissionDenied.into())
    }
}

/// Negotiate before the first command. A missing owner permits an isolated
/// terminal only if the caller was not already bound to a shared session.
pub fn bridge() -> io::Result<()> {
    let peer = discover(&local_profile()?)?;
    let greeting = json!({"owner":u8::from(peer.is_some()),"transport":"native"});
    writeln!(io::stdout(), "{greeting}")?;
    io::stdout().flush()?;
    connect(peer)
}

fn connect(peer: Option<UnixStream>) -> io::Result<()> {
    let Some(mut peer) = peer else {
        return process(None, io::stdin().lock(), io::stdout().lock(), None);
    };
    let mut outgoing = peer.try_clone()?;
    thread::spawn(move || {
        let _ = relay(io::stdin().lock(), &mut outgoing);
        let _ = outgoing.shutdown(Shutdown::Write);
    });
    relay(&mut peer, io::stdout().lock())
}

#[derive(Clone)]
pub struct Service {
    _lease: Arc<fs::File>,
    profile: Reader,
    queue: Option<Queue>,
    projects: generation::Projects,
    analysis: generation::Analysis,
    models: super::models::Models,
    files: super::workspace::Files,
    sets: generation::Sets,
    editor: generation::EditorConfig,
}

impl Service {
    pub fn guest(&self, model: String) -> Result<super::GuestModel, Failure> {
        super::GuestModel::bind(&self.terminal()?, model)
    }

    /// The supervisor closes its private pipe before exiting. Shut down only
    /// the provider we spawned. Never signal other desktop applications.
    pub fn stop_models(&self) {
        #[cfg(feature = "web-host")]
        if let Ok(mut worker) = self.profile.life_worker.lock() {
            worker.take();
        }
        self.models.stop()
    }

    pub fn web(&self) -> Result<Host, Error> {
        let mut host = self.terminal()?;
        host.terminal = false;
        host.projects = Some(self.projects.clone());
        host.editor = self.editor.clone();
        Ok(host)
    }

    pub fn personal(&self) -> Result<Host, Error> {
        let mut host = Host::attach(self.profile.clone())?;
        host.terminal = false;
        host.analysis = self.analysis.clone();
        host.models = self.models.clone();
        Ok(host)
    }

    fn terminal(&self) -> Result<Host, Error> {
        let mut host = Host::attach(self.profile.clone())?;
        host.queue = self.queue.clone();
        host.analysis = self.analysis.clone();
        host.models = self.models.clone();
        host.files = self.files.clone();
        host.sets = self.sets.clone();
        Ok(host)
    }
}

/// Call once after acquiring the fixed HTTP port. The owner directory is
/// private and shared with the older launcher, which uses a separate socket.
pub fn listen() -> io::Result<Service> {
    listen_with(None)
}

pub fn listen_with(opener: Option<Opener>) -> io::Result<Service> {
    let editor = generation::EditorConfig::local()?;
    let lease = Host::acquire().map_err(|err| {
        if err == Failure::Busy {
            io::ErrorKind::AddrInUse
        } else {
            io::ErrorKind::PermissionDenied
        }
    })?;
    let reader = Host::local()
        .map_err(|_| io::ErrorKind::InvalidData)?
        .profile();
    let profile = reader
        .directory
        .parent()
        .ok_or(io::ErrorKind::InvalidInput)?;
    let folder = profile.join("launcher");
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(&folder)?;
    let st = fs::symlink_metadata(&folder)?;
    if !st.is_dir() || st.uid() != rustix::process::getuid().as_raw() || st.mode() & 0o077 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let path = folder.join(SOCKET);
    if path.try_exists()? {
        socket_stamp_at(profile, SOCKET)?;
        match UnixStream::connect(&path) {
            Err(e) if e.kind() == io::ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
            Err(e) => return Err(e),
            Ok(_) => return Err(io::ErrorKind::AddrInUse.into()),
        }
    }
    let listener = UnixListener::bind(path)?;
    socket_stamp_at(profile, SOCKET)?;
    // A damaged or incompatible job journal must not hide valid conversations.
    let projects = generation::Projects::default();
    let files = super::workspace::Files::default();
    let queue = Queue::start(
        reader.clone(),
        projects.clone(),
        files.clone(),
        editor.clone(),
        generation::infer,
    )
    .ok();
    if queue.is_none() {
        eprintln!("Фоновая очередь недоступна. Проверьте журнал заданий. Чат продолжает работать.");
    }
    let service = Service {
        _lease: Arc::new(lease),
        profile: reader,
        queue,
        projects,
        analysis: generation::Analysis::default(),
        models: super::models::Models::default(),
        files,
        sets: generation::Sets::default(),
        editor,
    };
    let clients = service.clone();
    thread::Builder::new()
        .name("kepos-local".into())
        .spawn(move || {
            let source = Arc::new(clients);
            for connection in listener.incoming() {
                let Ok(mut peer) = connection else {
                    thread::sleep(Duration::from_millis(100));
                    continue;
                };
                if Arc::strong_count(&source) > 8 {
                    continue;
                }
                let source = source.clone();
                let opener = opener.clone();
                let _ = thread::Builder::new().spawn(move || -> io::Result<()> {
                    peer.set_write_timeout(Some(Duration::from_secs(15)))?;
                    let host = source.terminal().map_err(|_| io::ErrorKind::NotConnected)?;
                    peer.write_all(HELLO)?;
                    process(
                        Some(Ok(host)),
                        io::BufReader::new(peer.try_clone()?),
                        peer,
                        opener.as_ref(),
                    )
                });
            }
        })?;
    Ok(service)
}
