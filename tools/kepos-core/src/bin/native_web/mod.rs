//! HTTP is a transport for the same fixed-profile host as the local terminal.
//! The local session exposes only explicit routes on the fixed owner profile.
mod assets;
mod bookmark;
mod cloud;
mod diagram;
#[cfg(all(test, feature = "browser-fixtures"))]
mod fixtures;
mod guest;
mod personal;
mod response;
mod tailscale;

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
    remote: Option<personal::Access>,
    sharing: Option<Arc<guest::Sharing>>,
    diagrams: tokio::sync::OnceCell<diagram::Renderer>,
}

fn session() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn open(url: &str) -> bool {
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
        eprintln!("Не удалось открыть браузер. Нажмите Enter для повтора.");
        return false;
    }
    true
}

pub(super) fn run() -> Result<(), &'static str> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let mode = match args.as_slice() {
        [] => "",
        [arg]
            if matches!(
                arg.as_str(),
                "--pipe"
                    | "--home"
                    | "--math"
                    | "--guest"
                    | "--remote"
                    | "--public"
                    | "--quick"
                    | "--public-check"
                    | "--public-setup"
            ) =>
        {
            arg.as_str()
        }
        _ => return Err("Запустите make kepos."),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(16)
        .build()
        .map_err(|_| "Не удалось запустить обработчики.")?;
    if matches!(mode, "--public-check" | "--public-setup") {
        return runtime.block_on(cloud::check(mode == "--public-setup"));
    }
    let pipe = mode == "--pipe";
    let remote = matches!(mode, "--remote" | "--quick" | "--public");
    let local = !remote && !pipe;
    let link = match mode {
        "--math" => "math".to_string(),
        "--guest" => "guest".to_string(),
        "" | "--home" => std::env::var("KEPOS_LINK").unwrap_or_default(),
        _ => String::new(),
    };
    if local && !matches!(link.as_str(), "math" | "guest") && bookmark::path(&link).is_none() {
        return Err(bookmark::INVALID);
    }
    if pipe {
        use std::os::unix::fs::FileTypeExt;
        let kind = std::fs::metadata("/dev/fd/1")
            .map_err(|_| "Нужен закрытый канал запуска.")?
            .file_type();
        if !(kind.is_fifo() || kind.is_socket()) {
            return Err("Нужен закрытый канал запуска.");
        }
    }
    let listener = match TcpListener::bind(("127.0.0.1", if local { PORT } else { 0 })) {
        Ok(listener) => listener,
        Err(e) if local && e.kind() == io::ErrorKind::AddrInUse => {
            if transport::reopen(&link).unwrap_or(false) {
                println!("Kepos уже работает. Вкладка открыта без изменения параметров сервера.");
                return Ok(());
            }
            return Err(
                "Порт 8788 занят. Вкладку открыть не удалось. Проверьте уже запущенный сервер Kepos.",
            );
        }
        Err(_) => return Err("Порт недоступен."),
    };
    let authority = listener
        .local_addr()
        .map_err(|_| "Не удалось определить адрес.")?
        .to_string();
    let origin = format!("http://{authority}");
    let assets = Assets::installed()
        .map_err(|_| "Не найден интерфейс Kepos. Восстановите папку libexec или выполните make kepos-build в репозитории.")?;
    let session = session().map_err(|_| "Не удалось создать сеанс.")?;
    let url = format!("{origin}/#{session}");
    let opener: transport::Opener = {
        let origin = origin.clone();
        let session = session.clone();
        Arc::new(move |input| {
            let path = match input {
                "math" => "/?view=math".to_owned(),
                "guest" => "/?view=guest".to_owned(),
                _ => match bookmark::path(input) {
                    Some(path) => path,
                    None => {
                        eprintln!("{}", bookmark::INVALID);
                        return false;
                    }
                },
            };
            open(&format!("{origin}{path}#{session}"))
        })
    };
    let service = transport::listen_with(local.then(|| opener.clone())).map_err(|err| match err
        .kind()
    {
        io::ErrorKind::AddrInUse => {
            "Профиль занят. Завершите текущую операцию или используйте уже запущенный сервер Kepos."
        }
        io::ErrorKind::InvalidData => "Не удалось открыть хранилище Kepos.",
        _ => "Проверьте права на профиль и локальный канал терминала.",
    })?;
    let sharing = local.then(|| Arc::new(guest::Sharing::default()));
    if mode == "--guest"
        && let Ok(model) = std::env::var("MODEL")
        && !model.is_empty()
        && let Some(s) = &sharing
        && let Err(message) =
            runtime.block_on(s.control(&service, &json!({"action":"open","model":model})))
    {
        eprintln!("{message}");
    }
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
    } else if !remote {
        println!(
            "Kepos · Rust · {origin}/ · Enter откроет вкладку. Можно вставить ссылку на беседу. Ctrl+C остановит сервер."
        );
        std::thread::spawn(move || {
            opener(&link);
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                opener(line.trim());
            }
        });
    }
    let app = Server {
        service: service.clone(),
        assets,
        authority,
        origin,
        session,
        remote: None,
        sharing,
        diagrams: Default::default(),
    };
    listener
        .set_nonblocking(true)
        .map_err(|_| "Не удалось запустить сервер.")?;
    let result = runtime.block_on(async {
        tokio::select! {
            biased;
            signal=shutdown()=>signal.map_err(|_|"Не удалось подключить обработчики сигналов."),
            result=start(mode,listener,app)=>result,
        }
    });
    runtime.shutdown_timeout(Duration::from_secs(2));
    service.stop_models();
    result
}

