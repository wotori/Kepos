//! HTTP is a transport for the same fixed-profile host as the local terminal.
//! No upstream address, general SQL, agent or file capabilities on this port.
mod assets;
mod response;

use assets::Assets;
use http_body_util::{BodyExt, Limited};
use hyper::{
    Method, Request,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use kepos_core::store::native::{Failure, transport};
use response::{Body, Reply, answer, problem};
use serde_json::{Value, json};
use std::{
    convert::Infallible,
    fs::File,
    io::{self, BufRead, Read, Write},
    net::TcpListener,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Semaphore, time::timeout};

const LIMIT: usize = 256 * 1024;
const PORT: u16 = 8788;
struct Server {
    service: transport::Service,
    assets: Assets,
    authority: String,
    origin: String,
    session: String,
}

fn session() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn open(url: &str) {
    let opener = if cfg!(target_os = "macos") {
        "/usr/bin/open"
    } else {
        "/usr/bin/xdg-open"
    };
    let result = Command::new(opener)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if !result.is_ok_and(|s| s.success()) {
        eprintln!("Не удалось открыть браузер. Нажмите Enter для повтора.")
    }
}

pub(super) fn run() -> Result<(), &'static str> {
    let pipe = match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => false,
        [arg] if arg == "--pipe" => true,
        _ => return Err("Запустите make kepos-native-web."),
    };
    if pipe {
        use std::os::unix::fs::FileTypeExt;
        let kind = std::fs::metadata("/dev/fd/1")
            .map_err(|_| "Нужен закрытый канал запуска.")?
            .file_type();
        if !(kind.is_fifo() || kind.is_socket()) {
            return Err("Нужен закрытый канал запуска.");
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", if pipe { 0 } else { PORT })).map_err(|_| {
        "Порт недоступен. Если Kepos уже открыт, используйте его окно или остановите его через Ctrl+C."
    })?;
    let authority = listener
        .local_addr()
        .map_err(|_| "Не удалось определить адрес.")?
        .to_string();
    let origin = format!("http://{authority}");
    let assets = Assets::load(Path::new("tools/qwen-runner/web/dist/owner"))
        .map_err(|_| "Выполните make kepos-build из корня репозитория.")?;
    let service = transport::listen().map_err(|err| match err.kind() {
        io::ErrorKind::AddrInUse => {
            "Профиль занят. Завершите текущую операцию или используйте уже запущенный сервер Kepos."
        }
        io::ErrorKind::InvalidData => "Не удалось открыть хранилище Kepos.",
        _ => "Проверьте права на профиль и локальный канал терминала.",
    })?;
    let session = session().map_err(|_| "Не удалось создать сеанс.")?;
    let url = format!("{origin}/#{session}");
    if pipe {
        // Private supervisor protocol. Never print the URL to a terminal or a file.
        let mut out = io::stdout().lock();
        writeln!(out, "{}", json!({"url":url}))
            .and_then(|_| out.flush())
            .map_err(|_| "Нет соединения с клиентом.")?;
        let supervisor = service.clone();
        std::thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
            supervisor.stop_models();
            std::process::exit(0);
        });
    } else {
        println!("Kepos · Rust · {origin}/ · Enter откроет вкладку, Ctrl+C остановит сервер.");
        std::thread::spawn(move || {
            open(&url);
            for _ in io::stdin().lock().lines().map_while(Result::ok) {
                open(&url)
            }
        });
    }
    let app = Arc::new(Server {
        service,
        assets,
        authority,
        origin,
        session,
    });
    listener
        .set_nonblocking(true)
        .map_err(|_| "Не удалось запустить сервер.")?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(16)
        .build()
        .map_err(|_| "Не удалось запустить обработчики.")?
        .block_on(serve(listener, app))
        .map_err(|_| "Сервер остановлен.")
}

async fn serve(listener: TcpListener, app: Arc<Server>) -> io::Result<()> {
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let connections = Arc::new(Semaphore::new(48));
    loop {
        let (socket, addr) = listener.accept().await?;
        if !addr.ip().is_loopback() {
            continue;
        }
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let app = app.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let handler = service_fn(move |request| {
                let app = app.clone();
                async move { Ok::<_, Infallible>(app.route(request).await) }
            });
            let conn = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(Duration::from_secs(8))
                .max_buf_size(32768)
                .keep_alive(false)
                .serve_connection(TokioIo::new(socket), handler);
            let _ = timeout(Duration::from_secs(325), conn).await;
        });
    }
}

