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
    let remote = env::var("KEPOS_PAIR_TEST").ok().map(|name| {
        let cloud = name == "cloudflare";
        assets.personal(cloud);
        personal::Access::Test(personal::Pairing::new().unwrap(), cloud)
    });
    let url = if remote.is_some() {
        origin.clone()
    } else {
        format!("{origin}/#{session}")
    };
    let code = remote.as_ref().map(|gate| gate.pairing().test_code());
    println!("{}", json!({"url":url,"code":code}));
    io::stdout().flush().unwrap();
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
    runtime.block_on(serve(listener, Arc::new(app))).unwrap();
}
