use super::*;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::thread;
use std::time::Instant;

const TAGS: &str = r#"{"models":[{"name":"fixture","size":55,"digest":"local-1"}]}"#;
const SHOW: &str = r#"{"capabilities":["vision","thinking"]}"#;
const ID: &str = r#"{"data":[{"id":"local.gguf"}]}"#;
const PROPS: &str = r#"{"default_generation_settings":{"n_ctx":4096}}"#;

// Real HTTP on an ephemeral loopback port. No environment variable or wire
// input can substitute this origin into the production client.
fn fixture(replies: Vec<(&'static str, &'static str)>) -> (u16, thread::JoinHandle<Vec<Value>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let handle = thread::spawn(move || {
        let mut bodies = vec![];
        for (request, text) in replies {
            let start = Instant::now();
            let (mut socket, _) = loop {
                if let Ok(peer) = listener.accept() {
                    break peer;
                }
                assert!(
                    start.elapsed() < Duration::from_secs(8),
                    "missing {request}"
                );
                thread::sleep(Duration::from_millis(2));
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), format!("{request} HTTP/1.1"));
            let mut length = 0;
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line.trim().is_empty() {
                    break;
                }
                let header = line.to_lowercase();
                assert!(!header.contains("authorization"));
                if let Some(size) = header.strip_prefix("content-length: ") {
                    length = size.trim().parse().unwrap()
                }
            }
            if length > 0 {
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).unwrap();
                bodies.push(serde_json::from_slice(&bytes).unwrap());
            }
            if text == "redirect" {
                write!(socket,"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:{port}/other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            } else {
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                )
                .unwrap();
            }
        }
        bodies
    });
    (port, handle)
}
fn target(vision: bool) -> Target {
    Target::Ollama {
        name: "fixture".into(),
        vision,
    }
}
fn options(structured: bool) -> Options {
    Options {
        limit: 1500,
        structured,
        preview: true,
        threads: Some(2),
    }
}
fn payload(vision: bool) -> Payload {
    Payload {
        messages: vec![Message {
            role: Role::User,
            content: "测试 🌳".into(),
            images: vision.then(|| vec!["aW1hZ2U=".into()]),
        }],
        schema: None,
    }
}

#[test]
fn ollama_verifies_capabilities_and_posts_only_the_authorized_payload() {
    let (port, join) = fixture(vec![
        ("GET /api/tags", TAGS),
        ("POST /api/show", SHOW),
        (
            "POST /api/chat",
            "{\"message\":{\"content\":\"🌿\"}}\n{\"done\":true,\"eval_count\":3}\n",
        ),
    ]);
    let s = Session::connect(target(true), port).unwrap();
    assert_eq!(s.identity().digest.as_deref(), Some("local-1"));
    let mut replies = vec![];
    s.prepare(options(false))
        .unwrap()
        .generate(payload(true), |r| {
            replies.push(serde_json::to_value(r).unwrap());
            Ok(())
        })
        .unwrap();
    assert_eq!(replies.last().unwrap()["outcome"]["tokens"], 3);
    assert_eq!(replies[0]["events"][0]["text"], "🌿");
    assert_eq!(
        join.join().unwrap(),
        vec![
            json!({"model":"fixture"}),
            json!({"model":"fixture","messages":[{"role":"user","content":"测试 🌳","images":["aW1hZ2U="]}],"stream":true,"options":{"num_ctx":8192,"num_predict":1500,"num_thread":2},"think":true})
        ]
    );
}

