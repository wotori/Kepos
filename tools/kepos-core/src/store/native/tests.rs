//! Isolated profiles with synthetic providers.
use super::*;
use crate::{
    provider::{Event, Outcome, Reason, Response},
    store::writer::{Change, TurnTarget},
};

pub(super) fn fixture(test: impl FnOnce(&Host)) {
    let path = std::env::temp_dir().join(format!("kepos-native-{}", uuid().unwrap()));
    fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    File::create_new(path.join("kepos.sqlite")).unwrap();
    let identity = super::super::identity(&path).unwrap();
    Bootstrap::open(&path, identity.clone())
        .unwrap()
        .initialize()
        .unwrap();
    let host = Host::open(Reader::open(&path, identity).unwrap()).unwrap();
    test(&host);
    drop(host);
    fs::remove_dir_all(path).unwrap();
}
fn call(host: &Host, route: &str, data: Value) -> Result<Value, Failure> {
    host.request(
        json!({"route":route,"data":data}).to_string().as_bytes(),
        |_| panic!("unexpected stream"),
    )
}
fn input(id: &str, path: &[&str]) -> generation::Send {
    serde_json::from_value(json!({"question":"Тест","model":"ollama:fixture","id":id,"path":path}))
        .unwrap()
}
pub(super) fn reply() -> Response {
    Response::ProviderEvents {
        events: vec![
            Event::Hidden { bytes: 42 },
            Event::Preview {
                text: "excluded".into(),
            },
            Event::Text {
                text: "答案".into(),
            },
        ],
        outcome: Some(Outcome::Done {
            reason: Reason::Stop,
            prompt: Some(50),
            tokens: Some(2),
        }),
    }
}
fn first(host: &Host) -> Value {
    let mut events = vec![];
    let result = host
        .send(
            input("", &[]),
            &mut |v| {
                events.push(v);
                true
            },
            |_, out, emit| out.receive(reply(), emit),
        )
        .unwrap();
    assert_eq!(events, [json!({"text":"答案"})]);
    assert_eq!(result["energy"]["tokens"], 2);
    result
}

#[test]
fn earlier_answers_reach_the_provider_from_beyond_the_recent_window() {
    fixture(|host| {
        let saved = first(host);
        let id = saved["id"].as_str().unwrap();
        let mut path = vec![saved["turn"].as_str().unwrap().to_string()];
        for i in 1..=15 {
            let mut other = host.writer.begin().unwrap();
            let turn = format!("more{i}");
            other
                .prepare_turn(TurnTarget {
                    id: id.into(),
                    branch: "root".into(),
                    path: path.clone(),
                    turn: turn.clone(),
                    create: None,
                })
                .unwrap();
            other.commit(Some(Change::Append{updated:now().unwrap(),data:json!({"id":turn,"branch":"root","question":"next","answer":"later","model":"fixture"}).to_string()}),None).unwrap();
            path.push(turn);
        }
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"done\"},\"done\":true,\"done_reason\":\"stop\"}\n",
        ]);
        let mut events = vec![];
        let request = input(id, &path.iter().map(|s| s.as_str()).collect::<Vec<_>>());
        let saved = host
            .send(
                request,
                &mut |event| {
                    events.push(event);
                    true
                },
                |i, o, e| generation::infer_session(i, o, e, session),
            )
            .unwrap();
        assert_eq!(events[0]["stage"], "Сжимаю историю…");
        let bodies = wire.join().unwrap();
        assert_eq!(bodies.len(), 2);
        let prompt = bodies[1]["messages"][1]["content"].as_str().unwrap();
        assert!(prompt.contains("答案") && prompt.contains(&path[0]));
        assert_eq!(saved["energy"]["generation"]["calls"][0]["sources"], 4);
    })
}

#[test]
fn two_length_stops_produce_one_turn_on_the_pinned_provider() {
    fixture(|host| {
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"Начало. Движение по окружности описывается формулой\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":2048}\n",
            "{\"message\":{\"content\":\"Движение по окружности описывается формулой **v\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":2048}\n",
            "{\"message\":{\"content\":\" = ωr**.\"},\"done\":true,\"done_reason\":\"stop\",\"eval_count\":6}\n",
        ]);
        let mut events = vec![];
        let saved = host
            .send(
                input("", &[]),
                &mut |v| {
                    events.push(v);
                    true
                },
                |i, o, e| generation::infer_session(i, o, e, session),
            )
            .unwrap();
        let bodies = wire.join().unwrap();
        assert_eq!(bodies.len(), 4);
        assert_eq!(bodies[1]["messages"][1]["content"], "Тест");
        assert!(
            bodies[2]["messages"][1]["content"]
                .as_str()
                .unwrap()
                .starts_with("Тест\n")
        );
        assert!(
            bodies[3]["messages"][1]["content"]
                .as_str()
                .unwrap()
                .contains("последняя часть")
        );
        let answer = events
            .iter()
            .filter_map(|v| v["text"].as_str())
            .collect::<String>();
        assert_eq!(
            answer,
            "Начало. Движение по окружности описывается формулой **v = ωr**."
        );
        assert_eq!(events.iter().filter(|v| v["stage"].is_string()).count(), 2);
        let read = call(host, "/read", json!({"id":saved["id"],"branch":"root"})).unwrap();
        assert_eq!(read["turns"].as_array().unwrap().len(), 1);
        let turn = &read["turns"][0];
        assert_eq!(turn["answer"], answer);
        assert_eq!(turn["energy"]["tokens"], 4102);
        assert_eq!(
            turn["energy"]["generation"]["calls"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        assert_eq!(turn["energy"]["generation"]["stop"], "stop");
    })
}

#[test]
fn repeat_and_provider_loss_preserve_confirmed_text_without_an_extra_call() {
    fixture(|host| {
        const START: &str = "{\"message\":{\"content\":\"Последний законченный пункт был важным.\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":2048}\n";
        for (next, stop) in [(START, "repeat"), ("not json\n", "interrupted")] {
            let (session, wire) = local_http::text_fixture(&[START, next]);
            let saved = host
                .send(input("", &[]), &mut |_| true, |i, o, e| {
                    generation::infer_session(i, o, e, session)
                })
                .unwrap();
            assert_eq!(wire.join().unwrap().len(), 3);
            assert_eq!(saved["energy"]["generation"]["stop"], stop);
            let read = call(host, "/read", json!({"id":saved["id"],"branch":"root"})).unwrap();
            assert_eq!(
                read["turns"][0]["answer"],
                "Последний законченный пункт был важным."
            );
        }
    })
}

