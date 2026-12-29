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
fn private_keyboard_probe_repairs_a_static_frame_and_checks_self() {
    use workflow::CheckResult::*;
    if !game::available() {
        return;
    }
    let source = r#"import curses, os
def play(screen):
    assert os.get_terminal_size() == (100,32)
    screen.addstr(3,4,"private-frame @.")
    screen.refresh()
    assert screen.getch()==ord("d")
    screen.addstr(3,4,"private-frame .@")
    screen.refresh()
    assert screen.getch()==ord("q")
curses.wrapper(play)
"#;
    let broken = source.replace(".@", "@.");
    web(|host| {
        let events = turn(
            host,
            request("Создай и запусти файл demo.py на Python, игру в терминале"),
            &[
                json!({"tool":"create"}),
                json!({"source":broken}),
                json!({"source":source}),
            ],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["check"],
            "passed",
            "{events:?}"
        );
        let stream = json!(events).to_string();
        assert!(stream.contains("После D кадр изменился"), "{stream}");
        assert!(!stream.contains("private-frame"));
    });
    let issue =
        "class Game:\n    def clear_lines(): pass\n    def freeze(self): self.clear_lines()";
    let bad = check::run("demo.py", issue, 2, false, false, Some("clear_lines"));
    assert!(matches!(bad.result, Failed), "{:?}", bad.result);
    let fixed = issue.replace("def clear_lines()", "def clear_lines(self)");
    assert!(matches!(
        check::run("demo.py", &fixed, 2, false, false, Some("clear_lines")).result,
        Passed
    ));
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
        false,
        None,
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

fn set_action(host: &Host, action: Value, script: &[Value]) -> Result<Value, Failure> {
    SCRIPT.with(|s| *s.borrow_mut() = script.iter().map(|v| (v.clone(), Reason::Stop)).collect());
    let result = host.file_set(action, || true, provider);
    assert!(SCRIPT.with(|s| s.borrow().is_empty()), "{result:?}");
    result
}
#[test]
fn review_set_checks_repairs_and_commits_only_after_second_confirmation() {
    web(|host| {
        let names = json!(["main.py", "maths.py"]);
        let plan = set_action(
            host,
            json!({"action":"plan","request":request("Сделай проект на Python")}),
            &[json!({"names":names})],
        )
        .unwrap();
        assert_eq!(plan["names"], names);
        let token = &plan["token"];
        let bad = json!({"action":"prepare","token":token,"names":names,"confirm":false});
        assert!(set_action(host, bad, &[]).is_err());
        let approved = json!({"action":"prepare","token":token,"names":names,"confirm":true});
        let script = [
            json!({"source":"import missing_local_dependency\n"}),
            json!({"source":"answer = 42\n"}),
            json!({"source":"from maths import answer\nraise Exception('never execute')\n"}),
        ];
        let review = set_action(host, approved.clone(), &script).unwrap();
        assert_ne!(plan["token"], review["token"]);
        assert_eq!(review["usage"]["repairs"], 1);
        assert_eq!(review["usage"]["calls"], 4);
        assert_eq!(review["preview"]["files"][0]["after"], script[2]["source"]);
        assert_eq!(review["preview"]["files"][1]["after"], script[1]["source"]);
        assert!(set_action(host, approved, &[]).is_err());
        let publish = json!({"action":"publish","token":review["token"],"confirm":true});
        assert!(
            set_action(
                host,
                json!({"action":"publish","token":review["token"],"confirm":false}),
                &[]
            )
            .is_err()
        );
        assert!(!host.reader.directory.join("files").exists());
        let saved = set_action(host, publish.clone(), &[]).unwrap();
        assert_eq!(saved["execution"]["operation"], "files");
        assert!(saved.get("activeFile").is_none());
        assert!(set_action(host, publish, &[]).is_err());
        let dir = host
            .reader
            .directory
            .join("files")
            .join(saved["id"].as_str().unwrap())
            .join("root");
        assert_eq!(
            fs::read_to_string(dir.join("main.py")).unwrap(),
            script[2]["source"]
        );
        assert_eq!(
            fs::read_to_string(dir.join("maths.py")).unwrap(),
            script[1]["source"]
        );
        let mut req = request("Обнови оба файла");
        req["id"] = saved["id"].clone();
        req["path"] = json!([saved["turn"]]);
        let next = set_action(
            host,
            json!({"action":"plan","request":req,"names":names}),
            &[],
        )
        .unwrap();
        let change = set_action(
            host,
            json!({"action":"prepare","token":next["token"],"names":names,"confirm":true}),
            &[
                json!({"source":"import maths"}),
                json!({"source":"answer=45"}),
            ],
        )
        .unwrap();
        assert_eq!(change["preview"]["files"][1]["before"], script[1]["source"]);
        fs::write(dir.join("maths.py"), "answer=100").unwrap();
        let stale = json!({"action":"publish","token":change["token"],"confirm":true});
        assert!(matches!(
            set_action(host, stale, &[]),
            Err(Failure::Store(Error::Stale))
        ));
        assert_eq!(
            fs::read_to_string(dir.join("main.py")).unwrap(),
            script[2]["source"]
        );
        assert_eq!(
            fs::read_to_string(dir.join("maths.py")).unwrap(),
            "answer=100"
        );
    })
}
#[test]
fn review_set_discard_repeated_config_and_unsafe_names_never_publish() {
    web(|host| {
        let names = json!(["index.html", "a.css"]);
        for invalid in [
            json!(["A.py", "a.py"]),
            json!(["../hack.py", "a.py"]),
            json!(["~/test.py", "a.py"]),
            json!(["only.txt"]),
        ] {
            assert!(
                set_action(
                    host,
                    json!({"action":"plan","request":request("Сайт"),"names":invalid}),
                    &[]
                )
                .is_err()
            );
        }
        let plan = || {
            set_action(
                host,
                json!({"action":"plan","request":request("Сайт"),"names":names}),
                &[],
            )
            .unwrap()
        };
        let prepare =
            |p: Value| json!({"action":"prepare","token":p["token"],"names":names,"confirm":true});
        let p = plan();
        set_action(host, json!({"action":"discard","token":p["token"]}), &[]).unwrap();
        assert!(set_action(host, prepare(p), &[]).is_err());
        let bad = json!({"source":"<link href='b.css'>"});
        assert!(
            set_action(
                host,
                prepare(plan()),
                &[bad.clone(), json!({"source":"body {}"}), bad]
            )
            .is_err()
        );
        let p = plan();
        let result = host.file_set(prepare(p.clone()), || false, provider);
        assert!(matches!(result, Err(Failure::Disconnected)));
        assert!(set_action(host, prepare(p), &[]).is_err());
        assert!(!host.reader.directory.join("files").exists());
    })
}
