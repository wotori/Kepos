use super::{
    Attachment, Engine, STANDARD,
    attachment::{jpeg, pdf, render},
};
use crate::{
    local_http,
    store::native::{Host, generation, requests, tests::fixture, uuid},
};
use serde_json::json;

fn two_pages() -> Vec<u8> {
    let page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Resources << >> >>";
    let mut doc = String::from("%PDF-1.4\n");
    let mut index = String::from("0000000000 65535 f \n");
    for (i, node) in [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        page,
        page,
    ]
    .iter()
    .enumerate()
    {
        index.push_str(&format!("{:010} 00000 n \n", doc.len()));
        doc.push_str(&format!("{} 0 obj\n{node}\nendobj\n", i + 1));
    }
    doc.push_str(&format!(
        "xref\n0 5\n{index}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        doc.len()
    ));
    doc.into_bytes()
}
#[test]
fn rejects_bad_pages_and_renders_only_available_pages_with_poppler() {
    let doc = two_pages();
    for (first, count) in [(0, 1), (1, 0), (1, 4), (100000, 1)] {
        assert!(render(&doc, first, count, &|| true).is_err());
    }
    if !pdf() {
        return;
    }
    for (first, n) in [(1, 2), (2, 1)] {
        let frames = render(&doc, first, 3, &|| true).unwrap();
        assert_eq!(frames.len(), n);
        for f in frames {
            assert!(jpeg(&STANDARD.decode(f).unwrap()))
        }
    }
    assert!(render(&doc, 3, 1, &|| true).is_err());
    assert!(render(&doc, 1, 1, &|| false).is_err());
}
#[test]
fn transient_media_survives_automatic_continuation_only() {
    fixture(|owner| {
        let mut host = Host::open(owner.profile()).unwrap();
        host.terminal = false;
        let mut header = vec![
            255, 216, 255, 192, 0, 11, 8, 0, 2, 0, 3, 1, 1, 17, 0, 255, 217,
        ];
        assert!(jpeg(&header));
        let image = STANDARD.encode(&header);
        header[7] = 9;
        assert!(!jpeg(&header));
        let secret = "private_text_一二三";
        const FIRST: &str =
            "{\"message\":{\"content\":\"One\"},\"done\":true,\"done_reason\":\"length\"}\n";
        const END: &str =
            "{\"message\":{\"content\":\" two\"},\"done\":true,\"done_reason\":\"stop\"}\n";
        for kind in ["image", "text"] {
            let data = if kind == "image" {
                image.clone()
            } else {
                STANDARD.encode(secret)
            };
            let media = json!({"kind":kind,"data":data});
            let mut request = json!({"model":"ollama:fixture","question":"read","path":[]});
            let mut input: generation::Send = serde_json::from_value(request.clone()).unwrap();
            request["requestId"] = json!(uuid().unwrap());
            request["attachment"] = media.clone();
            input.identity = Some(requests::Identity::new("/send", &request).unwrap());
            let (session, wire) =
                local_http::text_fixture_with(r#"{"capabilities":["vision"]}"#, &[FIRST, END]);
            let saved = host
                .send_media(
                    input,
                    serde_json::from_value::<Attachment>(media).unwrap(),
                    &mut |_| true,
                    &|| true,
                    |i, o, e| generation::infer_session(i, o, e, session),
                )
                .unwrap();
            let bodies = wire.join().unwrap();
            assert_eq!(bodies.len(), 3);
            for b in &bodies[1..] {
                let last = b["messages"].as_array().unwrap().last().unwrap();
                if kind == "image" {
                    assert_eq!(last["images"], json!([image]))
                } else {
                    assert!(last["content"].as_str().unwrap().contains(secret))
                }
            }
            let export = host.export_tree(json!({"id":saved["id"]})).unwrap();
            let next=serde_json::from_value(json!({"id":saved["id"],"path":[saved["turn"]],"question":"next","model":"ollama:fixture"})).unwrap();
            let (session, wire) = local_http::text_fixture(&[END]);
            host.send(next, &mut |_| true, |i, o, e| {
                generation::infer_session(i, o, e, session)
            })
            .unwrap();
            for out in [
                export.to_string(),
                saved.to_string(),
                serde_json::to_string(&wire.join().unwrap()).unwrap(),
            ] {
                assert!(
                    !out.contains(secret) && !out.contains(&data) && !out.contains("\"images\"")
                );
            }
        }
    })
}
