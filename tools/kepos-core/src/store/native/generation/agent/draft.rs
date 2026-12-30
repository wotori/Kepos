//! Bound model calls shared by generation, exact edits and repair. Only
//! metadata crosses the event stream until the host commits a receipt.
use super::super::{Output, Prepared, Reason};
use super::{Error, Failure, Input, Snapshot, Stream, Task, send};
use crate::{
    admission,
    chat::{Message, Role, Thinking},
    generation::{Generation, Purpose, Request, Response, Strategy},
    instruction::FileTask,
    prompts::{DraftProfile, Style},
};
use serde_json::{Value, json};
use std::time::Instant;

pub(super) struct Draft<'a> {
    task: &'a Task<'a>,
    prior: &'a Snapshot,
    file: &'a FileTask,
    pub driver: Driver<'a>,
    last: Option<String>,
    pub editor: super::editor::Editor,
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
            prior,
            file,
            driver: Driver {
                task,
                input,
                usage: Usage::route(tokens),
            },
            last: None,
            editor: Default::default(),
        }
    }

    pub fn style(&self) -> Style {
        if self.file.traceback.is_some() {
            Style::Traceback
        } else if super::game::terminal(
            &self.prior.name,
            self.file
                .instruction
                .as_deref()
                .unwrap_or(self.task.question),
        ) {
            if self.prior.source.is_none()
                && self.file.run
                && self.file.expected.is_none()
                && super::game::available()
            {
                Style::GameProbe
            } else {
                Style::Game
            }
        } else {
            Style::General
        }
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
            let source = self.prior.source.as_deref().ok_or(super::Error::Invalid)?;
            let at = self
                .file
                .traceback
                .as_ref()
                .and_then(|d| d.frames.last())
                .map_or(1, |f| f.line as usize);
            self.editor
                .propose(&mut self.driver, source, at, data, emit)?
        } else {
            data["source"] = json!(self.last.as_ref().or(self.prior.source.as_ref()));
            let style = self.style();
            self.driver.generate(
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
}

pub(super) struct Usage {
    batch: bool,
    calls: u64,
    reserved: u64,
    displayed: u64,
    pub tokens: Option<u64>,
    pub started: Instant,
    input: usize,
    parts: u64,
    pub repairs: u64,
}
impl Usage {
    pub fn route(tokens: Option<u64>) -> Self {
        Self {
            batch: false,
            calls: 1,
            reserved: tokens.unwrap_or(64),
            displayed: tokens.unwrap_or(0),
            tokens,
            started: Instant::now(),
            input: 0,
            parts: 0,
            repairs: 0,
        }
    }
    pub fn new() -> Self {
        Self {
            batch: true,
            calls: 0,
            ..Self::route(Some(0))
        }
    }
    pub fn foreground() -> Self {
        Self {
            batch: false,
            ..Self::new()
        }
    }
    pub fn snapshot(&self) -> Value {
        json!({"calls":self.calls,"maxCalls":12,"parts":self.parts,"repairs":self.repairs,
            "elapsedMs": self.started.elapsed().as_millis(),"input":self.input,"output":self.displayed,
            "maxOutput":32768,"estimated":true})
    }
}
pub(super) struct Driver<'a> {
    pub task: &'a Task<'a>,
    pub input: &'a Input,
    pub usage: Usage,
}
impl Driver<'_> {
    pub fn call(
        &mut self,
        system: &str,
        prompt: Value,
        schema: Value,
        emit: &mut Stream<'_>,
    ) -> Result<Option<Output>, Failure> {
        let requested = if schema["properties"].get("names").is_some() {
            256
        } else {
            4096
        };
        self.limited(system, prompt, schema, requested, emit)
    }
    pub fn limited(
        &mut self,
        system: &str,
        prompt: Value,
        schema: Value,
        requested: u64,
        emit: &mut Stream<'_>,
    ) -> Result<Option<Output>, Failure> {
        let (input, limit) = match self.reserve(system, prompt, schema, requested) {
            Ok(held) => held,
            Err(Failure::Store(Error::Limit)) => return Ok(None),
            Err(err) => return Err(err),
        };
        if self.usage.batch {
            send(emit, json!({"usage":self.usage.snapshot()}))?;
        }
        let mut out = Output::default();
        let mut characters = 0;
        let res = (self.task.run)(input, &mut out, &mut |event| {
            if event.get("context").is_some() {
                return emit(event);
            }
            characters += event["text"].as_str().map_or(0, |t| t.chars().count());
            emit(json!({"characters":characters}))
        });
        self.record(&out, limit);
        if !self.usage.batch {
            send(emit, json!({"budget":self.usage.snapshot()}))?;
        }
        if out.reason != Some(Reason::Length) {
            res?;
            if !out.complete {
                return Err(Failure::Disconnected);
            }
        }
        Ok(Some(out))
    }

    pub fn review_budget(&self) -> crate::review::Budget {
        crate::review::Budget {
            calls: self.usage.calls,
            output: self.usage.reserved,
            max_calls: 12,
            max_output: 32768,
            power_limit: self.input.plan.limit.unwrap_or(4096).into(),
        }
    }
    pub fn reserve(
        &mut self,
        system: &str,
        prompt: Value,
        schema: Value,
        requested: u64,
    ) -> Result<(Input, u64), Failure> {
        let mut plan = self.input.plan.clone();
        let admission::Decision::Allow { limit } = admission::admit(admission::Probe {
            calls: self.usage.calls,
            output: self.usage.reserved,
            max_calls: 12,
            max_output: 32768,
            requested,
            power_limit: plan.limit.unwrap_or(4096).into(),
        }) else {
            return Err(Error::Limit.into());
        };
        let remaining = 300u64.saturating_sub(self.usage.started.elapsed().as_secs());
        if remaining == 0 {
            return Err(Error::Limit.into());
        }
        plan.system = system.into();
        plan.limit = Some(limit as u32);
        plan.thinking = Thinking::Off;
        let mut budget = self.input.budget;
        budget.max_seconds = Some(remaining);
        let input = Input {
            pin: self.input.pin.clone(),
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
        self.usage.calls += 1;
        self.usage.input +=
            (system.chars().count() + prompt.to_string().chars().count()).div_ceil(3);

        Ok((input, limit))
    }
    pub fn record(&mut self, out: &Output, limit: u64) {
        // Reserve the entire allowance if the provider omits token counts,
        // but display an estimate of actual text, never the reservation.
        self.usage.displayed = self.usage.displayed.saturating_add(
            out.tokens
                .unwrap_or_else(|| out.text.chars().count().div_ceil(3) as u64),
        );
        self.usage.reserved = self
            .usage
            .reserved
            .saturating_add(out.tokens.unwrap_or(limit));
        self.usage.tokens = self
            .usage
            .tokens
            .zip(out.tokens)
            .map(|(a, b)| a.saturating_add(b));
    }
    pub fn generate(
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
                    self.usage.parts += 1;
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
                Response::Verify { source } | Response::Assembled { source } => {
                    return Ok(Some(source));
                }
                _ => return Ok(None),
            }
        }
    }
}
