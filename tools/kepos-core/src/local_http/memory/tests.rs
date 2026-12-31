use super::*;
use crate::local_http::tests::{ID, TAGS, fixture};

const OLLAMA_KEY: &str = "b92802fe7ad473b9601e71d2";
const LLAMA_KEY: &str = "0fd626b7f8fddeb267829c0f";
const EMPTY: &str = r#"{"models":[]}"#;
const IDLE: &str = r#"[{"is_processing":false}]"#;
fn process() -> Process {
    Process {
        identity: "a".repeat(24),
        listener: true,
        trusted: true,
        name: "qwen".into(),
        rss: Some(735000),
    }
}

#[test]
fn remembers_only_supported_resident_windows_without_changing_the_wire_format() {
    let mut rows = vec![];
    Manager::ollama_rows(
        &[
            json!({"name":"example","context_length":32768}),
            json!({"name":"too-large","context_length":131072}),
            json!({"name":"missing"}),
        ],
        &mut rows,
    );
    assert_eq!(rows[0].resident_window, Some(32768));
    assert!(rows[1..].iter().all(|row| row.resident_window.is_none()));
    assert!(json!(rows[0]).get("resident_window").is_none());
}

#[test]
fn memory_and_admission_use_legacy_keys_and_never_awaken_an_auto_target() {
    let (a, lla) = fixture(vec![
        (
            "GET /v1/models",
            r#"{"data":[{"id":"local.gguf","meta":{"size":400}}]}"#,
        ),
        ("GET /slots", IDLE),
    ]);
    let (b, oll) = fixture(vec![("GET /api/ps", TAGS)]);
    let state = Manager::connect(a, b).unwrap().snapshot(Some(&[process()]));
    assert_eq!(state.rows.len(), 2);
    assert_eq!(state.rows[0].key, LLAMA_KEY);
    assert_eq!(state.rows[0].bytes, Some(735000));
    assert_eq!(state.rows[0].weights, Some(400));
    assert_eq!(state.rows[0].name, "local");
    assert_eq!(state.rows[0].id, "llama");
    assert_eq!(
        state.rows[0].catalog_id,
        Some(catalog::llama_descriptor("local.gguf").id)
    );
    assert_eq!(state.rows[1].key, OLLAMA_KEY);
    assert_eq!(state.rows[1].bytes, Some(55));
    assert!(state.rows.iter().all(|m| m.reason.is_none()));
    assert_eq!(
        state.admit("ollama:fixture", Purpose::Use, false),
        Decision::Allow
    );
    assert_eq!(
        state.admit("ollama:new", Purpose::Use, false),
        Decision::Confirm
    );
    assert_eq!(
        state.admit("ollama:new", Purpose::Use, true),
        Decision::Allow
    );
    assert_eq!(
        state.admit("ollama:new", Purpose::Automatic, true),
        Decision::Defer
    );
    assert_eq!(
        state.admit("llama:old", Purpose::Automatic, false),
        Decision::Allow
    );
    assert_eq!(
        state.admit("llama", Purpose::Load, true),
        Decision::Occupied
    );
    assert!(lla.join().unwrap().is_empty());
    assert!(oll.join().unwrap().is_empty());
}

#[test]
fn failed_probes_do_not_mean_zero_usage_or_grant_process_control() {
    let (a, lla) = fixture(vec![("GET /v1/models", ID)]);
    let (b, oll) = fixture(vec![("GET /api/ps", "redirect")]);
    let mgr = Manager::connect(a, b).unwrap();
    let state = mgr.snapshot(None);
    assert_eq!(state.ollama, Status::Unknown);
    assert_eq!(state.llama, Status::Online);
    assert!(!state.processes);
    assert_eq!(state.rows[0].bytes, None);
    assert_eq!(state.rows[0].reason, Some(Refusal::Unverified));
    lla.join().unwrap();
    oll.join().unwrap();
    assert_eq!(
        mgr.release("llama", LLAMA_KEY, None),
        Err(Refusal::Unverified)
    );
    let state = mgr.snapshot(Some(&[]));
    assert_eq!(state.llama, Status::Offline);
    assert_eq!(state.ollama, Status::Offline);
    assert_eq!(
        state.admit("ollama:new", Purpose::Use, false),
        Decision::Allow
    );
}

