//! Foreground project inspection is a separate capability of the authenticated
//! local web owner. It shares the chat model slot, path checks and SQLite commit.
//! There is no tool loop over the resulting text and no automatic replay.
use super::{Error, Failure, Host, Runner, Send};
use crate::project::{self, Binding, Review};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
};

const HELP: &str = "В автономном режиме доступен обзор проекта. Напишите «Изучи проект ~/git/my-app». Для создания и правки файлов откройте make kepos.";

#[derive(Default)]
struct State {
    requests: VecDeque<String>,
    roots: HashMap<(String, String), (String, Binding)>,
}
#[derive(Clone, Default)]
pub(in crate::store::native) struct Projects(Arc<Mutex<State>>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Selection {
    mode: String,
    strategy: String,
    max_repairs: u8,
    check_seconds: u8,
}

impl Host {
    pub(in crate::store::native) fn project_turn(
        &self,
        mut data: Value,
        emit: &mut dyn FnMut(Value) -> bool,
        run: Runner,
    ) -> Result<Value, Failure> {
        let projects = self.projects.as_ref().ok_or(Error::Invalid)?;
        let map = data.as_object_mut().ok_or(Error::Invalid)?;
        let selection: Selection =
            serde_json::from_value(map.remove("selection").ok_or(Error::Invalid)?)
                .map_err(|_| Error::Invalid)?;
        let request = map
            .remove("requestId")
            .and_then(|v| v.as_str().map(String::from))
            .ok_or(Error::Invalid)?;
        if selection.mode != "agent"
            || !matches!(selection.strategy.as_str(), "once" | "repair")
            || !(1..=5).contains(&selection.max_repairs)
            || !matches!(selection.check_seconds, 1 | 2 | 3 | 5)
            || map.remove("protocol") != Some(json!(1))
            || map.remove("thinking").and_then(|v| v.as_bool()).is_none()
            || map.contains_key("replyThinking")
            || !map.contains_key("branch")
            || !map.contains_key("id")
            || request.len() != 36
            || !request.bytes().enumerate().all(|(i, c)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    c == b'-'
                } else {
                    c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
                }
            })
        {
            return Err(Error::Invalid.into());
        }
        let input: Send = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let key = (input.id.clone(), input.branch.clone());
        let question = input.question.clone();
        let path = input.path.clone();
        let mut seq = 0;
        let mut write = |mut event: Value| {
            seq += 1;
            event["type"] = json!(if event.get("id").is_some() {
                "result"
            } else if event.get("stage").is_some() {
                "stage"
            } else if event.get("error").is_some() {
                "error"
            } else {
                "delta"
            });
            event["seq"] = json!(seq);
            event["requestId"] = json!(request);
            emit(event)
        };
        let mut binding = None;
        let mut started = false;
        let plan = input.plan()?;
        let _slot = self.acquire_slot()?;
        let result = self.generate(input, plan, None, &mut write, |mut input, output, write| {
            // The caller has already checked the complete path against SQLite.
            let prior = {
                let mut state = projects.0.lock().map_err(|_| Error::Unavailable)?;
                if state.requests.contains(&request) {
                    return Err(Error::Stale.into());
                }
                if state.requests.len() >= 128 {
                    state.requests.pop_front();
                }
                state.requests.push_back(request.clone());
                state
                    .roots
                    .get(&key)
                    .filter(|(at, _)| path.contains(at))
                    .map(|(_, root)| root.clone())
            };
            let home = std::env::home_dir().ok_or(Error::Unavailable)?;
            let review = project::inspect(&home, &question, prior.as_ref());
            let text = match review {
                Review::Ready {
                    binding: grant,
                    system,
                    text,
                    prompt,
                } => {
                    binding = Some(grant);
                    if let Some(content) = prompt {
                        let stage = json!({"stage":"Изучаю структуру и код проекта…"});
                        if !write(stage) {
                            return Err(Failure::Disconnected);
                        }
                        started = true;
                        input.plan.system = system.to_owned();
                        input.context.memory = None;
                        input.context.messages = vec![crate::chat::Message {
                            role: crate::chat::Role::User,
                            content,
                            images: None,
                        }];
                        input.start = 0;
                        run(input, output, write)?;
                        if !output.complete {
                            return Err(Failure::Disconnected);
                        }
                        format!("\n\n{text}")
                    } else {
                        text
                    }
                }
                Review::Clarify { text } => text.to_owned(),
                Review::Other => HELP.to_owned(),
            };
            if output.units + text.encode_utf16().count() <= 64000 {
                output.push(text, write)?;
            }
            output.complete = true;
            let outcome = if binding.is_some() {
                "completed"
            } else {
                "needs_input"
            };
            output.execution = Some(json!({
                "mode": "agent", "operation": "inspect", "outcome": outcome
            }));
            Ok(())
        });
        let mut receipt = match result {
            Ok(saved) => saved,
            Err(error) if !started || error == Failure::Disconnected => return Err(error),
            Err(_) => {
                write(
                    json!({"error":"Не удалось получить обзор проекта. Проверьте модель и историю перед повтором."}),
                );
                return Ok(json!({}));
            }
        };
        receipt["branch"] = json!(key.1);
        {
            let mut state = projects.0.lock().map_err(|_| Error::Unavailable)?;
            if let Some(grant) = binding {
                if state.roots.len() >= 64
                    && let Some(old) = state.roots.keys().next().cloned()
                {
                    state.roots.remove(&old);
                }
                state.roots.insert(
                    (receipt["id"].as_str().ok_or(Error::Invalid)?.into(), key.1),
                    (
                        receipt["turn"].as_str().ok_or(Error::Invalid)?.into(),
                        grant,
                    ),
                );
            } else {
                state.roots.remove(&key);
            }
        }
        if !write(receipt) {
            return Err(Failure::Disconnected);
        }
        Ok(json!({}))
    }
}
