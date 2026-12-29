use super::*;
use crate::{
    provider::{Event, Outcome, Response},
    store::native::tests::{fixture, reply},
};

fn frame(route: &str, data: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"route":route,"data":data})).unwrap()
}

fn predict(
    text: &str,
    out: &mut Output,
    emit: &mut dyn FnMut(Value) -> bool,
) -> Result<(), Failure> {
    out.receive(
        Response::ProviderEvents {
            events: vec![Event::Text {
                text: text.to_owned(),
            }],
            outcome: Some(Outcome::Done {
                reason: Reason::Stop,
                prompt: Some(32),
                tokens: Some(12),
            }),
        },
        emit,
    )
}

fn ask(host: &Host, id: &str, path: &[&str], question: &str) -> Value {
    let request = serde_json::from_value(
        json!({"id":id,"path":path,"question":question,"model":"ollama:fixture"}),
    )
    .unwrap();
    host.send(request, &mut |_| true, |_, out, emit| {
        out.receive(reply(), emit)
    })
    .unwrap()
}

#[test]
fn title_ideas_and_reflection_cache_only_validated_results() {
    fixture(|terminal| {
        let mut host = Host::open(terminal.profile()).unwrap();
        host.terminal = false;
        let saved = ask(&host, "", &[], "Первая тема");
        let (id, turn) = (
            saved["id"].as_str().unwrap(),
            saved["turn"].as_str().unwrap(),
        );
        let title = frame("/title", json!({"id":id,"branch":"root","turn":turn}));
        assert!(terminal.request(&title, |_| true).is_err());
        assert_eq!(
            host.request_connected(&title, |_| true, || false),
            Err(Failure::Disconnected)
        );
        let no_stream = &mut |_| panic!("metadata leaked");
        let result = host
            .analyze(&title, no_stream, |input, out, emit, purpose| {
                assert!(matches!(purpose, Purpose::Automatic));
                assert_eq!(input.model, "ollama:fixture");
                assert_eq!(input.plan.limit, Some(32));
                predict("Две темы", out, emit)
            })
            .unwrap();
        assert_eq!(result["title"], "Две темы");
        assert_eq!(host.request(&title, |_| true).unwrap(), json!({}));
        let ideas = frame(
            "/ideas",
            json!({"id":id,"turn":turn,"model":"ollama:fixture","auto":true}),
        );
        assert!(
            host.analyze(&ideas, no_stream, |_, o, e, _| predict(
                r#"[{"text":"тезис","quote":"подмена"}]"#,
                o,
                e
            ))
            .is_err()
        );
        let result = host
            .analyze(&ideas, no_stream, |i, o, e, purpose| {
                assert!(matches!(purpose, Purpose::Automatic));
                assert_eq!(i.context.messages[0].content, "答案");
                predict(r#"[{"text":"тезис","quote":"答案"}]"#, o, e)
            })
            .unwrap();
        assert_eq!(result["ideas"][0]["start"], 0);
        assert_eq!(host.request(&ideas, |_| true).unwrap(), result);

        let second = ask(&host, id, &[turn], "Вторая тема");
        let reflect = frame(
            "/reflect",
            json!({"id":id,"model":"ollama:fixture","progress":true}),
        );
        let mut events = vec![];
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"[{\\\"title\\\":\\\"Одна тема\\\",\\\"questions\\\":[1]}\",\"role\":\"assistant\"},\"done\":false}\n{\"message\":{\"content\":\",{\\\"title\\\":\\\"Вторая тема\\\",\\\"questions\\\":[2]}]\"},\"done\":true,\"done_reason\":\"stop\"}\n",
        ]);
        host.analyze(
            &reflect,
            &mut |event| {
                events.push(event);
                true
            },
            |i, o, e, purpose| {
                assert!(matches!(purpose, Purpose::Use));
                infer_session(i, o, e, session)
            },
        )
        .unwrap();
        let body = &wire.join().unwrap()[1];
        assert_eq!(body["format"]["type"], "array");
        assert!(!body["messages"].to_string().contains("答案"));
        assert_eq!(events[0]["progress"]["phase"], "waiting");
        assert!(events.iter().any(|e| e["progress"]["assigned"] == 1));
        assert!(events.iter().all(|e| e.get("text").is_none()));
        assert_eq!(events[events.len() - 2]["progress"]["phase"], "checking");
        let last = events.last().unwrap().clone();
        assert_eq!(last["topics"][0]["turns"], json!([turn]));
        events.clear();
        host.request(&reflect, |v| {
            events.push(v);
            true
        })
        .unwrap();
        assert_eq!(events, vec![last]);
        let third = ask(
            &host,
            id,
            &[turn, second["turn"].as_str().unwrap()],
            "Уточнение",
        );
        let plain = frame("/reflect", json!({"id":id,"model":"ollama:fixture"}));
        let result = host
            .analyze(&plain, no_stream, |input, o, e, _| {
                let prompt: Value =
                    serde_json::from_str(&input.context.messages[0].content).unwrap();
                assert_eq!(prompt["questions"].as_array().unwrap().len(), 1);
                assert_eq!(prompt["questions"][0]["question"], "Уточнение");
                predict(r#"[{"title":"Вторая тема","questions":[1]}]"#, o, e)
            })
            .unwrap();
        assert_eq!(
            result["topics"][1]["turns"],
            json!([second["turn"], third["turn"]])
        );
    });
}

#[test]
fn foreground_preempts_only_automatic_work_and_stale_title_never_overwrites_rename() {
    fixture(|host| {
        let saved = ask(host, "", &[], "Тема");
        let title = frame(
            "/title",
            json!({"id":saved["id"],"branch":"root","turn":saved["turn"]}),
        );
        let rename = frame(
            "/rename",
            json!({"id":saved["id"],"branch":"root","title":"Моя тема"}),
        );
        let result = host.analyze(&title, &mut |_| true, |_, o, e, _| {
            host.request(&rename, |_| true).unwrap();
            predict("Другой заголовок", o, e)
        });
        assert_eq!(result, Err(Error::Stale.into()));
        let auto = host.analysis.try_start(host).unwrap();
        std::thread::scope(|s| {
            let mut other = Host::attach(host.profile()).unwrap();
            other.analysis = host.analysis.clone();
            let foreground = s.spawn(move || other.acquire_slot());
            let start = std::time::Instant::now();
            while !auto.cancelled() && start.elapsed().as_secs() < 1 {
                std::thread::yield_now()
            }
            assert!(auto.cancelled());
            drop(auto);
            assert!(foreground.join().unwrap().is_ok());
        });
        let explicit = host.analysis.start(host).unwrap();
        assert!(matches!(host.acquire_slot(), Err(Failure::Busy)));
        assert!(!explicit.cancelled());
    });
}
