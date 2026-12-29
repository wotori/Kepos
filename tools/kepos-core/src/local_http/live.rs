//! An inference may stop producing bytes for minutes. Poll the owner's
//! liveness while waiting for both headers and chunks. Drop the pending HTTP
//! operation before returning the model slot. No detached reader or retries.
use super::{Duration, Error, Instant, MAX_INPUT, Value};
use std::io::{self, Read};
use tokio::runtime::{Builder, Runtime};

pub(super) struct Body<'a> {
    response: reqwest::Response,
    buffer: io::Cursor<Vec<u8>>,
    runtime: Runtime,
    connected: &'a dyn Fn() -> bool,
}

fn wait<T>(
    runtime: &Runtime,
    connected: &dyn Fn() -> bool,
    operation: impl std::future::Future<Output = reqwest::Result<T>>,
) -> Result<T, Error> {
    if !connected() {
        return Err(Error::Interrupted);
    }
    runtime.block_on(async {
        tokio::pin!(operation);
        loop {
            tokio::select! {
                value = &mut operation => return value.map_err(|_| Error::Interrupted),
                _ = tokio::time::sleep(Duration::from_millis(50)) => {
                    if !connected() { return Err(Error::Interrupted); }
                }
            }
        }
    })
}

pub(super) fn post<'a>(
    url: String,
    body: Value,
    deadline: Option<Instant>,
    connected: &'a dyn Fn() -> bool,
) -> Result<Body<'a>, Error> {
    let bytes = serde_json::to_vec(&body).map_err(|_| Error::Invalid)?;
    if bytes.len() > MAX_INPUT {
        return Err(Error::Context);
    }
    let runtime = Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Error::Interrupted)?;
    let client = reqwest::Client::builder()
        .http1_only()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_millis(2500))
        .build()
        .map_err(|_| Error::Interrupted)?;
    let timeout = match deadline {
        Some(end) => end
            .checked_duration_since(Instant::now())
            .ok_or(Error::Interrupted)?,
        None => Duration::from_secs(300),
    };
    let request = client
        .post(url)
        .timeout(timeout)
        .header("Content-Type", "application/json")
        .body(bytes);
    let response = wait(&runtime, connected, async { request.send().await })?;
    let status = response.status();
    let stream = Body {
        response,
        buffer: io::Cursor::default(),
        runtime,
        connected,
    };
    if status.is_success() {
        return Ok(stream);
    }
    let status = status.as_u16();
    // Never retry generic API errors or classify by arbitrary prose.
    if deadline.is_some()
        && matches!(status, 400 | 422)
        && let Ok(body) = serde_json::from_reader::<_, Value>(stream.take(8192))
        && (body["error"]["type"] == "exceed_context_size_error"
            || body["error"]["code"] == "context_length_exceeded")
    {
        return Err(Error::Api(413));
    }
    Err(Error::Api(status))
}

impl Read for Body<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            let count = self.buffer.read(out)?;
            if count != 0 {
                return Ok(count);
            }
            let Some(chunk) = wait(&self.runtime, self.connected, self.response.chunk())
                .map_err(|_| io::ErrorKind::ConnectionAborted)?
            else {
                return Ok(0);
            };
            self.buffer = io::Cursor::new(chunk.to_vec());
        }
    }
}

#[test]
fn disconnect_interrupts_silent_provider_before_or_after_headers() {
    use std::{
        io::Write,
        net::TcpListener,
        sync::atomic::{AtomicBool, Ordering},
    };
    for headers in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/chat", listener.local_addr().unwrap());
        let alive = AtomicBool::new(true);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (mut peer, _) = listener.accept().unwrap();
                peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut bytes = [0; 512];
                assert!(peer.read(&mut bytes).unwrap() > 0);
                if headers {
                    peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n")
                        .unwrap();
                }
                std::thread::sleep(Duration::from_millis(80));
                alive.store(false, Ordering::Release);
                while let Ok(n) = peer.read(&mut bytes) {
                    if n == 0 {
                        return;
                    }
                }
            });
            let connected = || alive.load(Ordering::Acquire);
            let start = Instant::now();
            let request = post(url, Value::Null, None, &connected);
            match request {
                Ok(mut body) => assert!(body.read(&mut [0; 1]).is_err()),
                Err(e) => assert_eq!(e, Error::Interrupted),
            }
            assert!(!connected());
            assert!(start.elapsed() < Duration::from_secs(2));
        });
    }
}
