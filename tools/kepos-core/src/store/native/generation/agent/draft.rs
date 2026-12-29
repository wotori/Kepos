//! Bound model calls shared by generation, exact edits and repair. Only
//! metadata crosses the event stream until the host commits a receipt.
use super::super::{Output, Prepared, Reason};
use super::{Failure, Input, Snapshot, Stream, Task, send};
use crate::{
    admission,
    chat::{Message, Role, Thinking},
    generation::{Generation, Purpose, Request, Response, Strategy},
    instruction::FileTask,
    prompts::{DraftProfile, Style},
    session, skills,
};
use serde_json::{Value, json};
use std::time::Instant;

pub(super) struct Draft<'a> {
    task: &'a Task<'a>,
    input: &'a Input,
    prior: &'a Snapshot,
    file: &'a FileTask,
    calls: u64,
    reserved: u64,
    pub tokens: Option<u64>,
    started: Instant,
    last: Option<String>,
}

impl<'a> Draft<'a> {
    pub fn new(
        task: &'a Task,
        input: &'a Input,
        prior: &'a Snapshot,
        file: &'a FileTask,
        tokens: Option<u64>,
    ) -> Self {
        Self {
            task,
            input,
            prior,
            file,
            calls: 1,
            reserved: tokens.unwrap_or(64),
            tokens,
            started: Instant::now(),
            last: None,
        }
    }

    fn call(
        &mut self,
        system: &str,
        prompt: Value,
        schema: Value,
        emit: &mut Stream<'_>,
    ) -> Result<Option<Output>, Failure> {
        let mut plan = self.input.plan.clone();
        let admission::Decision::Allow { limit } = admission::admit(admission::Probe {
            calls: self.calls,
            output: self.reserved,
            max_calls: 12,
            max_output: 32768,
            requested: 4096,
            power_limit: plan.limit.unwrap_or(4096).into(),
        }) else {
            return Ok(None);
        };
        let remaining = 300u64.saturating_sub(self.started.elapsed().as_secs());
        if remaining == 0 {
            return Ok(None);
        }
        plan.system = system.into();
        plan.limit = Some(limit as u32);
        plan.thinking = Thinking::Off;
        let mut budget = self.input.budget;
        budget.max_seconds = Some(remaining);
        let input = Input {
            multiple: self.input.multiple,
            budget,
            checkpoint: None,
            history: None,
            model: self.input.model.clone(),
            plan,
            schema: Some(schema),
            auto_continue: false,
            start: 0,
            context: Prepared {
                memory: None,
                messages: vec![Message {
                    role: Role::User,
                    content: prompt.to_string(),
                    images: None,
                }],
            },
        };
        self.calls += 1;
        let mut out = Output::default();
        let mut characters = 0;
        let res = (self.task.run)(input, &mut out, &mut |event| {
            characters += event["text"].as_str().map_or(0, |t| t.chars().count());
            emit(json!({"characters":characters}))
        });
        self.reserved = self.reserved.saturating_add(out.tokens.unwrap_or(limit));
        self.tokens = self
            .tokens
            .zip(out.tokens)
            .map(|(a, b)| a.saturating_add(b));
        if out.reason != Some(Reason::Length) {
            res?;
            if !out.complete {
                return Err(Failure::Disconnected);
            }
        }
        Ok(Some(out))
    }

    pub fn propose(
        &mut self,
        emit: &mut Stream<'_>,
        diagnostic: Option<&str>,
    ) -> Result<Option<String>, Failure> {
        let request = self
            .file
            .instruction
            .as_deref()
            .unwrap_or(self.task.question);
        let mut data = json!({"file":self.prior.name,"request":request});
        if let Some(trace) = &self.file.traceback {
            data["traceback"] = json!(trace)
        }
        if let Some(problem) = diagnostic {
            data["diagnostic"] = json!(problem)
        }
        let editing = self.prior.source.is_some();
        let strategy = self.task.selection.strategy;
        send(
            emit,
            json!({"stage":if diagnostic.is_some(){"Исправляю ошибку…"}else if editing{"Готовлю правку…"}else{"Готовлю файл…"}}),
        )?;
        let source = if editing && strategy == Strategy::Repair {
            self.edit(data, emit)?
        } else {
            data["source"] = json!(self.last.as_ref().or(self.prior.source.as_ref()));
            let text = request.to_lowercase();
            let style = if self.file.traceback.is_some() {
                Style::Traceback
            } else if self.prior.name.ends_with(".py")
                && ["змейк", "snake", "игру", "игра", "game"]
                    .iter()
                    .any(|k| text.contains(k))
            {
                Style::Game
            } else {
                Style::General
            };
            self.generate(
                data,
                style,
                if editing {
                    Purpose::Edit
                } else {
                    Purpose::Create
                },
                emit,
            )?
        };
        if source.is_some() {
            self.last = source.clone()
        }
        Ok(source)
    }