#[test]
fn stopping_between_calls_cancels_the_append_and_never_asks_again() {
    fixture(|host| {
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"Текст\"},\"done\":true,\"done_reason\":\"length\"}\n",
        ]);
        let result = host.send(
            input("", &[]),
            &mut |v| v.get("stage").is_none(),
            |i, o, e| generation::infer_session(i, o, e, session),
        );
        assert_eq!(result, Err(Failure::Disconnected));
        assert_eq!(wire.join().unwrap().len(), 2);
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
    })
}

#[test]
fn strict_limits_and_manual_mode_never_force_a_continuation() {
    fixture(|host| {
        for (settings, stop, limit) in [
            (json!({"power":"eco"}), "budget", 64),
            (
                json!({"replyLength":{"mode":"auto","tokens":32}}),
                "budget",
                32,
            ),
            (json!({"autoContinue":false}), "manual", 2048),
        ] {
            let mut data = settings;
            data["question"] = json!("Тест");
            data["model"] = json!("ollama:fixture");
            data["path"] = json!([]);
            let (session, wire) = local_http::text_fixture(&[
                "{\"message\":{\"content\":\"Текст\"},\"done\":true,\"done_reason\":\"length\"}\n",
            ]);
            let saved = host
                .send(
                    serde_json::from_value(data).unwrap(),
                    &mut |_| true,
                    |i, o, e| generation::infer_session(i, o, e, session),
                )
                .unwrap();
            let bodies = wire.join().unwrap();
            assert_eq!(bodies.len(), 2);
            assert_eq!(bodies[1]["options"]["num_predict"], limit);
            assert_eq!(saved["energy"]["generation"]["stop"], stop);
        }
    })
}

#[test]
fn rejected_context_retries_once_and_only_for_a_definitive_size_error() {
    fixture(|host| {
        const REJECT: &str = r#"400 {"error":{"type":"exceed_context_size_error"}}"#;
        const OTHER: &str = r#"400 {"error":{"message":"context_length_exceeded"}}"#;
        const OK: &str =
            "{\"message\":{\"content\":\"Готово\"},\"done\":true,\"done_reason\":\"stop\"}\n";
        for replies in [vec![REJECT, OK], vec![REJECT, REJECT], vec![OTHER]] {
            let (session, wire) = local_http::text_fixture(&replies);
            let result = host.send(input("", &[]), &mut |_| true, |i, o, e| {
                generation::infer_session(i, o, e, session)
            });
            let bodies = wire.join().unwrap();
            assert_eq!(bodies.len(), replies.len() + 1);
            if replies.last() == Some(&OK) {
                let saved = result.unwrap();
                assert_eq!(saved["energy"]["generation"]["calls"][0]["rejected"], true);
                assert!(bodies[2]["options"]["num_predict"].as_u64().unwrap() < 2048);
                assert_eq!(
                    bodies[1]["messages"][1]["content"],
                    bodies[2]["messages"][1]["content"]
                );
            } else {
                assert!(result.is_err())
            }
        }
    })
}

#[test]
fn empty_length_uses_one_short_final_call_with_no_auxiliary_content() {
    fixture(|host| {
        const SHOW: &str = r#"{"capabilities":["thinking"],"model_info":{"general.architecture":"fixture","fixture.context_length":65536}}"#;
        const EMPTY: &str = "{\"message\":{\"thinking\":\"private\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":2048}\n";
        const OK: &str = "{\"message\":{\"content\":\"Итог\"},\"done\":true,\"done_reason\":\"stop\",\"eval_count\":4}\n";
        for (limit, replies) in [
            (2048, vec![EMPTY]),
            (2200, vec![EMPTY, OK]),
            (8192, vec![EMPTY, EMPTY]),
        ] {
            let (session, wire) = local_http::text_fixture_with(SHOW, &replies);
            let request =
                serde_json::from_value(json!({"question":"Тест","model":"ollama:fixture",
                "path":[],"replyThinking":true,"budget":{"contextTokens":32768,"maxTokens":limit}}))
                .unwrap();
            let mut events = vec![];
            let result = host.send(
                request,
                &mut |event| {
                    events.push(event);
                    true
                },
                |i, o, e| generation::infer_session(i, o, e, session),
            );
            let bodies = wire.join().unwrap();
            assert_eq!(bodies.len(), replies.len() + 1);
            assert_eq!(bodies[1]["think"], true);
            assert_eq!(bodies[1]["options"]["num_ctx"], 32768);
            assert!(!json!(events).to_string().contains("private"));
            if replies.last() == Some(&OK) {
                let saved = result.unwrap();
                assert_eq!(bodies[2]["think"], false);
                assert_eq!(bodies[2]["options"]["num_predict"], 152);
                assert!(!bodies[2].to_string().contains("private"));
                assert_eq!(saved["energy"]["tokens"], 2052);
            } else {
                assert_eq!(result, Err(Failure::EmptyBudget))
            }
        }
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    })
}

#[test]
fn opting_out_of_the_energy_cap_preserves_threads_and_hard_limits() {
    let mut body = json!({"question":"Тест","model":"ollama:fixture","path":[],"power":"eco",
        "replyLength":{"mode":"detailed","tokens":1520},"budget":{"threadsOnly":true}});
    let plan = |data: Value| {
        serde_json::from_value::<generation::Send>(data)
            .unwrap()
            .plan()
    };
    let explicit = plan(body.clone()).unwrap();
    assert_eq!(explicit.limit, Some(1520));
    assert!(matches!(explicit.threads, Some(1 | 2)));
    body["replyThinking"] = json!(true);
    assert!(plan(body.clone()).is_ok());
    body["budget"]["maxTokens"] = json!(64);
    assert!(plan(body.clone()).is_err());
    body["budget"] = json!({});
    assert!(plan(body.clone()).is_err());
    body["replyThinking"] = json!(false);
    assert_eq!(plan(body).unwrap().limit, Some(64));
}