impl Server {
    async fn route(&self, request: Request<Incoming>) -> hyper::Response<Body> {
        let (parts, body) = request.into_parts();
        let unique = |key: &str| {
            let mut values = parts.headers.get_all(key).iter();
            let value = values.next()?.to_str().ok()?;
            values.next().is_none().then_some(value)
        };
        if unique("host") != Some(&self.authority) || parts.uri.authority().is_some() {
            return problem(403);
        }
        let Some(url) = parts.uri.path_and_query().map(|s| s.as_str()) else {
            return problem(400);
        };
        if parts.method == Method::GET {
            return match self.assets.get(url) {
                Some((mime, bytes)) => answer(200, mime, Body::one(bytes)),
                None => problem(404),
            };
        }
        if parts.method != Method::POST
            || unique("origin") != Some(&self.origin)
            || unique("x-session") != Some(&self.session)
        {
            return problem(403);
        }
        if url == "/session" {
            return problem(200);
        }
        if !matches!(
            url,
            "/catalog"
                | "/voice/status"
                | "/voice"
                | "/jobs"
                | "/sessions"
                | "/memory"
                | "/read"
                | "/search"
                | "/graph"
                | "/projects"
                | "/tree/import"
                | "/tree/export"
                | "/delete"
                | "/delete-turn"
                | "/directions"
                | "/branch"
                | "/note"
                | "/rename"
                | "/turn"
                | "/receipt"
                | "/continue"
                | "/send"
                | "/temporary"
                | "/settings"
                | "/files"
                | "/file-set"
                | "/release"
                | "/load"
                | "/start"
                | "/title"
                | "/ideas"
                | "/reflect"
        ) {
            return problem(403);
        }
        let importing = url == "/tree/import";
        let limit = if importing {
            kepos_core::library::transfer::MAX_BYTES
        } else if url == "/send" {
            kepos_core::store::native::UPLOAD_LIMIT
        } else if url == "/voice" {
            kepos_core::store::native::VOICE_LIMIT
        } else if url == "/temporary" {
            2 * 1024 * 1024
        } else {
            LIMIT
        };
        let bytes =
            match timeout(Duration::from_secs(10), Limited::new(body, limit).collect()).await {
                Ok(Ok(bytes)) => bytes.to_bytes(),
                Ok(Err(_)) => return problem(413),
                Err(_) => return problem(408),
            };
        if importing {
            // Preserve the wire bytes so the tree decoder can reject duplicate keys.
            let service = self.service.clone();
            return match tokio::task::spawn_blocking(move || {
                service.web().map_err(Failure::Store)?.import_tree(&bytes)
            })
            .await
            {
                Ok(Ok(value)) => answer(
                    200,
                    "application/json",
                    Body::one(Bytes::from(value.to_string())),
                ),
                Ok(Err(err)) => problem(err.status()),
                Err(_) => problem(503),
            };
        }
        let Ok(Value::Object(data)) = serde_json::from_slice(&bytes) else {
            return problem(400);
        };
        let frame = json!({"route":url,"data":data}).to_string();
        let service = self.service.clone();
        // Blocking inference and SQLite stay off the reactor. The first event
        // selects NDJSON, so preflight errors retain their HTTP status.
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tokio::task::spawn_blocking(move || {
            if tx.is_closed() {
                return;
            }
            let mut streaming = false;
            let result = service.web().map_err(Failure::Store).and_then(|host| {
                host.request_connected(
                    frame.as_bytes(),
                    |event| {
                        streaming = true;
                        tx.blocking_send(Reply::Line(Bytes::from(event.to_string() + "\n")))
                            .is_ok()
                    },
                    || !tx.is_closed(),
                )
            });
            let message = match (streaming, result) {
                (true, Ok(_)) => return,
                (true, Err(error)) => Reply::Line(Bytes::from(
                    json!({"error":match error {
                        Failure::EmptyBudget=>"Модель исчерпала лимит без текста. Выберите «Сразу» или увеличьте лимит ответа.",
                        Failure::Model(kepos_core::local_http::Error::Context)=>"Недостаточно места в контексте",
                        _=>"Ответ прерван. Обновите историю перед повтором."
                    }}).to_string()
                        + "\n",
                )),
                (false, Err(e)) => Reply::Result(e.status(), Bytes::from_static(b"{}")),
                (false, Ok(value)) => Reply::Result(200, Bytes::from(value.to_string())),
            };
            let _ = tx.blocking_send(message);
        });
        response::first(rx).await
    }
}