    fn generate(
        &mut self,
        mut data: Value,
        style: Style,
        purpose: Purpose,
        emit: &mut Stream<'_>,
    ) -> Result<Option<String>, Failure> {
        let mut machine = Generation::default();
        let mut next = machine.handle(Request::GenerateGuided {
            purpose,
            strategy: self.task.selection.strategy,
            max_repairs: 0,
            profile: self
                .task
                .selection
                .draft_profile
                .unwrap_or(DraftProfile::Classic),
            style,
            diagnostic: data.get("diagnostic").is_some(),
        });
        loop {
            match next {
                Response::Draft {
                    part,
                    guide: Some(guide),
                    checkpoint,
                    attempt,
                    ..
                } => {
                    if let Some(point) = checkpoint {
                        data["checkpoint"] = json!(point);
                        send(
                            emit,
                            json!({"stage":format!("Продолжаю файл · часть {part}")}),
                        )?;
                    }
                    let schema = json!({"type":"object","properties":guide.properties,"required":["source"],"additionalProperties":false});
                    let mut level = 0;
                    let response = loop {
                        match self.call(&guide.instruction, data.clone(), schema.clone(), emit) {
                            Err(Failure::Model(crate::local_http::Error::Context)) if part > 1 => {
                                level += 1;
                                let Response::ReducedDraft { checkpoint, .. } =
                                    machine.handle(Request::CompactDraft {
                                        attempt,
                                        part,
                                        level,
                                    })
                                else {
                                    return Ok(None);
                                };
                                data["checkpoint"] = json!(checkpoint);
                            }
                            other => break other?,
                        }
                    };
                    let Some(out) = response else { return Ok(None) };
                    next = machine.handle(Request::Submit {
                        raw: out.text,
                        truncated: out.reason == Some(Reason::Length),
                    });
                }
                Response::Verify { source } => return Ok(Some(source)),
                _ => return Ok(None),
            }
        }
    }

    fn edit(&mut self, mut data: Value, emit: &mut Stream<'_>) -> Result<Option<String>, Failure> {
        let catalog = skills::catalog();
        let profile = self
            .task
            .selection
            .edit_profile
            .as_deref()
            .unwrap_or("classic-v1");
        let system = catalog["edit_profiles"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["id"] == profile))
            .and_then(|row| row["instruction"].as_str())
            .ok_or(super::Error::Invalid)?;
        let mut session = session::Session::default();
        let source = self
            .last
            .as_ref()
            .or(self.prior.source.as_ref())
            .unwrap()
            .clone();
        let at = self
            .file
            .traceback
            .as_ref()
            .and_then(|d| d.frames.last())
            .map_or(1, |f| f.line as usize)
            .min(source.lines().count().max(1));
        let mut state = session.handle(session::Request::Start {
            source,
            at,
            max_repairs: 0,
        });
        loop {
            match state {
                session::Response::Observe {
                    window,
                    revision,
                    issue,
                    ..
                } => {
                    data["window"] = json!(window);
                    data["issue"] = json!(issue);
                    let Some(out) =
                        self.call(system, data.clone(), catalog["input"].clone(), emit)?
                    else {
                        return Ok(None);
                    };
                    if out.reason == Some(Reason::Length) || !out.text.trim_start().starts_with('{')
                    {
                        return Ok(None);
                    }
                    let Ok(call) = serde_json::from_str::<skills::Call>(&out.text) else {
                        return Ok(None);
                    };
                    state = session.handle(session::Request::Invoke { revision, call });
                }
                session::Response::Verify { source, .. } => return Ok(Some(source)),
                _ => return Ok(None),
            }
        }
    }
}