#[test]
fn task_budget_is_shared_by_calls_and_can_only_lower_existing_caps() {
    fixture(|host| {
        let payload = |budget: Value| {
            serde_json::from_value::<generation::Send>(json!({
                "question":"Тест","model":"ollama:fixture","path":[],"budget":budget
            }))
            .unwrap()
        };
        for invalid in [
            json!({"contextTokens":4097}),
            json!({"maxCalls":4}),
            json!({"maxTokens":0}),
            json!({"maxSeconds":301}),
        ] {
            assert!(payload(invalid).plan().is_err());
        }
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"А\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":2048}\n",
            "{\"message\":{\"content\":\"Б\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":12}\n",
        ]);
        let saved = host
            .send(
                payload(
                    json!({"contextTokens":4096,"maxCalls":2,"maxTokens":2060,"maxSeconds":30}),
                ),
                &mut |_| true,
                |i, o, e| generation::infer_session(i, o, e, session),
            )
            .unwrap();
        let bodies = wire.join().unwrap();
        assert_eq!(bodies[1]["options"]["num_ctx"], 4096);
        assert_eq!(bodies[1]["options"]["num_predict"], 2048);
        assert_eq!(bodies[2]["options"]["num_predict"], 12);
        let generation = &saved["energy"]["generation"];
        assert_eq!(
            generation["budget"],
            json!({"maxCalls":2,"maxTokens":2060,"maxSeconds":30})
        );
        assert_eq!(generation["stop"], "budget");
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"А\"},\"done\":true,\"done_reason\":\"stop\"}\n",
        ]);
        let request = serde_json::from_value(json!({"question":"Тест","model":"ollama:fixture",
            "path":[],"power":"eco","budget":{"contextTokens":32768,"maxTokens":8192}}))
        .unwrap();
        host.send(request, &mut |_| true, |i, o, e| {
            generation::infer_session(i, o, e, session)
        })
        .unwrap();
        let bodies = wire.join().unwrap();
        assert_eq!(bodies[1]["options"]["num_ctx"], 8192);
        assert_eq!(bodies[1]["options"]["num_predict"], 64);
    })
}

#[test]
fn confirmed_parts_recover_once_after_disconnect_or_process_loss() {
    for mode in ["disconnect", "crash", "advanced", "deleted", "normal"] {
        fixture(|host| {
            let existing = matches!(mode, "advanced" | "deleted").then(|| first(host));
            let id = existing
                .as_ref()
                .and_then(|v| v["id"].as_str())
                .unwrap_or_default();
            let path = existing
                .iter()
                .map(|v| v["turn"].as_str().unwrap())
                .collect::<Vec<_>>();
            let key = uuid().unwrap();
            let data = json!({"id":id,"path":path,"requestId":key,"question":"Тест","model":"ollama:fixture"});
            let mut request = input(id, &path);
            request.identity = Some(requests::Identity::new("/send", &data).unwrap());
            let mut replies = vec![
                "{\"message\":{\"content\":\"Первая\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":21}\n",
                "{\"message\":{\"content\":\" часть\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":5}\n",
            ];
            if mode == "normal" {
                replies.push("{\"message\":{\"content\":\".\"},\"done\":true,\"done_reason\":\"stop\",\"eval_count\":1}\n");
            }
            let (session, wire) = local_http::text_fixture(&replies);
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                host.send(
                    request,
                    &mut |event| {
                        if event["stage"].as_str().is_some_and(|s| s.ends_with("3/3")) {
                            match mode {
                                "normal" => (),
                                "disconnect" => return false,
                                _ => panic!("simulated process loss"),
                            }
                        }
                        true
                    },
                    |i, o, e| generation::infer_session(i, o, e, session),
                )
            }));
            assert_eq!(wire.join().unwrap().len(), replies.len() + 1);
            let count = || {
                host.writer
                    .begin()
                    .unwrap()
                    .journal()
                    .query_row("SELECT count(*) FROM owner_parts", [], |row| {
                        row.get::<_, usize>(0)
                    })
                    .unwrap()
            };
            match mode {
                "disconnect" => assert_eq!(result.unwrap(), Err(Failure::Disconnected)),
                "normal" => assert!(result.unwrap().is_ok()),
                _ => {
                    assert!(result.is_err());
                    assert_eq!(count(), 1);
                    assert_eq!(
                        call(host, "/receipt", json!({"requestId":key})).unwrap()["state"],
                        "unconfirmed"
                    );
                }
            }
            if mode == "advanced" {
                host.send(input(id, &path), &mut |_| true, |_, out, e| {
                    out.receive(reply(), e)
                })
                .unwrap();
            } else if mode == "deleted" {
                let pending = host.writer.begin().unwrap();
                pending
                    .journal()
                    .execute("DELETE FROM chats WHERE id=?", [id])
                    .unwrap();
                pending.finish().unwrap();
            }
            let other = Host::open(host.profile()).unwrap();
            requests::parts::recover(&other).unwrap();
            requests::parts::recover(&other).unwrap();
            assert_eq!(count(), 0);
            let status = call(&other, "/receipt", json!({"requestId":key})).unwrap();
            if mode == "deleted" || mode == "advanced" {
                assert_eq!(
                    status["state"],
                    if mode == "deleted" {
                        "missing"
                    } else {
                        "unconfirmed"
                    }
                );
                return;
            }
            assert_eq!(status["state"], "saved");
            let saved = &status["result"];
            let chat = call(&other, "/read", json!({"id":saved["id"],"branch":"root"})).unwrap();
            assert_eq!(chat["turns"].as_array().unwrap().len(), 1);
            let turn = &chat["turns"][0];
            assert_eq!(turn["id"], saved["turn"]);
            assert_eq!(
                turn["answer"],
                if mode == "normal" {
                    "Первая часть."
                } else {
                    "Первая часть"
                }
            );
            assert_eq!(
                turn["energy"]["tokens"],
                if mode == "normal" { 27 } else { 26 }
            );
            assert_eq!(
                turn["energy"]["generation"]["stop"],
                if mode == "normal" {
                    "stop"
                } else {
                    "interrupted"
                }
            );
            let mut tracked = input("", &[]);
            tracked.identity = Some(requests::Identity::new("/send", &data).unwrap());
            assert_eq!(
                other
                    .send(tracked, &mut |_| true, |_, _, _| panic!())
                    .unwrap()["turn"],
                turn["id"]
            );
        })
    }
}

