//! Foreground project inspection is a separate capability of the authenticated
//! local web owner. It shares the chat model slot, path checks and SQLite commit.
//! There is no tool loop over the resulting text and no automatic replay.
use super::{Error, Failure, Host, Runner, Send};
use crate::{
    chat::{Message, Role, Thinking},
    project::{self, Binding, Context, Review},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

const HELP: &str =
    "Для создания, правки и запуска файлов используйте полную локальную версию (make kepos).";

fn choose(
    input: &super::Input,
    system: &str,
    prompt: String,
    schema: Value,
    run: Runner,
) -> Result<super::Output, Failure> {
    let mut plan = input.plan.clone();
    plan.system = system.into();
    plan.limit = Some(plan.limit.unwrap_or(64).min(64));
    plan.thinking = Thinking::Off;
    let route = super::Input {
        multiple: input.multiple,
        budget: input.budget,
        checkpoint: None,
        history: None,
        model: input.model.clone(),
        plan,
        schema: Some(schema),
        auto_continue: false,
        start: 0,
        context: super::Prepared {
            memory: None,
            messages: vec![Message {
                role: Role::User,
                content: prompt,
                images: None,
            }],
        },
    };
    let mut vote = super::Output::default();
    run(route, &mut vote, &mut |_| true)?;
    if !vote.complete {
        return Err(Failure::Disconnected);
    }
    Ok(vote)
}

#[derive(Default)]
struct State {
    roots: HashMap<(String, String), (String, Binding)>,
}
#[derive(Clone, Default)]
pub(in crate::store::native) struct Projects(Arc<Mutex<State>>);

impl Projects {
    pub(in crate::store::native) fn forget(&self, id: &str) {
        if let Ok(mut state) = self.0.lock() {
            state.roots.retain(|(chat, _), _| chat != id);
        }
    }
}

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
        let identity = super::super::requests::Identity::new("/turn", &data)?;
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
        {
            return Err(Error::Invalid.into());
        }
        let mut input: Send = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let key = (input.id.clone(), input.branch.clone());
        let question = input.question.clone();
        let path = input.path.clone();
        let mut seq = 0;
        let mut write = |mut event: Value| {
            seq += 1;
            event["type"] = json!(if event.get("id").is_some() {
                "result"
            } else if event.get("context").is_some() {
                "context"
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
        let mut reset = false;
        let plan = input.plan()?;
        if let Some(saved) = identity.replay(self, &mut write)? {
            return if write(saved) {
                Ok(json!({}))
            } else {
                Err(Failure::Disconnected)
            };
        }
        input.identity = Some(identity);
        let _slot = self.acquire_slot()?;
        let result = self.generate(input, plan, None, &mut write, |mut input, output, write| {
            // The caller has already checked the complete path against SQLite.
            let prior = {
                let state = projects.0.lock().map_err(|_| Error::Unavailable)?;
                state
                    .roots
                    .get(&key)
                    .filter(|(at, _)| path.contains(at))
                    .map(|(_, root)| root.clone())
            };
            let home = std::env::home_dir().ok_or(Error::Unavailable)?;
            let mut recent = input
                .context
                .messages
                .iter()
                .rev()
                .skip(1)
                .filter(|m| m.role == Role::User)
                .take(3)
                .map(|m| m.content.chars().take(240).collect::<String>())
                .collect::<Vec<_>>();
            recent.reverse();
            let route = |vote| {
                project::route(
                    &home,
                    &question,
                    prior.as_ref(),
                    Context {
                        recent: recent.clone(),
                        vote,
                        attached: false,
                    },
                )
            };
            let mut review = route(None);
            let mut route_tokens = None;
            if let Review::Choose {
                system,
                prompt,
                schema,
            } = review
            {
                if !write(json!({"stage":"Определяю действие…"})) {
                    return Err(Failure::Disconnected);
                }
                started = true;
                let raw = choose(&input, system, prompt, schema, run)?;
                route_tokens = raw.tokens;
                review = route(Some(raw.text));
            }
            let text = match review {
                Review::Answer => {
                    if started && !write(json!({"stage":"Отвечаю…"})) {
                        return Err(Failure::Disconnected);
                    }
                    started = true;
                    run(input, output, write)?;
                    if !output.complete {
                        return Err(Failure::Disconnected);
                    }
                    if let (Some(a), Some(b)) = (output.tokens, route_tokens) {
                        output.tokens = Some(a.saturating_add(b))
                    }
                    output.execution =
                        Some(json!({"mode":"agent","operation":"answer","outcome":"completed"}));
                    return Ok(());
                }
                Review::ReadFile | Review::Choose { .. } => return Err(Error::Invalid.into()),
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
                        input.history = None;
                        input.context.messages = vec![crate::chat::Message {
                            role: crate::chat::Role::User,
                            content,
                            images: None,
                        }];
                        input.start = 0;
                        run(input, output, write)?;
                        if let (Some(a), Some(b)) = (output.tokens, route_tokens) {
                            output.tokens = Some(a.saturating_add(b))
                        }
                        if !output.complete {
                            return Err(Failure::Disconnected);
                        }
                        if text.is_empty() {
                            String::new()
                        } else {
                            format!("\n\n{text}")
                        }
                    } else {
                        text
                    }
                }
                Review::Clarify { text } => {
                    reset = true;
                    text.to_owned()
                }
                Review::Other => HELP.to_owned(),
            };
            if !text.is_empty() && output.units + text.encode_utf16().count() <= 64000 {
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
                write(json!({"error":"Ответ прерван. Проверьте модель и историю перед повтором."}));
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
            } else if reset {
                state.roots.remove(&key);
            }
        }
        if !write(receipt) {
            return Err(Failure::Disconnected);
        }
        Ok(json!({}))
    }
}
