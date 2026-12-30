//! Step the real scheduler on isolated SQLite profiles without timing sleeps.
use super::*;
use crate::store::native::tests::{fixture, reply};

fn setup(host: &Host, test: impl FnOnce(&Queue, &mut Worker)) {
    recover(host).unwrap();
    let (wake, _rx) = mpsc::sync_channel(1);
    let queue = Queue {
        wake,
        live: Default::default(),
        epoch: uuid().unwrap(),
    };
    let mut worker = Worker {
        host: Host::open(host.profile()).unwrap(),
        epoch: queue.epoch.clone(),
        live: queue.live.clone(),
        run: |_, output, emit| output.receive(reply(), emit),
    };
    worker.host.projects = Some(generation::Projects::default());
    worker.host.files = host.files.clone();
    test(&queue, &mut worker)
}
fn request(group: &str, question: &str) -> Value {
    json!({"action":"submit","path":[],"group":group,"request":{
        "requestId":uuid().unwrap(),"question":question,"model":"ollama:fixture",
        "selection":{"mode":"chat"},"thinking":false,"id":"","branch":"root",
        "protocol":1,"power":"eco","replyLength":{"mode":"short","tokens":240}
    }})
}
fn handle(host: &Host, q: &Queue, data: Value) -> Result<Value, Failure> {
    q.handle(host, "/jobs", data, false)
}
fn rows(host: &Host) -> Vec<Record> {
    let guard = host.writer.begin().unwrap();
    read(guard.journal()).unwrap()
}
fn count(host: &Host) -> usize {
    let guard = host.writer.begin().unwrap();
    guard
        .journal()
        .query_row("SELECT count(*) FROM turns", [], |r| r.get(0))
        .unwrap()
}

#[test]
fn series_survives_client_exit_and_duplicate_admission_without_rebasing() {
    fixture(|host| {
        setup(host, |q, w| {
            let group = uuid().unwrap();
            let a = request(&group, "A");
            let b = request(&group, "B");
            let first = handle(host, q, a.clone()).unwrap();
            assert_eq!(handle(host, q, a.clone()).unwrap(), first);
            let mut changed = a.clone();
            changed["request"]["question"] = json!("changed");
            assert_eq!(handle(host, q, changed), Err(Error::Stale.into()));
            handle(host, q, b.clone()).unwrap();
            assert!(w.step().unwrap());
            let state = rows(host);
            assert_eq!(state[0].state, State::Completed);
            assert_eq!(state[1].id, state[0].id);
            assert_eq!(state[1].path, [state[0].turn.clone().unwrap()]);
            assert!(w.step().unwrap());
            assert_eq!(handle(host, q, b).unwrap()["job"]["state"], "completed");
            handle(host, q, request(&group, "C")).unwrap();
            w.step().unwrap();
            assert_eq!(count(host), 3);
            assert!(!w.step().unwrap());
            assert!(rows(host).iter().all(|r| r.state == State::Completed));
            let list = host
                .request(
                    br#"{"route":"/jobs","data":{"action":"list"}}"#,
                    |_| unreachable!(),
                )
                .unwrap();
            assert!(list["jobs"][0]["turn"].is_string());
            assert!(!list.to_string().contains("requestId"));
            let id = &a["request"]["requestId"];
            handle(host, q, json!({"action":"remove","requestId":id})).unwrap();
            assert!(handle(host, q, a).is_err());
            assert_eq!(count(host), 3);
        })
    })
}

#[test]
fn cancellation_after_last_delta_revokes_commit_and_pauses_followers() {
    fixture(|host| {
        setup(host, |q, w| {
            let group = uuid().unwrap();
            let a = request(&group, "one");
            let id = &a["request"]["requestId"];
            handle(host, q, a.clone()).unwrap();
            handle(host, q, request(&group, "two")).unwrap();
            let ticket = Ticket(w.take().unwrap().unwrap());
            let input = ticket.0.input().unwrap();
            let plan = input.plan().unwrap();
            let receipt = host.generate(
                input,
                plan,
                Some(&ticket),
                &mut |text| q.live.lock().unwrap().emit(text),
                |_, out, emit| {
                    out.receive(reply(), emit)?;
                    let events =
                        handle(host, q, json!({"action":"events","requestId":id,"after":0}))
                            .unwrap();
                    assert_eq!(events["events"][2]["text"], "答案");
                    assert_eq!(events["reset"], false);
                    assert!(
                        !serde_json::to_string(&rows(host)[0])
                            .unwrap()
                            .contains("答案")
                    );
                    let cancel = json!({"action":"cancel","requestId":id});
                    assert!(q.handle(host, "/jobs", cancel.clone(), true).is_err());
                    handle(host, q, cancel).unwrap();
                    Ok(())
                },
            );
            assert!(receipt.is_err());
            assert_eq!(count(host), 0);
            let state = rows(host);
            assert_eq!(state[0].state, State::Cancelled);
            assert_eq!(state[1].state, State::Paused);
            assert!(!w.step().unwrap());
        })
    })
}