#[test]
fn continue_tip_updates_one_answer_and_preserves_anchors_and_receipts() {
    fixture(|host| {
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\"Текст **части\"},\"done\":true,\"done_reason\":\"length\",\"eval_count\":7}\n",
        ]);
        let input = serde_json::from_value(
            json!({"question":"Тест","model":"ollama:fixture","path":[],"autoContinue":false}),
        )
        .unwrap();
        let initial = host
            .send(input, &mut |_| true, |i, o, e| {
                generation::infer_session(i, o, e, session)
            })
            .unwrap();
        wire.join().unwrap();
        let id = &initial["id"];
        let turn = &initial["turn"];
        let fork=call(host,"/branch",json!({"id":id,"branch":"root","at":turn,"side":"answer","start":0,"quote":"Текст","question":"Что это?"})).unwrap();
        call(host,"/note",json!({"id":id,"branch":"root","at":turn,"side":"answer","start":0,"quote":"Текст","text":"Тезис","marker":"note","insight":true})).unwrap();
        let key = uuid().unwrap();
        let data = json!({"id":id,"branch":"root","path":[turn],"answer":"Текст **части","requestId":key,"power":"eco"});
        for (name, value) in [
            ("answer", json!("old")),
            ("branch", fork["branch"].clone()),
            ("path", json!([])),
            ("model", json!("ollama:other")),
        ] {
            let mut bad = data.clone();
            bad[name] = value;
            assert!(
                host.continue_answer(bad, &mut |_| true, |_, _, _| panic!())
                    .is_err()
            );
        }
        let (session, wire) = local_http::text_fixture(&[
            "{\"message\":{\"content\":\" два**.\"},\"done\":true,\"done_reason\":\"stop\",\"eval_count\":4}\n",
        ]);
        let mut delta = String::new();
        let result = host
            .continue_answer(
                data.clone(),
                &mut |event| {
                    delta.push_str(event["text"].as_str().unwrap_or_default());
                    true
                },
                |i, o, e| generation::infer_session(i, o, e, session),
            )
            .unwrap();
        let bodies = wire.join().unwrap();
        assert_eq!(bodies[1]["messages"].as_array().unwrap().len(), 2);
        assert!(
            bodies[1]["messages"][1]["content"]
                .as_str()
                .unwrap()
                .contains("Текст **части")
        );
        assert_eq!(bodies[1]["options"]["num_predict"], 64);
        assert_eq!(delta, " два**.");
        assert_eq!(result["energy"]["tokens"], 11);
        assert_eq!(result["energy"]["generation"]["stop"], "stop");
        assert_eq!(
            result["energy"]["generation"]["calls"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let replay = host
            .continue_answer(data.clone(), &mut |_| panic!(), |_, _, _| panic!())
            .unwrap();
        assert_eq!(replay, result);
        assert_eq!(
            call(host, "/receipt", json!({"requestId":key})).unwrap()["result"],
            result
        );
        let chat = call(host, "/read", json!({"id":id,"branch":fork["branch"]})).unwrap();
        assert_eq!(chat["turns"].as_array().unwrap().len(), 1);
        assert_eq!(chat["turns"][0]["id"], *turn);
        assert_eq!(chat["turns"][0]["answer"], "Текст **части два**.");
        assert_eq!(chat["notes"][0]["quote"], "Текст");
        let mut stale = data;
        stale["requestId"] = json!(uuid().unwrap());
        stale["answer"] = chat["turns"][0]["answer"].clone();
        assert_eq!(
            host.continue_answer(stale, &mut |_| true, |_, _, _| panic!()),
            Err(Error::Stale.into())
        );
    })
}