async fn start(mode: &str, listener: TcpListener, app: Server) -> Result<(), &'static str> {
    if mode != "--home" {
        return start_listener(mode, listener, app).await;
    }
    let remote = app.companion();
    with_local(listener, app, async {
        let (proxy, personal) = remote?;
        start_listener("--remote", proxy, personal).await
    })
    .await
}

// Keep the owner available even if Serve is missing, busy or exits mid-session.
// Cancelling this future drops the foreground Serve child as well.
async fn with_local(
    listener: TcpListener,
    app: Server,
    remote: impl Future<Output = Result<(), &'static str>>,
) -> Result<(), &'static str> {
    let local = serve(listener, Arc::new(app));
    tokio::pin!(local);
    tokio::select! {
        result = &mut local => return result.map_err(|_| "Локальный сервер остановлен."),
        result = remote => {
            let reason = result.err().unwrap_or("Tailscale Serve завершил работу.");
            eprintln!("{reason} Доступ только на этом компьютере. Для повторного подключения запустите make заново после Ctrl+C.");
        }
    }
    local.await.map_err(|_| "Локальный сервер остановлен.")
}

async fn start_listener(
    mode: &str,
    listener: TcpListener,
    mut app: Server,
) -> Result<(), &'static str> {
    let (mut child, expires, _config) = match mode {
        "--remote" => {
            let (access, child) = tailscale::launch(&app.authority).await?;
            app.origin = access.origin();
            app.assets.personal(false);
            app.remote = Some(personal::Access::Tail(access));
            (child, None, None)
        }
        "--public" | "--quick" => {
            let access = cloud::launch(&app.authority, mode == "--quick").await?;
            app.origin = access.gate.origin();
            app.assets.personal(true);
            app.remote = Some(personal::Access::Cloud(Box::new(access.gate)));
            (access.child, access.expires, Some(access.dir))
        }
        _ => {
            return serve(listener, Arc::new(app))
                .await
                .map_err(|_| "Сервер остановлен.");
        }
    };
    let expiry = async {
        match expires {
            Some(end) => tokio::time::sleep_until(end).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        biased;
        _=expiry=>{println!("Срок действия ссылки Kepos истёк.");Ok(())}
        status=child.wait()=>if status.is_ok_and(|s|s.success()){Ok(())}else{Err("Удалённое соединение завершилось. Проверьте подключение.")},
        result=serve(listener,Arc::new(app))=>result.map_err(|_|"Сервер остановлен."),
    }
}