#[test]
fn llama_counts_rechecks_and_forces_structured_generation_without_preview() {
    let (port, join) = fixture(vec![
        ("GET /v1/models", ID),
        ("GET /props", PROPS),
        ("POST /tokenize", r#"{"tokens":[3,7]}"#),
        ("GET /v1/models", ID),
        (
            "POST /v1/chat/completions",
            "data: {\"choices\":[{\"delta\":{\"content\":\"{}\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
        ),
    ]);
    let s = Session::connect(Target::Llama {}, port).unwrap();
    assert_eq!(s.identity().capacity, 4096);
    assert_eq!(s.count(&["a".into(), "b".into()]).unwrap(), 114);
    let mut data = payload(false);
    data.schema = Some(json!({"type":"object"}));
    let mut result = None;
    s.prepare(options(true))
        .unwrap()
        .generate(data, |r| {
            result = Some(serde_json::to_value(r).unwrap());
            Ok(())
        })
        .unwrap();
    assert_eq!(result.unwrap()["outcome"]["reason"], "stop");
    assert_eq!(
        join.join().unwrap(),
        vec![
            json!({"content":"a\nb"}),
            json!({"model":"local.gguf","messages":[{"role":"user","content":"测试 🌳"}],"stream":true,
        "max_tokens":1500,"chat_template_kwargs":{"enable_thinking":false},"temperature":0,
        "response_format":{"type":"json_schema","json_schema":{"name":"kepos_action","strict":true,"schema":{"type":"object"}}}})
        ]
    );
}

#[test]
fn never_posts_after_a_model_switch_missing_vision_or_remote_descriptor() {
    let (port, join) = fixture(vec![
        ("GET /v1/models", ID),
        ("GET /props", PROPS),
        ("GET /v1/models", r#"{"data":[{"id":"other.gguf"}]}"#),
    ]);
    let result = Session::connect(Target::Llama {}, port)
        .unwrap()
        .prepare(options(false))
        .unwrap()
        .generate(payload(false), |_| unreachable!());
    assert_eq!(result, Err(Error::ModelChanged));
    assert!(join.join().unwrap().is_empty());
    for (show, expected) in [
        (
            r#"{"details":{"remote_host":"remote"}}"#,
            Error::NotInstalled,
        ),
        (r#"{"remote_model":"remote"}"#, Error::NotInstalled),
        ("{}", Error::Vision),
    ] {
        let (port, join) = fixture(vec![("GET /api/tags", TAGS), ("POST /api/show", show)]);
        assert_eq!(Session::connect(target(true), port).err(), Some(expected));
        assert_eq!(join.join().unwrap(), vec![json!({"model":"fixture"})]);
    }
}

#[test]
fn rejects_redirects_unrecognized_fields_and_schema_confusion() {
    let (port, join) = fixture(vec![
        ("GET /api/tags", TAGS),
        ("POST /api/show", "redirect"),
    ]);
    assert_eq!(
        Session::connect(target(false), port).err(),
        Some(Error::Api(307))
    );
    join.join().unwrap();
    assert!(serde_json::from_value::<Target>(json!({"provider":"llama","port":8990})).is_err());
    assert!(
        serde_json::from_value::<Target>(
            json!({"provider":"ollama","name":"m","vision":false,"url":"custom"})
        )
        .is_err()
    );
    assert!(serde_json::from_value::<Payload>(json!({"messages":[],"headers":{}})).is_err());
    let (port, join) = fixture(vec![("GET /api/tags", TAGS), ("POST /api/show", SHOW)]);
    let p = Session::connect(target(false), port)
        .unwrap()
        .prepare(options(true))
        .unwrap();
    assert_eq!(p.body(payload(false)), Err(Error::Invalid));
    let mut data = payload(true);
    data.schema = Some(json!({"type":"object"}));
    assert_eq!(p.body(data), Err(Error::Vision));
    join.join().unwrap();
}

#[test]
fn single_byte_reads_preserve_utf8_and_reject_incomplete_encoding() {
    struct Bytes<'a>(&'a [u8]);
    impl Read for Bytes<'_> {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            self.0.read(&mut out[..1])
        }
    }
    let raw = r#"{"message":{"content":"Ёж 🌱","thinking":"private"},"done":true}"#;
    let mut output = vec![];
    decode(Bytes(raw.as_bytes()), Provider::Ollama, false, |r| {
        output.push(serde_json::to_value(r).unwrap());
        Ok(())
    })
    .unwrap();
    assert_eq!(output[0]["events"][1]["text"], "Ёж 🌱");
    assert!(!json!(output).to_string().contains("private"));
    for bytes in [&b"\xf0\x9f"[..], &b"\xff"[..]] {
        assert_eq!(
            decode(Bytes(bytes), Provider::Ollama, false, |_| unreachable!()),
            Err(Error::Generation)
        );
    }
}