#[test]
fn committed_and_unconfirmed_requests_survive_reopening_without_inference() {
    fixture(|host| {
        let key = uuid().unwrap();
        let data =
            json!({"requestId":key,"question":"Тест","model":"ollama:fixture","id":"","path":[]});
        let query = json!({"requestId":key});
        let tracked = || {
            let mut request = input("", &[]);
            request.identity = Some(requests::Identity::new("/send", &data).unwrap());
            request
        };
        assert_eq!(
            call(host, "/receipt", query.clone()).unwrap()["state"],
            "missing"
        );
        let saved = host
            .send(tracked(), &mut |_| true, |_, out, emit| {
                assert_eq!(
                    call(host, "/receipt", query.clone()).unwrap()["state"],
                    "unconfirmed"
                );
                assert!(
                    host.send(tracked(), &mut |_| true, |_, _, _| panic!())
                        .is_err()
                );
                out.receive(reply(), emit)
            })
            .unwrap();
        let other = Host::open(host.profile()).unwrap();
        let status = call(&other, "/receipt", query.clone()).unwrap();
        assert_eq!(status["state"], "saved");
        assert_eq!(status["result"]["id"], saved["id"]);
        let mut events = vec![];
        other
            .request(
                json!({"route":"/send","data":data}).to_string().as_bytes(),
                |event| {
                    events.push(event);
                    true
                },
            )
            .unwrap();
        assert_eq!(events[0], json!({"text":"答案"}));
        assert_eq!(events[1]["turn"], saved["turn"]);
        let mut changed = data.clone();
        changed["model"] = json!("llama");
        assert_eq!(call(&other, "/send", changed), Err(Error::Stale.into()));
        assert_eq!(
            call(&other, "/sessions", json!({})).unwrap()["chats"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let drop_chat = other.writer.begin().unwrap();
        drop_chat
            .journal()
            .execute(
                "DELETE FROM chats WHERE id=?",
                [saved["id"].as_str().unwrap()],
            )
            .unwrap();
        drop_chat.finish().unwrap();
        assert_eq!(call(host, "/receipt", query).unwrap()["state"], "missing");
    })
}

#[test]
fn a_failed_append_never_publishes_a_receipt_or_repeats_a_request() {
    fixture(|host| {
        let key = uuid().unwrap();
        let data =
            json!({"requestId":key,"question":"Тест","model":"ollama:fixture","id":"","path":[]});
        let mut request = input("", &[]);
        request.identity = Some(requests::Identity::new("/send", &data).unwrap());
        let pending = host.writer.begin().unwrap();
        pending
            .journal()
            .execute_batch(
                "CREATE TRIGGER simulate_failure AFTER UPDATE OF turn ON owner_receipts
            BEGIN SELECT RAISE(ABORT,'rollback'); END;",
            )
            .unwrap();
        pending.finish().unwrap();
        assert!(
            host.send(request, &mut |_| true, |_, out, emit| out
                .receive(reply(), emit))
                .is_err()
        );
        let other = Host::open(host.profile()).unwrap();
        assert_eq!(
            call(&other, "/receipt", json!({"requestId":key})).unwrap()["state"],
            "unconfirmed"
        );
        assert_eq!(call(&other, "/send", data), Err(Error::Stale.into()));
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
        let pending = host.writer.begin().unwrap();
        assert_eq!(
            pending
                .journal()
                .query_row("SELECT COUNT(*) FROM owner_receipts", [], |r| r
                    .get::<_, usize>(0))
                .unwrap(),
            0
        );
    })
}

#[test]
fn cancel_or_interruption_does_not_save_partial_output() {
    fixture(|host| {
        assert_eq!(
            host.send(input("", &[]), &mut |_| false, |_, out, emit| out
                .receive(reply(), emit)),
            Err(Failure::Disconnected)
        );
        assert_eq!(
            host.send(input("", &[]), &mut |_| true, |_, out, emit| out.receive(
                Response::ProviderEvents {
                    events: vec![Event::Text {
                        text: "partial".into()
                    }],
                    outcome: None
                },
                emit
            )),
            Err(Failure::Model(local_http::Error::Interrupted))
        );
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
        first(host);
    })
}

#[test]
fn checks_path_before_inference_and_again_after_a_concurrent_write() {
    fixture(|host| {
        let saved = first(host);
        let id = saved["id"].as_str().unwrap();
        let turn = saved["turn"].as_str().unwrap();
        assert_eq!(
            host.send(input(id, &[]), &mut |_| true, |_, _, _| panic!()),
            Err(Failure::Store(Error::Branch))
        );
        let result=host.send(input(id,&[turn]),&mut |_|true,|_,out,emit|{
            // A second host may edit history but may not acquire the model.
            assert_eq!(host.send(input("",&[]),&mut |_|true,|_,_,_|panic!()),Err(Failure::Busy));
            let mut other=host.writer.begin().unwrap();
            other.prepare_turn(TurnTarget{id:id.into(),branch:"root".into(),path:vec![turn.into()],turn:"next".into(),create:None}).unwrap();
            other.commit(Some(Change::Append{updated:now().unwrap(),data:json!({"id":"next","branch":"root","question":"other","answer":"other","model":"fixture"}).to_string()}),None).unwrap();
            out.receive(reply(),emit)
        });
        assert_eq!(result, Err(Failure::Store(Error::Stale)));
        let view = call(host, "/read", json!({"id":id})).unwrap();
        assert_eq!(view["turns"].as_array().unwrap().len(), 2);
        assert_eq!(view["turns"][1]["id"], "next");
    });
}

#[test]
fn manual_files_are_scoped_checked_and_never_implicitly_saved() {
    fixture(|terminal| {
        let mut host = Host::open(terminal.profile()).unwrap();
        host.terminal = false;
        let first = first(&host);
        let id = first["id"].as_str().unwrap();
        let branch=call(&host,"/branch",json!({"id":id,"branch":"root","at":first["turn"],"side":"answer","start":0,"quote":"答案","question":"Что это?"})).unwrap()["branch"].clone();
        let list = json!({"id":id,"branch":"root","action":"list"});
        assert!(call(terminal, "/files", list.clone()).is_err());
        let list = call(&host, "/files", list).unwrap();
        assert_eq!(list["names"], json!([]));
        let folder = std::path::Path::new(list["path"].as_str().unwrap());
        assert!(!folder.exists());
        let mut save = json!({"id":id,"branch":"root","name":"demo.py","action":"save","version":null,"source":"# test snapshot","confirm":true});
        for name in [
            "../demo.py",
            "~/.hidden/demo.py",
            "~/Library/demo.py",
            "a/b.py",
            "file.exe",
            "~/demo.py",
        ] {
            let mut bad = save.clone();
            bad["name"] = json!(name);
            assert!(call(&host, "/files", bad).is_err());
        }
        let original = call(&host, "/files", save.clone()).unwrap()["file"].clone();
        assert_eq!(original["version"].as_str().unwrap().len(), 64);
        assert!(call(&host, "/files", save.clone()).is_err());
        let name = folder.join("demo.py");
        let mut req = input(id, &[first["turn"].as_str().unwrap()]);
        req.file = Some(workspace::Selection {
            name: "demo.py".into(),
            version: original["version"].as_str().map(String::from),
        });
        let result = host
            .send(req, &mut |_| true, |i, o, e| {
                generation::test_manual_context(&i);
                o.receive(reply(), e)
            })
            .unwrap();
        assert_eq!(result["file"], original);
        let read = call(&host, "/read", json!({"id":id,"branch":"root"})).unwrap();
        assert_eq!(read["turns"][1]["question"], "Тест");
        assert!(!read.to_string().contains("test snapshot"));
        let mut get = json!({"id":id,"branch":branch,"name":"demo.py","action":"read"});
        assert!(call(&host, "/files", get.clone()).is_err());
        get["branch"] = json!("root");
        assert_eq!(
            call(&host, "/files", get.clone()).unwrap()["file"],
            original
        );
        save["version"] = original["version"].clone();
        save["source"] = json!("updated");
        let next = call(&host, "/files", save.clone()).unwrap();
        assert_ne!(next["file"]["version"], save["version"]);
        fs::write(&name, "external").unwrap();
        save["version"] = next["file"]["version"].clone();
        assert!(call(&host, "/files", save.clone()).is_err());
        assert_eq!(fs::read_to_string(&name).unwrap(), "external");
        for (alias, hard) in [("hard.py", true), ("link.py", false)] {
            if hard {
                fs::hard_link(&name, folder.join(alias)).unwrap()
            } else {
                std::os::unix::fs::symlink(&name, folder.join(alias)).unwrap()
            }
            get["name"] = json!(alias);
            assert!(call(&host, "/files", get.clone()).is_err());
            fs::remove_file(folder.join(alias)).unwrap();
        }
    })
}

#[test]
fn temporary_reply_is_ephemeral_even_when_continued_until_explicit_save() {
    fixture(|terminal| {
        let mut host = Host::open(terminal.profile()).unwrap();
        host.terminal = false;
        let pair = json!({"question":"question one","answer":"answer one"});
        let data = json!({"model":"ollama:fixture","question":"next","turns":[pair]});
        assert!(call(terminal, "/temporary", data.clone()).is_err());
        for (k, v) in [
            ("turns", json!(vec![pair.clone(); 13])),
            ("id", json!("fake")),
            ("requestId", json!("fake")),
            ("agent", json!(true)),
        ] {
            let mut bad = data.clone();
            bad[k] = v;
            assert!(
                host.temporary(bad, &mut |_| true, |_, _, _| panic!())
                    .is_err()
            );
        }
        let (session, wire) = local_http::text_fixture(&[
            r#"{"message":{"content":"part one"},"done":true,"done_reason":"length","eval_count":2048}
"#,
            r#"{"message":{"content":" part two"},"done":true,"done_reason":"stop","eval_count":2}
"#,
        ]);
        let mut answer = String::new();
        let result = host
            .temporary(
                data,
                &mut |event| {
                    if let Some(text) = event["text"].as_str() {
                        answer.push_str(text);
                    }
                    true
                },
                |i, o, e| generation::infer_session(i, o, e, session),
            )
            .unwrap();
        let bodies = wire.join().unwrap();
        assert_eq!(bodies[1]["messages"][1]["content"], "question one");
        assert_eq!(bodies[1]["messages"][2]["content"], "answer one");
        assert_eq!(bodies[1]["messages"][3]["content"], "next");
        assert_eq!(answer, "part one part two");
        assert_eq!(result["id"], "temporary");
        let mut save = json!({"action":"saveTemporary","turns":[{"question":"next","answer":answer,"model":"ollama:fixture","energy":result["energy"]}]});
        save["turns"][0]["execution"] = json!({"mode":"agent"});
        assert!(host.import_tree(save.to_string().as_bytes()).is_err());
        for table in [
            "chats",
            "turns",
            "context_extracts",
            "owner_runs",
            "owner_parts",
            "owner_receipts",
            "owner_jobs",
        ] {
            let count = host
                .writer
                .begin()
                .unwrap()
                .journal()
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                    r.get::<_, usize>(0)
                })
                .unwrap();
            assert_eq!(count, 0, "{table}");
        }
        save["turns"][0]
            .as_object_mut()
            .unwrap()
            .remove("execution");
        let target = host.import_tree(save.to_string().as_bytes()).unwrap();
        assert_ne!(target["id"], "temporary");
        let row = &call(&host, "/read", target).unwrap()["turns"][0];
        assert_eq!(row["answer"], answer);
        assert_eq!(row["energy"]["tokens"], 2050);
        assert!(row["energy"].get("generation").is_none());
    });
}