#[test]
fn restart_requires_explicit_resume_in_order_and_rechecks_ancestry() {
    fixture(|host| {
        let group = uuid().unwrap();
        setup(host, |q, w| {
            for text in ["A", "B"] {
                handle(host, q, request(&group, text)).unwrap();
            }
            w.take().unwrap().unwrap();
        });
        setup(host, |q, w| {
            assert!(!w.step().unwrap());
            let state = rows(host);
            assert!(state.iter().all(|r| r.state == State::Paused));
            let resume = |i: usize, confirm: bool| {
                handle(
                    host,
                    q,
                    json!({"action":"resume","requestId":state[i].request_id,"confirm":confirm}),
                )
            };
            assert!(resume(1, true).is_err());
            assert!(resume(0, false).is_err());
            resume(0, true).unwrap();
            w.step().unwrap();
            resume(1, true).unwrap();
            w.step().unwrap();
            assert_eq!(count(host), 2);
            let fresh = rows(host);
            let mut stale = request(&group, "stale");
            stale.as_object_mut().unwrap().remove("group");
            stale["request"]["id"] = json!(fresh[1].id);
            assert_eq!(handle(host, q, stale), Err(Error::Stale.into()));
        });
    })
}

#[test]
fn private_transport_admits_only_explicit_text_and_preserves_receipts() {
    fixture(|host| {
        setup(host, |q, w| {
            let group = uuid().unwrap();
            for field in [
                "selection",
                "file",
                "target",
                "path",
                "allowMultiple",
                "project",
            ] {
                let mut req = request(&group, "bad");
                req["request"][field] = json!(true);
                assert!(handle(host, q, req).is_err(), "{field}");
            }
            let terminal = json!({"requestId":uuid().unwrap(),"question":"test","model":"llama","id":"","branch":"root",
            "thinking":false,"path":[],"replyLength":"short"});
            assert!(
                q.handle(host, "/queue-chat", terminal.clone(), false)
                    .is_err()
            );
            let ack = q
                .handle(host, "/queue-chat", terminal.clone(), true)
                .unwrap();
            assert_eq!(ack["state"], "queued");
            w.step().unwrap();
            assert_eq!(
                q.handle(host, "/queue-chat", terminal, true).unwrap()["state"],
                "completed"
            );
            assert_eq!(count(host), 1);
        })
    })
}

fn action(group: &str, question: &str) -> Value {
    let mut req = request(group, question);
    req["request"]["selection"] =
        json!({"mode":"agent","strategy":"repair","maxRepairs":1,"checkSeconds":1});
    req
}

fn revise(row: &Record, change: Value) -> Value {
    json!({"action":"revise","requestId":row.request_id,"seq":row.seq,"change":change})
}
fn swap(a: &Record, b: &Record) -> Value {
    revise(
        a,
        json!({"type":"swap","otherId":b.request_id,"otherSeq":b.seq}),
    )
}
#[test]
fn revisions_are_atomic_follow_the_worker_order_and_reject_stale_clients() {
    fixture(|host| {
        setup(host, |q, w| {
            let group = uuid().unwrap();
            for text in ["first", "second", "third"] {
                handle(host, q, request(&group, text)).unwrap();
            }
            let old = rows(host);
            assert!(handle(host, q, swap(&old[0], &old[2])).is_err());
            assert!(
                handle(
                    host,
                    q,
                    revise(&old[1], json!({"type":"edit","question":"  "}))
                )
                .is_err()
            );
            handle(
                host,
                q,
                revise(&old[1], json!({"type":"edit","question":" updated "})),
            )
            .unwrap();
            assert!(handle(host, q, swap(&old[0], &old[1])).is_err());
            let changed = rows(host);
            handle(host, q, swap(&changed[1], &changed[0])).unwrap();
            assert!(handle(host, q, revise(&old[0], json!({"type":"discard"}))).is_err());
            handle(host, q, revise(&old[2], json!({"type":"discard"}))).unwrap();
            let current = rows(host);
            assert_eq!(current.len(), 2);
            assert_eq!(current[0].request["question"], "updated");
            assert!(w.step().unwrap());
            let after = rows(host);
            assert_eq!(after[0].state, State::Completed);
            assert_eq!(after[1].path, [after[0].turn.clone().unwrap()]);
            assert!(handle(host, q, revise(&after[0], json!({"type":"discard"}))).is_err());
            let started = w.take().unwrap().unwrap();
            assert!(
                handle(
                    host,
                    q,
                    revise(&started, json!({"type":"edit","question":"late"}))
                )
                .is_err()
            );
        })
    })
}

