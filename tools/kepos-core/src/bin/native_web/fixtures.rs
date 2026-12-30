//! Playwright uses the real HTTP router, owner, queue, model client and store.
//! Only upstream identities and the provider are synthetic. These entry points
//! exist exclusively in the Rust test executable, never the packaged binary.
use super::*;
use kepos_core::store::{
    Identity,
    writer::{Change, Writer},
};
use std::{env, os::unix::fs::MetadataExt, path::PathBuf};

fn profile() -> PathBuf {
    let path = PathBuf::from(env::var_os("HOME").unwrap());
    assert!(path.is_absolute() && path.join(".kepos-browser-test").is_file());
    path.join("Library/Application Support/QwenRunner/conversations")
}

#[test]
#[ignore = "requires an isolated browser profile"]
fn seed() {
    let dir = profile();
    let st = dir.join("kepos.sqlite").symlink_metadata().unwrap();
    let writer = Writer::open(
        &dir,
        Identity {
            dev: st.dev().to_string(),
            ino: st.ino().to_string(),
        },
    )
    .unwrap();
    let change: Change = serde_json::from_reader(io::stdin().lock()).unwrap();
    writer.begin().unwrap().commit(Some(change), None).unwrap();
}

#[test]
#[ignore = "requires an isolated browser profile and a mock provider"]
fn browser() {
    let _ = profile();
    kepos_core::local_http::fixture_port(env::var("KEPOS_BROWSER_TEST").unwrap().parse().unwrap());
    let service = transport::listen().unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let authority = listener.local_addr().unwrap().to_string();
    let origin = format!("http://{authority}");
    let session = session().unwrap();
    let dist = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../qwen-runner/web/dist");
    let mut assets = Assets::load(&dist.join("owner")).unwrap();
    let mode = env::var("KEPOS_PAIR_TEST").unwrap_or_default();
    let remote = Some(mode.as_str())
        .filter(|name| !matches!(*name, "" | "home" | "offline"))
        .map(|name| {
            let cloud = name == "cloudflare";
            assets.personal(cloud);
            personal::Access::Test(personal::Pairing::new().unwrap(), cloud)
        });
    let url = if remote.is_some() {
        origin.clone()
    } else {
        format!("{origin}/#{session}")
    };
    let app = Server {
        service,
        assets,
        authority,
        origin,
        session,
        remote,
        sharing: Some(Arc::new(guest::Sharing::default())),
        diagrams: Default::default(),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    std::thread::spawn(|| {
        let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
        std::process::exit(0)
    });
    if mode == "home" || mode == "offline" {
        let (proxy, mut second) = app.companion().unwrap();
        let pair = personal::Pairing::new().unwrap();
        println!(
            "{}",
            json!({"url":url, "personal":second.origin, "code":pair.test_code()})
        );
        io::stdout().flush().unwrap();
        second.assets.personal(false);
        second.remote = Some(personal::Access::Test(pair, false));
        runtime
            .block_on(with_local(listener, app, async {
                if mode == "offline" {
                    return Err("Offline fixture");
                }
                serve(proxy, Arc::new(second))
                    .await
                    .map_err(|_| "fixture stopped")
            }))
            .unwrap();
    } else {
        let code = app.remote.as_ref().map(|gate| gate.pairing().test_code());
        println!("{}", json!({"url":url,"code":code}));
        io::stdout().flush().unwrap();
        runtime.block_on(serve(listener, Arc::new(app))).unwrap();
    }
}