#[test]
fn garden_archive_is_reversible_and_permanent_delete_checks_the_reviewed_tree() {
    fixture(|terminal| {
        let mut host = Host::open(terminal.profile()).unwrap();
        host.terminal = false;
        let base = first(&host);
        let id = &base["id"];
        let root = json!({"id":id,"branch":"root"});
        let before = call(&host, "/read", root.clone()).unwrap();
        let list =
            || call(&host, "/sessions", json!({"includeArchive":true})).unwrap()["chats"].clone();
        let search = || call(terminal, "/search", json!({"query":"Тест"})).unwrap()["hits"].clone();
        let revision = list()[0]["revision"].clone();
        let archive = json!({"id":id,"revision":revision,"archived":true});
        let restore = json!({"id":id,"revision":revision,"archived":false});
        assert_eq!(search().as_array().unwrap().len(), 1);
        assert!(call(terminal, "/archive", archive.clone()).is_err());
        assert!(
            call(
                &host,
                "/archive",
                json!({"id":id,"revision":-1,"archived":true})
            )
            .is_err()
        );
        assert!(
            call(
                &host,
                "/archive",
                json!({"id":id,"revision":revision,"archived":true,"branch":"root"})
            )
            .is_err()
        );
        call(&host, "/archive", archive.clone()).unwrap();
        assert!(call(&host, "/archive", archive.clone()).is_err());
        assert_eq!(list()[0]["archived"], true);
        assert_eq!(
            call(terminal, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
        assert_eq!(search(), json!([]));
        let mut other = Host::open(terminal.profile()).unwrap();
        other.terminal = false;
        let mut delete = json!({"id":id,"branch":"root","confirm":true,"expected":{"revision":revision,"archived":true}});
        call(&other, "/archive", restore).unwrap();
        assert_eq!(
            call(&host, "/delete", delete.clone()),
            Err(Error::Stale.into())
        );
        assert_eq!(call(&host, "/read", root.clone()).unwrap(), before);
        assert_eq!(search().as_array().unwrap().len(), 1);
        call(&host, "/archive", archive).unwrap();
        delete["confirm"] = false.into();
        assert!(call(&host, "/delete", delete.clone()).is_err());
        delete["confirm"] = true.into();
        call(&host, "/delete", delete).unwrap();
        assert_eq!(list(), json!([]));
        assert!(call(&host, "/read", root).is_err());
        let guard = host.writer.begin().unwrap();
        for table in [
            "chats",
            "turns",
            "notes",
            "branches",
            "topics",
            "context_extracts",
            "owner_receipts",
            "owner_jobs",
            "owner_runs",
        ] {
            assert!(
                !guard
                    .journal()
                    .prepare(&format!("SELECT 1 FROM {table}"))
                    .unwrap()
                    .exists([])
                    .unwrap(),
                "{table}"
            );
        }
    })
}

#[test]
fn web_library_guards_scope_and_fork_snapshot_before_deleting() {
    fixture(|terminal| {
        let mut host = Host::open(terminal.profile()).unwrap();
        host.terminal = false;
        let host = &host;
        let base = first(host);
        let (id, at) = (&base["id"], &base["turn"]);
        let root = json!({"id":id,"branch":"root","confirm":true});
        assert!(call(terminal, "/delete", root.clone()).is_err());
        for field in ["cut", "note", "turn", "unknown"] {
            let mut bad = root.clone();
            bad[field] = Value::Null;
            assert!(call(host, "/delete", bad).is_err());
        }
        let p = call(
            host,
            "/projects",
            json!({"action":"create","name":"Работа"}),
        )
        .unwrap()["project"]["id"]
            .clone();
        call(host, "/projects", json!({"action":"move","id":p,"chat":id})).unwrap();
        let renamed = call(
            host,
            "/projects",
            json!({"action":"rename","name":"Мой  проект","id":p}),
        )
        .unwrap();
        assert_eq!(renamed["project"]["name"], "Мой проект");
        call(host, "/projects", json!({"action":"remove","id":p})).unwrap();
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["projects"],
            json!([])
        );
        let fork=call(host,"/branch",json!({"id":id,"branch":"root","at":at,"side":"answer","start":0,"quote":"答案","question":"Что это?"})).unwrap();
        let branch = &fork["branch"];
        let request=serde_json::from_value(json!({"id":id,"branch":branch,"model":"ollama:fixture","question":"Почему?","path":[at]})).unwrap();
        let row = host
            .send(request, &mut |_| true, |_, out, e| out.receive(reply(), e))
            .unwrap();
        let turn = &row["turn"];
        let cut = json!({"id":id,"branch":branch,"cut":{"branches":[branch],"questions":1,"snapshot":[{"id":turn,"notes":0}]},"confirm":true});
        let note=call(host,"/note",json!({"id":id,"branch":branch,"at":turn,"side":"answer","start":0,"quote":"答案","text":"Личное","marker":"note","insight":true})).unwrap();
        assert_eq!(call(host, "/delete", cut.clone()), Err(Error::Stale.into()));
        let mut del =
            json!({"id":id,"branch":"root","turn":at,"notes":[],"last":false,"confirm":true});
        assert_eq!(
            call(host, "/delete-turn", del.clone()),
            Err(Error::Stale.into())
        );
        let exported = call(
            host,
            "/tree/export",
            json!({"id":id,"view":{"layout":"lines","structure":"original"}}),
        )
        .unwrap();
        assert!(!exported.to_string().contains("Личное"));
        let imported = host.import_tree(exported.to_string().as_bytes()).unwrap();
        let copy = call(host, "/read", imported.clone()).unwrap();
        assert_ne!(copy["id"], *id);
        assert_ne!(copy["branches"][0]["id"], *branch);
        assert_eq!(copy["branches"][0]["at"], copy["turns"][0]["id"]);
        call(
            host,
            "/delete",
            json!({"id":id,"branch":branch,"note":note["notes"][0]["id"],"confirm":true}),
        )
        .unwrap();
        let kept = call(host, "/delete", cut).unwrap();
        assert_eq!(kept["branch"], "root");
        assert_eq!(kept["turns"][0]["id"], *at);
        assert_eq!(kept["branches"], json!([]));
        del["last"] = json!(true);
        assert_eq!(
            call(host, "/delete-turn", del).unwrap(),
            json!({"deleted":true})
        );
        assert!(call(host, "/read", json!({"id":id,"branch":"root"})).is_err());
        assert!(call(host, "/read", imported).is_ok());
    })
}

#[test]
fn library_edits_use_existing_rules_and_return_a_visible_branch() {
    fixture(|host| {
        let saved = first(host);
        let id = &saved["id"];
        let at = &saved["turn"];
        let project = call(
            host,
            "/projects",
            json!({"action":"create","name":"  My   project "}),
        )
        .unwrap();
        assert_eq!(project["project"]["name"], "My project");
        assert!(
            call(
                host,
                "/projects",
                json!({"action":"create","name":"MY project"})
            )
            .is_err()
        );
        call(
            host,
            "/projects",
            json!({"action":"move","chat":id,"id":project["project"]["id"]}),
        )
        .unwrap();
        call(
            host,
            "/directions",
            json!({"id":id,"branch":"root","value":{"areas":["Электроника"],"goals":[]}}),
        )
        .unwrap();
        let fork=call(host,"/branch",json!({"id":id,"branch":"root","at":at,"side":"answer","start":0,"quote":"答案","question":"Что это?","variant":true})).unwrap();
        let branch = &fork["branch"];
        assert_ne!(branch, "root");
        assert_eq!(fork["turns"][0]["answer"], "答案");
        assert!(!fork.to_string().contains("excluded"));
        call(
            host,
            "/rename",
            json!({"id":id,"branch":branch,"title":"Вариант"}),
        )
        .unwrap();
        let note=call(host,"/note",json!({"id":id,"branch":branch,"at":at,"side":"answer","start":0,"quote":"答案","text":"Тезис","marker":"note","insight":true})).unwrap();
        assert_eq!(note["notes"][0]["insight"], true);
        let edited = call(
            host,
            "/note",
            json!({"id":id,"branch":branch,"note":note["notes"][0]["id"],"insight":false}),
        )
        .unwrap();
        assert_ne!(edited["notes"][0]["insight"], true);
        let thought = call(
            host,
            "/note",
            json!({
                "id":id,"branch":branch,"at":at,"side":"answer","start":0,
                "quote":"答案","text":"答案","marker":"yellow"
            }),
        )
        .unwrap();
        let mark = thought["notes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["marker"] == "yellow")
            .unwrap();
        let toggle = json!({"id":id,"branch":branch,"note":mark["id"],"underline":false});
        let result = call(host, "/note", toggle.clone()).unwrap();
        assert!(
            result["notes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["id"] == mark["id"] && n["underline"] == false)
        );
        let mut mixed = toggle;
        mixed["insight"] = true.into();
        assert!(call(host, "/note", mixed).is_err());
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"][0]["project"],
            project["project"]["id"]
        );
    })
}

#[test]
fn terminal_cannot_invoke_tools_or_mutate_jobs() {
    fixture(|host| {
        for route in [
            "/delete",
            "/jobs",
            "/file",
            "/unload",
            "/queue-chat",
            "/shell",
        ] {
            assert_eq!(
                call(host, route, json!({})),
                Err(Failure::Store(Error::Invalid))
            );
        }
        for data in [
            json!({"model":"ollama:fixture","question":"q","selection":{"mode":"agent"},"path":[]}),
            json!({"question":"q","model":"llama"}),
            json!({"question":"q","model":"http://example.test","path":[]}),
        ] {
            assert_eq!(
                call(host, "/send", data),
                Err(Failure::Store(Error::Invalid))
            );
        }
        fs::rename(
            host.reader.directory.join("kepos.sqlite"),
            host.reader.directory.join("replaced"),
        )
        .unwrap();
        assert_eq!(
            host.send(input("", &[]), &mut |_| true, |_, _, _| panic!()),
            Err(Failure::Store(Error::Unavailable))
        );
    })
}

#[test]
#[cfg(feature = "web-host")]
fn art_box_is_private_searchable_and_independent_of_chats() {
    fixture(|host| {
        let save = |index| call(host, "/art/save", json!(crate::art::card(42, index))).unwrap();
        let mut web = Host::attach(host.profile()).unwrap();
        web.terminal = false;
        let list = |data| call(&web, "/art/favorites", data);
        assert!(call(&web, "/art/save", json!(crate::art::card(42, 1))).is_err());
        assert_eq!(save(0)["duplicate"], false);
        assert_eq!(save(0)["duplicate"], true);
        save(1);
        let mut invalid = json!(crate::art::card(42, 2));
        invalid["body"] = "\u{1b}bad".into();
        assert!(call(host, "/art/save", invalid).is_err());
        let all = list(json!({"action":"list"})).unwrap();
        assert_eq!(all["items"].as_array().unwrap().len(), 2);
        let hit = list(json!({"action":"list","query":"эПИКУР","topic":"Философия"})).unwrap();
        assert_eq!(hit["items"].as_array().unwrap().len(), 1);
        assert_eq!(hit["items"][0]["card"], json!(crate::art::card(42, 0)));
        let id = &hit["items"][0]["id"];
        assert!(list(json!({"action":"remove","id":id,"confirm":false})).is_err());
        list(json!({"action":"remove","id":id,"confirm":true})).unwrap();
        assert_eq!(
            list(json!({"action":"list"})).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        for n in 0..43 {
            let mut card = crate::art::card(42, 0);
            card.title = format!("Тема {n}");
            call(host, "/art/save", json!(card)).unwrap();
        }
        let page = list(json!({"action":"list"})).unwrap();
        assert_eq!(page["more"], true);
        let next = list(json!({"action":"list","before":page["items"][39]["id"]})).unwrap();
        assert_eq!(next["items"].as_array().unwrap().len(), 4);
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
    });
}

#[test]
#[cfg(feature = "web-host")]
fn art_history_resumes_topics_without_favoriting_or_creating_chats() {
    fixture(|host| {
        let history = |data| call(host, "/art/history", data);
        let mut req: crate::art::live::Request = serde_json::from_value(json!({
            "seed":42,"model":"","index":99,"recent":["лишнее"],"topic":" Суворов "
        }))
        .unwrap();
        host.topic_context(&mut req).unwrap();
        assert_eq!(req.index, 0);
        let prompt = req.prompt().unwrap();
        let first = prompt.user.clone();
        let (card, _) = req
            .finish(
                prompt,
                &json!({"title":"Первая карточка","body":"Это пример первого текста для теста."})
                    .to_string(),
            )
            .unwrap();
        assert_eq!(card.topic, "Суворов");
        let show = json!({"action":"show","card":card});
        assert!(!host.art_already_shown(&card).unwrap());
        assert_eq!(history(show.clone()).unwrap()["added"], true);
        assert!(host.art_already_shown(&card).unwrap());
        let mut another = show.clone();
        another["card"]["title"] = "Другая карточка".into();
        assert_eq!(history(another.clone()).unwrap()["added"], false);
        another["card"]["body"] = "Это второй пример карточки для теста.".into();
        assert_eq!(history(another.clone()).unwrap()["index"], 1);
        another["card"]["topic"] = "Математика".into();
        assert_eq!(history(another).unwrap()["index"], 0);
        req.topic = Some("суворов".into());
        host.topic_context(&mut req).unwrap();
        assert_eq!(req.index, 2);
        assert_eq!(req.previous.len(), 2);
        assert_eq!(req.recent.len(), 2);
        assert_ne!(req.prompt().unwrap().user, first);
        let replay = history(json!({"action":"read","topic":"СУВОРОВ","index":0})).unwrap();
        assert_eq!(replay["count"], 2);
        assert_eq!(replay["card"], show["card"]);
        assert_eq!(
            history(json!({"action":"topics"})).unwrap()["topics"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert!(history(json!({"action":"read","topic":"Суворов","index":2})).is_err());
        let mut web = Host::attach(host.profile()).unwrap();
        web.terminal = false;
        assert!(call(&web, "/art/history", json!({"action":"topics"})).is_err());
        assert_eq!(
            call(&web, "/art/favorites", json!({"action":"list"})).unwrap()["items"],
            json!([])
        );
        assert_eq!(
            call(host, "/sessions", json!({})).unwrap()["chats"],
            json!([])
        );
        call(host, "/art/save", json!(card)).unwrap();
        assert_eq!(
            call(&web, "/art/favorites", json!({"action":"list"})).unwrap()["items"][0]["card"],
            json!(card)
        );
    });
}