#[test]
fn revisions_cannot_break_an_agent_file_chain() {
    fixture(|host| {
        setup(host, |q, _| {
            let group = uuid().unwrap();
            handle(host, q, action(&group, "Создай файл note.txt")).unwrap();
            handle(
                host,
                q,
                action(&group, "Исправь note.txt замени первое слово"),
            )
            .unwrap();
            let pair = rows(host);
            assert!(handle(host, q, swap(&pair[0], &pair[1])).is_err());
            assert!(handle(host, q, revise(&pair[0], json!({"type":"discard"}))).is_err());
            assert!(
                handle(
                    host,
                    q,
                    revise(
                        &pair[0],
                        json!({"type":"edit","question":"Создай файл other.txt"})
                    )
                )
                .is_err()
            );
            assert_eq!(rows(host)[0].seq, pair[0].seq);
        })
    })
}

fn script() -> generation::Runner {
    use crate::provider::{Event, Outcome, Reason, Response};
    use std::sync::atomic::{AtomicUsize, Ordering};
    static STEP: AtomicUsize = AtomicUsize::new(0);
    STEP.store(0, Ordering::SeqCst);
    |_, out, emit| {
        let text = match STEP.fetch_add(1, Ordering::SeqCst) {
            0 => json!({"tool":"create"}),
            1 => json!({"source":"first line"}),
            2 => json!({"tool":"edit"}),
            3 => json!({"action":"replace_exact","start":0,"end":0,"old":"first","new":"second"}),
            _ => panic!("unexpected repeat"),
        }
        .to_string();
        out.receive(
            Response::ProviderEvents {
                events: vec![Event::Text { text }],
                outcome: Some(Outcome::Done {
                    reason: Reason::Stop,
                    prompt: Some(80),
                    tokens: Some(10),
                }),
            },
            emit,
        )
    }
}

#[test]
fn queued_edits_bind_the_actual_output_and_receipt_then_continue_as_chat() {
    fixture(|host| {
        setup(host, |q, w| {
            let group = uuid().unwrap();
            let create = action(&group, "Создай файл note.txt");
            let edit = action(&group, "Исправь note.txt замени первое слово");
            let first = handle(host, q, create.clone()).unwrap();
            let second = handle(host, q, edit.clone()).unwrap();
            assert_eq!(second["job"]["dependsOn"], first["job"]["requestId"]);
            let text = request(&group, "Обсудим решение");
            handle(host, q, text).unwrap();
            let ordinary = w.run;
            w.run = script();
            assert!(w.step().unwrap());
            let state = rows(host);
            assert_eq!(state[0].state, State::Completed, "{:?}", state[0].message);
            assert!(
                handle(
                    host,
                    q,
                    json!({"action":"remove","requestId":state[0].request_id})
                )
                .is_err()
            );
            let path = host
                .reader
                .directory
                .join("files")
                .join(&state[0].id)
                .join("root/note.txt");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "first line");
            assert!(w.step().unwrap());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "second line");
            let result = handle(host, q, edit).unwrap();
            assert_eq!(result["job"]["execution"]["operation"], "edit");
            assert_eq!(result["job"]["mode"], "agent");
            w.run = ordinary;
            assert!(w.step().unwrap());
            assert_eq!(count(host), 3);
            assert!(rows(host).iter().all(|r| r.state == State::Completed));
            assert_eq!(
                handle(host, q, create).unwrap()["job"]["state"],
                "completed"
            );
            assert!(!w.step().unwrap());
            let extra = action(&group, "Исправь note.txt замени первое слово");
            handle(host, q, extra).unwrap();
            std::fs::write(&path, "external changes").unwrap();
            w.run = |_, out, emit| {
                use crate::provider::{Event, Outcome, Reason, Response};
                out.receive(
                    Response::ProviderEvents {
                        events: vec![Event::Text {
                            text: json!({"tool":"edit"}).to_string(),
                        }],
                        outcome: Some(Outcome::Done {
                            reason: Reason::Stop,
                            prompt: Some(80),
                            tokens: Some(10),
                        }),
                    },
                    emit,
                )
            };
            w.step().unwrap();
            assert_eq!(rows(host)[3].state, State::NeedsInput);
            assert_eq!(std::fs::read_to_string(path).unwrap(), "external changes");
        })
    })
}

#[test]
fn interrupted_agent_is_unknown_and_cannot_replay_or_lend_an_attachment() {
    fixture(|host| {
        let group = uuid().unwrap();
        setup(host, |q, w| {
            handle(host, q, action(&group, "Создай файл note.txt")).unwrap();
            handle(
                host,
                q,
                action(&group, "Исправь note.txt замени первое слово"),
            )
            .unwrap();
            w.take().unwrap().unwrap();
        });
        setup(host, |q, w| {
            let state = rows(host);
            assert_eq!(state[0].state, State::Unknown);
            assert_eq!(state[1].state, State::Paused);
            for row in state {
                assert!(
                    handle(
                        host,
                        q,
                        json!({"action":"resume","requestId":row.request_id,"confirm":true})
                    )
                    .is_err()
                );
            }
            assert!(!w.step().unwrap());
            assert_eq!(count(host), 0);
        })
    })
}
