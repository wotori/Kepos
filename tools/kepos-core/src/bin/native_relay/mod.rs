//! Private duplex channel to an embedding launcher. The first frame fixes
//! the profile and device for this process. Request IDs are transport-local;
//! the client never supplies one. A slow GPU must not stall library reads.
use kepos_core::{
    local_http,
    store::native::{
        Failure,
        relay::{Adapter, Device, Service},
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::Instant,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    dir: PathBuf,
    device: Device,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Frame {
    Request { id: u64, route: String, raw: String },
    Cancel { id: u64 },
    Delta { id: u64, seq: u64, text: String },
    Reply { id: u64, seq: u64, value: Value },
    Failed { id: u64, seq: u64 },
}
enum Reply {
    Delta(String),
    End(Value),
    Failed,
}
type Pending = Arc<Mutex<HashMap<u64, Arc<Link>>>>;
struct Link {
    id: u64,
    seq: AtomicU64,
    cancelled: AtomicBool,
    sender: Mutex<Option<mpsc::SyncSender<Reply>>>,
}

fn write(value: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &value)?;
    writeln!(out)?;
    out.flush()
}
impl Link {
    fn connected(&self) -> bool {
        !self.cancelled.load(Ordering::Acquire)
    }
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.sender.lock().unwrap().take();
    }
    fn receive(&self, seq: u64, message: Reply) {
        let Some(sender) = self.sender.lock().unwrap().clone() else {
            return;
        };
        if self.seq.load(Ordering::Acquire) == seq {
            let _ = sender.send(message);
        }
    }
}

impl Adapter for Link {
    fn call(
        &self,
        query: Value,
        deadline: Instant,
        delta: &mut dyn FnMut(String) -> bool,
    ) -> Result<Value, Failure> {
        let (tx, rx) = mpsc::sync_channel(16);
        let seq = self.seq.fetch_add(1, Ordering::AcqRel) + 1;
        {
            let mut active = self.sender.lock().unwrap();
            if !self.connected() || active.is_some() {
                return Err(Failure::Disconnected);
            }
            *active = Some(tx);
        }
        let result = (|| {
            write(json!({"kind":"ask","id":self.id,"seq":seq,"query":query}))
                .map_err(|_| Failure::Disconnected)?;
            while self.connected() {
                let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                match rx.recv_timeout(left) {
                    Ok(Reply::Delta(text)) => {
                        if !delta(text) {
                            return Err(Failure::Disconnected);
                        }
                    }
                    Ok(Reply::End(value)) => return Ok(value),
                    Ok(Reply::Failed) | Err(_) => break,
                }
            }
            Err(if self.connected() {
                Failure::Model(local_http::Error::Interrupted)
            } else {
                Failure::Disconnected
            })
        })();
        self.sender.lock().unwrap().take();
        if result.is_err() {
            let _ = write(json!({"kind":"abort","id":self.id,"seq":seq}));
        }
        result
    }
}

fn line(reader: &mut impl BufRead, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let mut buffer = Vec::new();
    if reader.take(limit).read_until(b'\n', &mut buffer)? == 0 {
        return Ok(None);
    }
    if buffer.pop() != Some(b'\n') {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(buffer))
}

pub(super) fn run() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let Start { dir, device } =
        serde_json::from_slice(&line(&mut input, 16384)?.ok_or(io::ErrorKind::UnexpectedEof)?)?;
    let service =
        Arc::new(Service::open(&dir, device).map_err(|_| io::ErrorKind::PermissionDenied)?);
    let pending = Pending::default();
    write(json!({"kind":"ready","version":1}))?;
    while let Some(bytes) = line(&mut input, 16 * 1024 * 1024)? {
        let frame: Frame = serde_json::from_slice(&bytes)?;
        let mut jobs = pending.lock().unwrap();
        let reply = match frame {
            Frame::Request { id, route, raw } => {
                if jobs.contains_key(&id) {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                if jobs.len() >= 12 {
                    drop(jobs);
                    write(json!({"kind":"done","id":id,"status":429,"body":{}}))?;
                    continue;
                }
                let link = Arc::new(Link {
                    id,
                    seq: AtomicU64::default(),
                    cancelled: AtomicBool::default(),
                    sender: Mutex::default(),
                });
                jobs.insert(id, link.clone());
                drop(jobs);
                let service = service.clone();
                let pending = pending.clone();
                std::thread::Builder::new().spawn(move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        service.request(
                            &route,
                            &raw,
                            link.clone(),
                            |event| {
                                link.connected()
                                    && write(json!({"kind":"event","id":id,"event":event})).is_ok()
                            },
                            || link.connected(),
                        )
                    }));
                    let (status, body) = match result {
                        Ok(Ok(value)) => (200, value),
                        Ok(Err(failure)) => (failure.status(), json!({})),
                        Err(_) => (503, json!({})),
                    };
                    pending.lock().unwrap().remove(&id);
                    if link.connected() {
                        let _ = write(json!({"kind":"done","id":id,"status":status,"body":body}));
                    }
                })?;
                continue;
            }
            Frame::Cancel { id } => {
                if let Some(job) = jobs.get(&id) {
                    job.cancel()
                }
                continue;
            }
            Frame::Delta { id, seq, text } => (id, seq, Reply::Delta(text)),
            Frame::Reply { id, seq, value } => (id, seq, Reply::End(value)),
            Frame::Failed { id, seq } => (id, seq, Reply::Failed),
        };
        let job = jobs.get(&reply.0).cloned();
        drop(jobs);
        if let Some(job) = job {
            job.receive(reply.1, reply.2)
        }
    }
    for job in pending.lock().unwrap().values() {
        job.cancel()
    }
    Ok(())
}