#[test]
fn release_needs_exact_listener_identity_and_all_slots_idle() {
    let (a, lla) = fixture(vec![
        ("GET /v1/models", ID),
        ("GET /slots", IDLE),
        ("GET /v1/models", ID),
        (
            "GET /slots",
            r#"[{"is_processing":false},{"is_processing":true}]"#,
        ),
        ("GET /v1/models", ID),
        ("GET /slots", r#"[{}]"#),
        ("GET /v1/models", ID),
        ("GET /slots", "[]"),
        ("GET /v1/models", ID),
        ("GET /v1/models", r#"{"data":[{"id":"other.gguf"}]}"#),
    ]);
    let mgr = Manager::connect(a, 0).unwrap();
    let release = |ps: &[Process]| mgr.release("llama", LLAMA_KEY, Some(ps));
    assert_eq!(release(&[process(), process()]), Err(Refusal::Unverified));
    assert_eq!(
        release(&[Process {
            trusted: false,
            ..process()
        }]),
        Err(Refusal::Unverified)
    );
    assert_eq!(
        release(&[process()]),
        Ok(Release::StopLlama {
            identity: process().identity
        })
    );
    for error in [Refusal::Busy, Refusal::Unverified, Refusal::Unverified] {
        assert_eq!(release(&[process()]), Err(error));
    }
    assert_eq!(
        release(&[Process {
            identity: "b".repeat(24),
            ..process()
        }]),
        Err(Refusal::Stale)
    );
    assert_eq!(release(&[process()]), Err(Refusal::Stale));
    assert!(lla.join().unwrap().is_empty());
}

#[test]
fn unload_ollama_requires_current_tag_and_resident_revision_and_never_retries() {
    const CHANGED: &str = r#"{"models":[{"name":"fixture","size":55,"digest":"other"}]}"#;
    const CLOUD: &str =
        r#"{"models":[{"name":"fixture","size":55,"digest":"local-1","remote_host":"remote"}]}"#;
    let (b, oll) = fixture(vec![
        ("GET /api/tags", CHANGED),
        ("GET /api/tags", TAGS),
        ("GET /api/ps", CHANGED),
        ("GET /api/tags", TAGS),
        ("GET /api/ps", EMPTY),
        ("GET /api/tags", TAGS),
        ("GET /api/ps", CLOUD),
        ("GET /api/tags", TAGS),
        ("GET /api/ps", TAGS),
        ("POST /api/generate", "redirect"),
        ("GET /api/tags", TAGS),
        ("GET /api/ps", TAGS),
        ("POST /api/generate", r#"{"done":true}"#),
        ("GET /api/ps", TAGS),
        ("GET /api/ps", EMPTY),
    ]);
    let mgr = Manager::connect(0, b).unwrap();
    assert_eq!(
        mgr.release("ollama:cloud", OLLAMA_KEY, None),
        Err(Refusal::Unverified)
    );
    assert_eq!(
        mgr.release("process:other", OLLAMA_KEY, None),
        Err(Refusal::Unverified)
    );
    let release = || mgr.release("ollama:fixture", OLLAMA_KEY, None);
    for failure in [
        Refusal::Stale,
        Refusal::Stale,
        Refusal::Stale,
        Refusal::Unverified,
        Refusal::Unconfirmed,
    ] {
        assert_eq!(release(), Err(failure));
    }
    assert_eq!(release(), Ok(Release::Released));
    let unload = json!({"model":"fixture","keep_alive":0,"stream":false});
    assert_eq!(oll.join().unwrap(), vec![unload.clone(), unload]);
}