async fn shutdown() -> io::Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut int = signal(SignalKind::interrupt())?;
    let mut term = signal(SignalKind::terminate())?;
    let mut hup = signal(SignalKind::hangup())?;
    tokio::select! { _=int.recv()=>{}, _=term.recv()=>{}, _=hup.recv()=>{} }
    Ok(())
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
    // Share model control and the profile lease, never the owner's browser
    // session, guest controls or listener. Bytes clones share the asset buffers.
    fn companion(&self) -> Result<(TcpListener, Self), &'static str> {
        let proxy = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "Порт прокси недоступен.")?;
        proxy
            .set_nonblocking(true)
            .map_err(|_| "Прокси недоступен.")?;
        let authority = proxy
            .local_addr()
            .map_err(|_| "Прокси недоступен.")?
            .to_string();
        let app = Self {
            service: self.service.clone(),
            assets: self.assets.clone(),
            origin: format!("http://{authority}"),
            authority,
            session: session().map_err(|_| "Не удалось создать удалённый сеанс.")?,
            remote: None,
            sharing: None,
            diagrams: Default::default(),
        };
        Ok((proxy, app))
    }

    async fn route(&self, request: Request<Incoming>) -> hyper::Response<Body> {
        let (parts, body) = request.into_parts();
        let unique = |key: &str| personal::unique(&parts.headers, key);
        let trusted = match &self.remote {
            Some(access) => access.accepts(&parts.headers, &self.authority).await,
            None => unique("host") == Some(&self.authority),
        };
        if !trusted || parts.uri.authority().is_some() {
            return problem(403);
        }
        let Some(url) = parts.uri.path_and_query().map(|s| s.as_str()) else {
            return problem(400);
        };
        if parts.method == Method::GET {
            if url.starts_with("/field/") {
                if self.remote.is_some() {
                    return problem(404);
                }
                let Some((mime, bytes)) = self.assets.get("/field/field.js") else {
                    return problem(404);
                };
                return match url {
                    "/field/index.html" => response::field_frame(&self.origin),
                    "/field/field.js" => answer(200, mime, Body::one(bytes)),
                    path if path.starts_with("/field/thumbs/") => {
                        self.assets.get(path).map_or_else(
                            || problem(404),
                            |(mime, bytes)| answer(200, mime, Body::one(bytes)),
                        )
                    }
                    _ => problem(404),
                };
            }
            if url == "/diagram" || url.starts_with("/mermaid/") {
                let diagrams = self
                    .diagrams
                    .get_or_init(|| async {
                        tokio::task::spawn_blocking(diagram::Renderer::installed)
                            .await
                            .unwrap_or_default()
                    })
                    .await;
                return diagrams
                    .response(url, &self.origin)
                    .unwrap_or_else(|| problem(404));
            }
            return match self.assets.get(url) {
                Some((mime, bytes)) => answer(200, mime, Body::one(bytes)),
                None => problem(404),
            };
        }
        if parts.method != Method::POST
            || unique("origin") != Some(&self.origin)
            || (self.remote.is_some() && !personal::permits(url))
        {
            return problem(403);
        }
        if let Some(remote) = &self.remote
            && url == "/pair"
        {
            let Ok(Ok(bytes)) =
                timeout(Duration::from_secs(5), Limited::new(body, 128).collect()).await
            else {
                return problem(413);
            };
            let Ok(data) = serde_json::from_slice(&bytes.to_bytes()) else {
                return problem(400);
            };
            return remote.pairing().check(&data, &self.session);
        }
        use subtle::ConstantTimeEq;
        if !unique("x-session")
            .is_some_and(|s| bool::from(s.as_bytes().ct_eq(self.session.as_bytes())))
        {
            return problem(403);
        }
        if url == "/session" {
            return problem(200);
        }
        if !matches!(
            url,
            "/catalog"
                | "/studio"
                | "/guest"
                | "/voice/status"
                | "/voice"
                | "/jobs"
                | "/sessions"
                | "/art/dialogues"
                | "/art/favorites"
                | "/art/stream"
                | "/memory"
                | "/read"
                | "/search"
                | "/graph"
                | "/projects"
                | "/tree/import"
                | "/tree/export"
                | "/delete"
                | "/archive"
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
        let personal = self.remote.is_some();
        let service = self.service.clone();
        let host = move || {
            if personal {
                service.personal()
            } else {
                service.web()
            }
        };
        if importing {
            // Preserve the wire bytes so the tree decoder can reject duplicate keys.
            return match tokio::task::spawn_blocking(move || {
                host().map_err(Failure::Store)?.import_tree(&bytes)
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
        if personal
            && ["fileTurn", "agent", "selection", "file", "activeFile"]
                .iter()
                .any(|key| data.contains_key(*key))
        {
            return problem(403);
        }
        if url == "/guest" {
            let Some(sharing) = &self.sharing else {
                return problem(403);
            };
            let data = sharing
                .control(&self.service, &Value::Object(data))
                .await
                .unwrap_or_else(|e| json!({"error":e}));
            return answer(
                200,
                "application/json",
                Body::one(Bytes::from(data.to_string())),
            );
        }
        let guest = if url == "/catalog"
            && let Some(sharing) = &self.sharing
        {
            Some(sharing.active().await)
        } else {
            None
        };
        let file = url == "/files" || (url == "/send" && data.get("file").is_some());
        let new_file = file
            && (if url == "/files" {
                data.get("version")
            } else {
                data["file"].get("version")
            })
            .is_some_and(Value::is_null);
        let art = url == "/art/stream";
        let frame = json!({"route":url,"data":data}).to_string();
        // Blocking inference and SQLite stay off the reactor. The first event
        // selects NDJSON, so preflight errors retain their HTTP status.
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        tokio::task::spawn_blocking(move || {
            if tx.is_closed() {
                return;
            }
            let mut streaming = false;
            let result = host().map_err(Failure::Store).and_then(|host| {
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
                (true, Err(error)) if art => Reply::Line(Bytes::from(
                    json!({"error":"Генерация реплики прервана.","status":error.status()}).to_string() + "\n",
                )),
                (true, Err(error)) => Reply::Line(Bytes::from(
                    json!({"error":match error {
                        Failure::EmptyBudget=>"Модель исчерпала лимит без текста. Выберите «Сразу» или увеличьте лимит ответа.",
                        Failure::Model(kepos_core::local_http::Error::Context)=>"Недостаточно места в контексте",
                        _=>"Ответ прерван. Обновите историю перед повтором."
                    }}).to_string()
                        + "\n",
                )),
                (false, Err(Failure::Store(kepos_core::store::Error::Stale))) if file =>
                    Reply::Result(409, Bytes::from(json!({"code":if new_file {"file_exists"} else {"file_changed"}}).to_string())),
                (false, Err(Failure::Card(issue))) if art =>
                    Reply::Result(502, Bytes::from(json!({"cardIssue":issue}).to_string())),
                (false, Err(e)) => Reply::Result(e.status(), Bytes::from_static(b"{}")),
                (false, Ok(mut value)) => {
                    if let Some(active)=guest {
                        value["core"]["guestSharing"]=json!(true);
                        value["guest"]=json!(active);
                    }
                    Reply::Result(200, Bytes::from(value.to_string()))
                }
            };
            let _ = tx.blocking_send(message);
        });
        response::first(rx).await
    }
}
