//! An edit session belongs to one target snapshot. Preserve the same
//! revision chain across checks, reductions, retries and checklist grading.
//! Tool steps and model calls have separate limits. Only Verify releases
//! a candidate to the normal validation and publication workflow.
mod config;
mod plan;
mod review;
use super::super::Reason;
use super::{Error, Failure, Stream, draft::Driver, send};
use crate::{
    session::{Request, Response, Session},
    skills,
};
pub(in crate::store::native) use config::EditorConfig;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

impl Driver<'_> {
    fn structured<T: DeserializeOwned>(
        &mut self,
        planner: &Value,
        data: Value,
        emit: &mut Stream<'_>,
    ) -> Result<T, Failure> {
        let system = planner["instruction"].as_str().ok_or(Error::Invalid)?;
        let properties = &planner["properties"];
        let required = properties
            .as_object()
            .ok_or(Error::Invalid)?
            .keys()
            .collect::<Vec<_>>();
        let schema = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        let limit = planner["limit"].as_u64().ok_or(Error::Invalid)?;
        let out = self
            .limited(system, data, schema, limit, emit)?
            .ok_or(Error::Limit)?;
        if out.reason == Some(Reason::Length) || !out.text.trim_start().starts_with('{') {
            return Err(Error::Invalid.into());
        }
        serde_json::from_str(&out.text).map_err(|_| Error::Invalid.into())
    }
}

#[derive(Default)]
pub(super) struct Editor {
    session: Session,
    plan: plan::Plan,
    steps: u8,
    verifying: Option<u8>,
    started: bool,
    pub issue: Option<&'static str>,
}
impl Editor {
    pub fn propose(
        &mut self,
        driver: &mut Driver<'_>,
        source: &str,
        at: usize,
        data: Value,
        emit: &mut Stream<'_>,
    ) -> Result<Option<String>, Failure> {
        match self.run(driver, source, at, data, emit) {
            Err(Failure::Store(Error::Invalid | Error::Limit)) => Ok(None),
            other => other,
        }
    }

    fn run(
        &mut self,
        driver: &mut Driver<'_>,
        source: &str,
        at: usize,
        data: Value,
        emit: &mut Stream<'_>,
    ) -> Result<Option<String>, Failure> {
        let config = &driver.task.host.editor;
        let catalog = config.pack.catalog();
        let profile = driver
            .task
            .selection
            .edit_profile
            .as_deref()
            .unwrap_or("classic-v1");
        let recipe = catalog["edit_profiles"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["id"] == profile))
            .ok_or(Error::Invalid)?;
        let system = recipe["instruction"].as_str().ok_or(Error::Invalid)?;
        let request = data["request"].as_str().ok_or(Error::Invalid)?;
        let start = if let Some(revision) = self.verifying.take() {
            self.plan.reset();
            Request::Checked {
                revision,
                passed: false,
                at: 0,
            }
        } else {
            if self.started {
                return Ok(None);
            }
            self.started = true;
            self.session = Session::with_readers((*config.pack).clone());
            if let Some(mode) = config.review {
                let parallel = mode == "parallel"
                    && !matches!(
                        driver.input.plan.power,
                        crate::chat::Power::Balanced | crate::chat::Power::Eco
                    );
                if !matches!(
                    self.session.handle(Request::EnableReview { parallel }),
                    Response::ReviewEnabled {}
                ) {
                    return Err(Error::Invalid.into());
                }
            }
            self.plan
                .start(driver, &catalog, request, source, at, emit)?
        };
        let mut state = self.session.handle(start);
        loop {
            let (window, revision, repairs, issue) = match state {
                Response::Focused { window, .. } => {
                    self.steps += 1;
                    (window, 0, 0, None)
                }
                Response::Observe {
                    window,
                    revision,
                    repairs,
                    issue,
                } => (window, revision, repairs, issue),
                Response::ContinueEdit {
                    window,
                    revision,
                    repairs,
                    pending,
                }
                | Response::ContinueGoals {
                    window,
                    revision,
                    repairs,
                    pending,
                } => {
                    self.plan.remaining(pending);
                    (window, revision, repairs, None)
                }
                Response::AssessGoals {
                    assessment,
                    revision,
                } => {
                    let grade = self
                        .plan
                        .grade(driver, request, revision, assessment, emit)?;
                    state = self.session.handle(grade);
                    continue;
                }
                Response::Verify { source, revision } => {
                    if config.review.is_some() {
                        self.issue =
                            review::check(driver, &mut self.session, request, revision, emit)?;
                    }
                    self.verifying = Some(revision);
                    return Ok(Some(source));
                }
                _ => return Ok(None),
            };
            let mut view = data.clone();
            view["window"] = json!(window);
            view["issue"] = json!(issue);
            view["revision"] = json!(revision);
            self.plan.enrich(&mut view);
            if matches!(profile, "memory-v1" | "plan-v1") && self.steps > 0 {
                let Response::EditSummary { memory, .. } =
                    self.session.handle(Request::EditMemory {
                        revision,
                        steps: self.steps,
                        repairs,
                    })
                else {
                    return Ok(None);
                };
                view["memory"] = json!(memory);
            }
            send(
                emit,
                json!({"stage":format!("Строки {}–{} из {} · правок {}",window.start,window.end,window.lines,revision)}),
            )?;
            let mut level = 0;
            let response = loop {
                if recipe["request_last"] == true {
                    let map = view.as_object_mut().ok_or(Error::Invalid)?;
                    map.remove("request");
                    map.insert("request".into(), json!(request));
                }
                match driver.call(system, view.clone(), catalog["input"].clone(), emit) {
                    Err(Failure::Model(crate::local_http::Error::Context))
                        if level < crate::context::MAX_REDUCTIONS =>
                    {
                        level += 1;
                        let Response::ReducedEdit {
                            window, changes, ..
                        } = self.session.handle(Request::CompactEdit {
                            revision,
                            steps: self.steps,
                            repairs,
                            level,
                        })
                        else {
                            return Ok(None);
                        };
                        view["window"] = json!(window);
                        if let Some(memory) = view.get_mut("memory") {
                            memory.as_object_mut().unwrap().remove("recent");
                            memory.as_object_mut().unwrap().remove("visited");
                            memory["changedAtByRevision"] = json!(changes);
                        }
                        send(
                            emit,
                            json!({"stage":format!("Сжимаю окно правки · строки {}–{}",window.start,window.end)}),
                        )?;
                    }
                    result => break result?,
                }
            };
            let Some(out) = response else { return Ok(None) };
            if out.reason == Some(Reason::Length) || !out.text.trim_start().starts_with('{') {
                return Ok(None);
            }
            let Ok(call) = serde_json::from_str::<skills::Call>(&out.text) else {
                return Ok(None);
            };
            self.steps += 1;
            state = self.session.handle(Request::Invoke { revision, call });
        }
    }
}
