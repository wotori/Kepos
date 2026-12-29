use super::super::{Projects, Reason};
use super::*;
use crate::store::native::{tests::fixture, uuid};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs;

thread_local! {static SCRIPT:RefCell<VecDeque<(Value,Reason)>>=const{RefCell::new(VecDeque::new())};}
fn provider(input: Input, out: &mut Output, emit: &mut Stream<'_>) -> Result<(), Failure> {
    let (value, reason) =
        SCRIPT.with(|s| s.borrow_mut().pop_front().expect("unexpected inference"));
    let schema = input.schema.as_ref().unwrap();
    let raw = if let Some(part) = value.as_str() {
        part.to_owned()
    } else {
        assert!(
            schema["properties"]
                .get(value.as_object().unwrap().keys().next().unwrap())
                .is_some(),
            "{schema:?}"
        );
        value.to_string()
    };
    out.push(raw, emit)?;
    out.reason = Some(reason);
    out.tokens = Some(12);
    if reason == Reason::Length {
        return Err(crate::local_http::Error::Generation.into());
    }
    out.complete = true;
    Ok(())
}
fn web(test: impl FnOnce(&Host)) {
    fixture(|owner| {
        let mut host = Host::open(owner.profile()).unwrap();
        host.projects = Some(Projects::default());
        host.terminal = false;
        test(&host)
    })
}
fn request(question: &str) -> Value {
    json!({"question":question,"model":"ollama:fixture","id":"","path":[],"branch":"root",
        "requestId":uuid().unwrap(),"protocol":1,"thinking":false,
        "selection":{"mode":"agent","strategy":"repair","maxRepairs":1,"checkSeconds":2}})
}
fn turn(host: &Host, req: Value, script: &[Value]) -> Vec<Value> {
    SCRIPT.with(|s| {
        *s.borrow_mut() = script
            .iter()
            .map(|v| {
                (
                    v.clone(),
                    if v.is_string() {
                        Reason::Length
                    } else {
                        Reason::Stop
                    },
                )
            })
            .collect()
    });
    let mut events = vec![];
    host.project_turn(
        req,
        &mut |e| {
            events.push(e);
            true
        },
        provider,
    )
    .unwrap();
    assert!(SCRIPT.with(|s| s.borrow().is_empty()), "{events:?}");
    assert_eq!(events.last().unwrap()["type"], "result", "{events:?}");
    events
}
#[test]
fn segmented_draft_edit_replay_and_stale_receipt() {
    web(|host| {
        let req = request("Создай файл example.py на Python без запуска");
        let events = turn(
            host,
            req.clone(),
            &[
                json!({"tool":"create"}),
                json!(r#"{"source":"x = 1\nprint("#),
                json!({"source":"print(x)\n"}),
            ],
        );
        assert!(!json!(events).to_string().contains("print("));
        let result = events.last().unwrap();
        assert_eq!(result["execution"]["outcome"], "completed", "{events:?}");
        let id = result["id"].as_str().unwrap();
        let file = host
            .reader
            .directory
            .join("files")
            .join(id)
            .join("root/example.py");
        assert_eq!(fs::read_to_string(&file).unwrap(), "x = 1\nprint(x)\n");
        assert!(
            result["activeFile"]["command"]
                .as_str()
                .unwrap()
                .contains(id)
        );
        let replay = turn(host, req, &[]);
        assert_eq!(result["turn"], replay.last().unwrap()["turn"]);
        let resume = json!({"id":id,"branch":"root","fileTurn":result["turn"]});
        assert_eq!(
            host.reopen_file(resume.clone()).unwrap()["activeFile"],
            result["activeFile"]
        );
        let mut edit = request("Исправь example.py замени единицу на двойку без запуска");
        edit["id"] = json!(id);
        edit["path"] = json!([result["turn"]]);
        edit["selection"]["target"] =
            json!({"name":"example.py","version":result["activeFile"]["version"]});
        let events = turn(
            host,
            edit,
            &[
                json!({"tool":"edit"}),
                json!({"action":"replace_exact","start":0,"end":0,"old":"x = 1","new":"x = 2"}),
            ],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["outcome"],
            "completed",
            "{events:?}"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "x = 2\nprint(x)\n");
        assert!(host.reopen_file(resume.clone()).unwrap()["activeFile"].is_null());
        let target = json!({"id":id,"branch":"root","fileTurn":events.last().unwrap()["turn"]});
        fs::write(file, "changed by user").unwrap();
        assert!(host.reopen_file(target).unwrap()["activeFile"].is_null());
    })
}
#[test]
fn rejects_tool_escalation_partial_drafts_and_disconnect_before_publish() {
    web(|host| {
        for vote in [
            json!({"tool":"edit"}),
            json!({"tool":"create","name":"wrong.py"}),
        ] {
            let events = turn(host, request("Создай файл item.py"), &[vote]);
            assert_eq!(
                events.last().unwrap()["execution"]["outcome"],
                "needs_input"
            );
        }
        let mut req = request("Создай файл fail.py");
        req["selection"]["strategy"] = json!("once");
        let events = turn(
            host,
            req,
            &[
                json!({"tool":"create"}),
                json!(r#"{"source":"x = 2\nprint("#),
            ],
        );
        assert_eq!(events.last().unwrap()["execution"]["outcome"], "failed");
        let req = request("Создай файл no.txt");
        SCRIPT.with(|s| {
            *s.borrow_mut() = VecDeque::from([
                (json!({"tool":"create"}), Reason::Stop),
                (json!({"source":"ok"}), Reason::Stop),
            ])
        });
        assert_eq!(
            host.project_turn(
                req.clone(),
                &mut |e| e["stage"] != "Сохраняю файл…",
                provider
            ),
            Err(Failure::Disconnected)
        );
        assert!(host.project_turn(req, &mut |_| true, provider).is_err());
        assert!(!host.reader.directory.join("files").exists());
    })
}
#[test]
#[cfg(target_os = "macos")]
fn sandbox_isolates_writes_compares_exact_output_and_repairs_once() {
    use workflow::CheckResult::*;
    let result = check::run(
        "test.py",
        "open('outside.txt','w').write('unsafe')",
        2,
        true,
    );
    assert!(matches!(result.result, Failed), "{:?}", result.result);
    assert!(check::validate("test.py", Some("print(")).detail.is_some());
    web(|host| {
        let events = turn(
            host,
            request("Создай и запусти файл test.py на Python\nОжидаемый вывод: 42"),
            &[
                json!({"tool":"create"}),
                json!({"source":"print(41)"}),
                json!({"source":"print(42)"}),
            ],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["check"],
            "passed",
            "{events:?}"
        );
        assert_eq!(events.last().unwrap()["energy"]["tokens"], 36);
    })
}
