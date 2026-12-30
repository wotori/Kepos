use super::super::{Projects, Reason};
use super::*;
use crate::store::native::{tests::fixture, uuid};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs;

thread_local! {static SCRIPT:RefCell<VecDeque<(Value,Reason)>>=const{RefCell::new(VecDeque::new())};}
thread_local! {static PROMPTS:RefCell<Vec<Value>>=const{RefCell::new(Vec::new())};}
fn provider(input: Input, out: &mut Output, emit: &mut Stream<'_>) -> Result<(), Failure> {
    let prompt = &input.context.messages.last().unwrap().content;
    PROMPTS.with(|p| {
        p.borrow_mut()
            .push(serde_json::from_str(prompt).unwrap_or_else(|_| json!(prompt)))
    });
    let (value, reason) =
        SCRIPT.with(|s| s.borrow_mut().pop_front().expect("unexpected inference"));
    if value == json!({"context":false}) {
        return Err(crate::local_http::Error::Context.into());
    }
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
    PROMPTS.with(|p| p.borrow_mut().clear());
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
fn sdk_check_needs_a_bound_project_and_save_needs_a_verified_test() {
    web(|host| {
        for q in [
            "Добавь новый тест и проверь что он проходит",
            "/test",
            "/save-test",
        ] {
            let events = turn(host, request(q), &[]);
            assert_eq!(
                events.last().unwrap()["execution"]["outcome"],
                "needs_input"
            );
        }
    })
}
#[test]
#[cfg(all(feature = "web-host", target_os = "macos"))]
fn sdk_test_runs_in_private_copy_and_publishes_once() {
    let Some(node) = check::node() else { return };
    if !std::process::Command::new(node)
        .args(["--permission", "--version"])
        .env_clear()
        .output()
        .is_ok_and(|o| o.status.success())
    {
        return;
    }
    let dir = tempfile::Builder::new()
        .prefix("kepos-sdk-fixture-")
        .tempdir_in(std::env::home_dir().unwrap())
        .unwrap();
    let root = dir.path();
    for folder in [
        "tests",
        "src",
        "node_modules/typescript/bin",
        "node_modules/mocha/bin",
    ] {
        fs::create_dir_all(root.join(folder)).unwrap();
    }
    fs::write(root.join("package.json"), "{}").unwrap();
    fs::write(
        root.join("src/index.ts"),
        "export function twice(n: number) { return n * 2 }",
    )
    .unwrap();
    // Fixture adapters exercise the host protocol without installing packages.
    fs::write(
        root.join("node_modules/typescript/bin/tsc"),
        r#"
        const text = require("node:fs").readFileSync(process.argv.at(-1), "utf8")
        if (!process.argv.includes("--noEmit") || !text.includes("subject(3), 6")) process.exit(1)
    "#,
    )
    .unwrap();
    let mocha = root.join("node_modules/mocha/bin/_mocha");
    fs::write(&mocha, r#"
        if (!process.argv.includes("--no-config") || !process.argv.includes("--no-package")) process.exit(1)
        console.log(JSON.stringify({stats:{tests:1,passes:1,pending:0,failures:0},passes:[{title:"twice"}]}))
    "#).unwrap();
    let file = root.join("tests/kepos-sdk.test.ts");
    let question = format!("/test {}", root.display());
    let draft = json!({"title":"twice","function":"twice","args":"[3]","expected":"6"});
    web(|host| {
        let run = turn(host, request(&question), std::slice::from_ref(&draft));
        let receipt = run.last().unwrap();
        assert_eq!(receipt["execution"]["check"], "passed", "{run:?}");
        assert!(!file.exists());
        let mut save = request("/save-test");
        save["id"] = receipt["id"].clone();
        save["path"] = json!([receipt["turn"]]);
        let saved = turn(host, save.clone(), &[]);
        let result = saved.last().unwrap();
        assert_eq!(result["execution"]["check"], "passed");
        assert!(fs::read_to_string(&file).unwrap().contains("subject(3), 6"));
        save["requestId"] = json!(uuid().unwrap());
        save["path"] = json!([receipt["turn"], result["turn"]]);
        let again = turn(host, save, &[]);
        assert_eq!(again.last().unwrap()["execution"]["outcome"], "needs_input");
        fs::write(&mocha, "process.exit(1)").unwrap();
        let failed = turn(host, request(&question), &[draft]);
        assert_eq!(failed.last().unwrap()["execution"]["check"], "failed");
        assert_eq!(fs::read_dir(root.join("tests")).unwrap().count(), 1);
    });
}
#[test]
fn retry_is_live_only_and_cannot_raise_the_launch_ceiling() {
    web(|host| {
        let mut req = request("Создай файл example.py на Python без запуска");
        req["selection"]["strategy"] = json!("once");
        let first = turn(
            host,
            req,
            &[json!({"tool":"create"}), json!({"source":"bad("})],
        );
        let receipt = first.last().unwrap();
        assert_eq!(receipt["execution"]["outcome"], "failed");
        let mut repeat = request("Попробуй ещё раз");
        repeat["id"] = receipt["id"].clone();
        repeat["path"] = json!([receipt["turn"]]);
        let mut other = Host::open(host.profile()).unwrap();
        other.projects = Some(Projects::default());
        other.terminal = false;
        let expired = turn(&other, repeat.clone(), &[]);
        assert_eq!(
            expired.last().unwrap()["execution"]["outcome"],
            "needs_input"
        );
        let next = turn(
            host,
            {
                let mut fresh = request("Создай файл example.py на Python без запуска");
                fresh["selection"]["strategy"] = json!("once");
                fresh
            },
            &[json!({"tool":"create"}), json!({"source":"bad("})],
        );
        let receipt = next.last().unwrap();
        repeat["id"] = receipt["id"].clone();
        repeat["path"] = json!([receipt["turn"]]);
        repeat["requestId"] = json!(uuid().unwrap());
        let events = turn(
            host,
            repeat,
            &[json!({"tool":"create"}), json!({"source":"print(42)"})],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["check"],
            "skipped",
            "{events:?}"
        );
        PROMPTS.with(|p| {
            assert_eq!(
                p.borrow()[1]["request"],
                "Создай файл example.py на Python без запуска"
            )
        });
        let file = host
            .reader
            .directory
            .join("files")
            .join(receipt["id"].as_str().unwrap())
            .join("root/example.py");
        assert_eq!(fs::read_to_string(file).unwrap(), "print(42)");
    });
}
#[test]
fn traceback_picker_requires_exact_owner_choice_and_unchanged_file() {
    web(|host| {
        let home = host.reader.directory.join("temporary-home");
        fs::create_dir(&home).unwrap();
        let name = format!("kepos-test-{}.py", uuid().unwrap());
        let path = home.join(&name);
        fs::write(&path, "print('private-data')").unwrap();
        let trace = format!(
            "python3 ~/{name}\nTraceback (most recent call last):\n  File \"/Users/demo/{name}\", line 7, in main\n    self.check()\nTypeError: check() takes 0 positional arguments but 1 was given\n\nисправь ошибку"
        );
        let events = turn(host, request(&trace), &[json!({"tool":"edit"})]);
        let result = events.last().unwrap();
        assert_eq!(result["execution"]["outcome"], "needs_input");
        let scope = Scope::new(result["id"].as_str().unwrap(), "root").unwrap();
        let key = result["turn"].as_str().unwrap();
        assert!(
            host.choose_program(scope.clone(), "missing", &home, &|| true, |_| panic!())
                .is_err()
        );
        assert!(
            host.choose_program(scope.clone(), key, &home, &|| true, |_| Ok(
                home.join("other.py")
            ))
            .is_err()
        );
        assert!(
            host.choose_program(scope.clone(), key, &home, &|| true, |actual| {
                fs::rename(actual, home.join("old.py")).unwrap();
                fs::write(actual, "print('private-data')").unwrap();
                Ok(actual.into())
            })
            .is_err()
        );
        assert_eq!(host.list_files(&scope).unwrap()["names"], json!([]));
        let selected = host
            .choose_program(scope.clone(), key, &home, &|| true, |actual| {
                assert_eq!(actual, path);
                Ok(actual.into())
            })
            .unwrap();
        assert_eq!(selected["file"]["managed"], true);
        assert!(selected["file"]["source"].is_null());
        assert!(!selected.to_string().contains("private-data"));
        assert_eq!(
            host.list_files(&scope).unwrap()["names"],
            json!([format!("~/{name}")])
        );
    });
}
#[test]
fn specialists_veto_before_publication_and_share_the_edit_budget() {
    fn reviewer(input: Input, out: &mut Output, emit: &mut Stream<'_>) -> Result<(), Failure> {
        let schema = input.schema.as_ref().unwrap();
        if schema["properties"].get("verdict").is_none() {
            return provider(input, out, emit);
        }
        assert_eq!(input.context.messages.len(), 1);
        assert_eq!(
            input.plan.limit,
            Some(if input.plan.power == crate::chat::Power::Eco {
                64
            } else {
                96
            })
        );
        let payload: Value = serde_json::from_str(&input.context.messages[0].content).unwrap();
        assert!(payload.get("source").is_none());
        assert!(payload.get("changes").is_some());
        let regression = schema["properties"]["verdict"]["enum"][1] == "syntax";
        let verdict = if regression && payload["changes"][0]["after"] == "answer = 41" {
            "regression"
        } else {
            "ok"
        };
        out.push(json!({"verdict":verdict}).to_string(), emit)?;
        out.tokens = Some(5);
        out.reason = Some(Reason::Stop);
        out.complete = true;
        Ok(())
    }
    for (power, parallel) in [("standard", true), ("eco", false)] {
        fixture(|profile| {
            let mut host = Host::open(profile.profile()).unwrap();
            host.projects = Some(Projects::default());
            host.terminal = false;
            host.editor.review = Some("parallel");
            let started = turn(
                &host,
                request("Создай файл example.py без запуска"),
                &[json!({"tool":"create"}), json!({"source":"answer = 40\n"})],
            );
            let saved = started.last().unwrap();
            let mut req = request("Исправь example.py замени число на 42 без запуска");
            req["id"] = saved["id"].clone();
            req["path"] = json!([saved["turn"]]);
            req["power"] = json!(power);
            SCRIPT.with(|s| {
                *s.borrow_mut() = VecDeque::from([
                    (json!({"tool":"edit"}), Reason::Stop),
                    (
                        json!({"action":"replace_exact","start":0,"end":0,"old":"40","new":"41"}),
                        Reason::Stop,
                    ),
                    (
                        json!({"action":"replace_exact","start":0,"end":0,"old":"41","new":"42"}),
                        Reason::Stop,
                    ),
                ])
            });
            let mut events = vec![];
            host.project_turn(
                req,
                &mut |e| {
                    events.push(e);
                    true
                },
                reviewer,
            )
            .unwrap();
            let response = events.last().unwrap();
            assert_eq!(response["execution"]["outcome"], "completed", "{events:?}");
            assert_eq!(response["energy"]["tokens"], 56);
            assert_eq!(json!(events).to_string().contains("параллельно"), parallel);
            let file = host
                .reader
                .directory
                .join("files")
                .join(saved["id"].as_str().unwrap())
                .join("root/example.py");
            assert_eq!(fs::read_to_string(file).unwrap(), "answer = 42\n");
        })
    }
}
#[test]
fn owner_pack_is_frozen_and_a_repair_keeps_the_previous_failed_revision() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    fixture(|owner| {
        let mut host = Host::open(owner.profile()).unwrap();
        host.terminal = false;
        host.projects = Some(Projects::default());
        let pack = host.reader.directory.join("readers.json");
        fs::write(&pack, include_str!("../../../../../packs/code.json")).unwrap();
        fs::set_permissions(&pack, fs::Permissions::from_mode(0o600)).unwrap();
        host.editor = EditorConfig::load(&pack).unwrap();
        let alias = pack.with_extension("alias");
        symlink(&pack, &alias).unwrap();
        assert!(EditorConfig::load(&alias).is_err());
        fs::set_permissions(&pack, fs::Permissions::from_mode(0o622)).unwrap();
        assert!(EditorConfig::load(&pack).is_err());
        fs::write(&pack, "{}").unwrap();
        assert!(
            host.editor
                .ids
                .iter()
                .any(|id| id == "read_python_definition")
        );
        let source = format!("{}def cost():\n    return 40\n", "# filler\n".repeat(220));
        let initial = turn(
            &host,
            request("Создай файл example.py без запуска"),
            &[json!({"tool":"create"}), json!({"source":source})],
        );
        let saved = initial.last().unwrap();
        let mut req = request("Исправь example.py измени функцию cost без запуска");
        req["id"] = saved["id"].clone();
        req["path"] = json!([saved["turn"]]);
        req["selection"]["editProfile"] = json!("memory-v1");
        let events = turn(
            &host,
            req,
            &[
                json!({"tool":"edit"}),
                json!({"action":"replace_exact","start":0,"end":0,"old":"return 40","new":"return ("}),
                json!({"action":"replace_exact","start":0,"end":0,"old":"return (","new":"return 42"}),
            ],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["outcome"],
            "completed",
            "{events:?}"
        );
        PROMPTS.with(|p| {
            let calls = p.borrow();
            assert!(calls[1]["window"]["start"].as_u64().unwrap() > 200);
            assert_eq!(calls[2]["memory"]["failedRevision"], 1);
            assert_eq!(calls[2]["memory"]["repairsLeft"], 0);
        });
    });
}
#[test]
fn memory_and_plan_keep_one_session_until_all_changes_are_supported() {
    web(|host| {
        let create = turn(
            host,
            request("Создай файл example.py без запуска"),
            &[
                json!({"tool":"create"}),
                json!({"source":"x = 1\n# private\ny = 2\n"}),
            ],
        );
        let saved = create.last().unwrap();
        let mut req =
            request("Исправь example.py замени x = 1 на x = 4 и y = 2 на y = 5 без запуска");
        req["id"] = saved["id"].clone();
        req["path"] = json!([saved["turn"]]);
        req["selection"]["editProfile"] = json!("memory-v1");
        let change = |old: &str, new: &str| json!({"action":"replace_exact","start":0,"end":0,"old":old,"new":new});
        let events = turn(
            host,
            req,
            &[
                json!({"tool":"edit"}),
                json!({"targets":[{"old":"x = 1","new":"x = 4"},{"old":"y = 2","new":"y = 5"}]}),
                change("x = 1", "x = 4"),
                json!({"context":false}),
                change("y = 2", "y = 5"),
            ],
        );
        let result = events.last().unwrap();
        assert_eq!(result["execution"]["outcome"], "completed", "{events:?}");
        PROMPTS.with(|p| {
            let calls = p.borrow();
            assert!(!calls[1].to_string().contains("private"));
            assert_eq!(calls[3]["pending"].as_array().unwrap().len(), 1);
            assert_eq!(calls[3]["memory"]["recent"][0]["old"], "x = 1");
            assert!(calls[4]["memory"].get("recent").is_none());
            assert_eq!(calls[4]["memory"]["changedAtByRevision"], json!([1]));
        });
        let mut req =
            request("Исправь example.py увеличь первое число и измени второе число без запуска");
        req["id"] = saved["id"].clone();
        req["path"] = json!([saved["turn"], result["turn"]]);
        req["selection"]["editProfile"] = json!("plan-v1");
        let events = turn(
            host,
            req,
            &[
                json!({"tool":"edit"}),
                json!({"goals":[{"quote":"увеличь первое число","symbol":""},{"quote":"измени второе число","symbol":""}]}),
                change("x = 4", "x = 7"),
                json!({"goal_1":1,"goal_2":0}),
                change("y = 5", "y = 8"),
                json!({"goal_1":1,"goal_2":2}),
            ],
        );
        assert_eq!(
            events.last().unwrap()["execution"]["outcome"],
            "completed",
            "{events:?}"
        );
        PROMPTS.with(|p| assert_eq!(p.borrow()[4]["pendingGoals"], json!([2])));
        let file = host
            .reader
            .directory
            .join("files")
            .join(saved["id"].as_str().unwrap())
            .join("root/example.py");
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            "x = 7\n# private\ny = 8\n"
        );
        assert!(
            !json!(events).to_string().contains("# private"),
            "{events:?}"
        );
    });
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
        let rejected = set_action(
            host,
            prepare(plan()),
            &[bad.clone(), json!({"source":"body {}"}), bad],
        )
        .unwrap();
        assert!(rejected["error"].as_str().unwrap().contains("повторила"));
        assert!(rejected.get("token").is_none());
        assert!(!rejected.to_string().contains("href"));
        let p = plan();
        let result = host.file_set(prepare(p.clone()), || false, provider);
        assert!(matches!(result, Err(Failure::Disconnected)));
        assert!(set_action(host, prepare(p), &[]).is_err());
        assert!(!host.reader.directory.join("files").exists());
    })
}
