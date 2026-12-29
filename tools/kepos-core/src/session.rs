//! Bounded decision loop for one authorized snapshot. Inputs carry no path,
//! command or credentials. The caller validates and tests a candidate outside
//! this library. A completed session grants no right to publish anything.
use crate::context::{Window, focus, range};
use crate::edit::{EditError, replace_exact};
use crate::{checklist, review, search, skills};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_STEPS: u8 = 11; // The owner also budgets the initial route and all retries.

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Ping {},
    /// Once before counting tokens for the current model step. Host only.
    EditMemory {
        revision: u8,
        steps: u8,
        repairs: u8,
    },
    EnableReview {
        parallel: bool,
    },
    ReviewDraft {
        revision: u8,
        budget: review::Budget,
    },
    ReviewVotes {
        revision: u8,
        votes: [review::Vote; 2],
    },
    /// Host-only view adjustment before inference. It is not a model skill.
    CompactEdit {
        revision: u8,
        steps: u8,
        repairs: u8,
        level: u8,
    },
    Start {
        source: String,
        at: usize,
        max_repairs: u8,
    },
    StartPlanned {
        source: String,
        targets: Vec<crate::edit_memory::Target>,
        max_repairs: u8,
    },
    StartChecklist {
        source: String,
        request_units: usize,
        goals: Vec<checklist::Goal>,
        max_repairs: u8,
    },
    GradeGoals {
        revision: u8,
        proof: Vec<usize>,
    },
    StartFocused {
        source: String,
        symbol: String,
        max_repairs: u8,
    },
    Invoke {
        revision: u8,
        call: skills::Call,
    },
    FindText {
        revision: u8,
        needle: String,
        start: usize,
    },
    ReadRange {
        revision: u8,
        start: usize,
        end: usize,
    },
    ReplaceExact {
        revision: u8,
        old: String,
        new: String,
        more: bool,
    },
    Checked {
        revision: u8,
        passed: bool,
        at: usize,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Pong,
    AssessGoals {
        revision: u8,
        assessment: checklist::Assessment,
    },
    ContinueGoals {
        revision: u8,
        repairs: u8,
        window: Window,
        pending: Vec<usize>,
    },
    EditSummary {
        revision: u8,
        steps: u8,
        repairs: u8,
        memory: crate::edit_memory::Summary,
    },
    ReviewEnabled {},
    ReviewPlan {
        revision: u8,
        plan: review::Plan,
    },
    ReviewDecision {
        revision: u8,
        issue: Option<review::Verdict>,
    },
    Focused {
        reader: String,
        window: Window,
    },
    ReducedEdit {
        revision: u8,
        steps: u8,
        repairs: u8,
        level: u8,
        window: Window,
        /// Historical line of each successful edit, ordered by revision.
        changes: Vec<usize>,
    },
    Observe {
        revision: u8,
        repairs: u8,
        window: Window,
        issue: Option<&'static str>,
    },
    ContinueEdit {
        revision: u8,
        repairs: u8,
        window: Window,
        pending: Vec<usize>,
    },
    Verify {
        revision: u8,
        source: String,
    },
    Complete {
        revision: u8,
    },
    Failed {
        code: &'static str,
    },
}

#[derive(Debug)]
struct Draft {
    review: Option<review::Review>,
    readers: skills::readers::ReaderPack,
    original: String,
    source: String,
    window: Window,
    anchor: usize,
    reductions: u8,
    history: crate::edit_memory::History,
    targets: Vec<crate::edit_memory::Target>,
    checklist: Option<checklist::Checklist>,
    summarized: bool,
    revision: u8,
    steps: u8,
    repairs: u8,
    max_repairs: u8,
    awaiting_check: bool,
    last_unproductive: Option<Request>,
}

impl Draft {
    fn observe(&self, issue: Option<&'static str>) -> Response {
        Response::Observe {
            revision: self.revision,
            repairs: self.repairs,
            window: self.window.clone(),
            issue,
        }
    }

    fn observe_error(&mut self, req: Request, error: EditError) -> Response {
        self.last_unproductive = Some(req);
        self.observe(Some(error.code()))
    }

    fn advance(&mut self, step: Request) -> Result<Response, &'static str> {
        // A proposed finish in checklist mode is not yet a candidate. Only
        // the proof for this exact revision can advance it to normal checks.
        if let Some(plan) = self.checklist.as_mut().filter(|p| p.waiting()) {
            let Request::GradeGoals { revision, proof } = step else {
                return Err("assessment_required");
            };
            if revision != self.revision {
                return Err("stale_revision");
            }
            let pending = plan.grade(proof)?;
            if pending.is_empty() {
                self.awaiting_check = true;
                return Ok(Response::Verify {
                    revision,
                    source: self.source.clone(),
                });
            }
            if let Some((anchor, view)) = plan.view(&self.source, pending[0]) {
                self.anchor = anchor;
                self.window = view;
            }
            return Ok(Response::ContinueGoals {
                revision,
                repairs: self.repairs,
                window: self.window.clone(),
                pending,
            });
        }
        if matches!(step, Request::GradeGoals { .. }) {
            return Err("assessment_required");
        }
        if self.awaiting_check
            && let Some(review) = self.review.as_mut()
        {
            match step {
                Request::ReviewDraft { revision, budget } if revision == self.revision => {
                    return Ok(Response::ReviewPlan {
                        revision,
                        plan: review.plan(budget)?,
                    });
                }
                Request::ReviewVotes { revision, votes } if revision == self.revision => {
                    return Ok(Response::ReviewDecision {
                        revision,
                        issue: review.join(votes)?,
                    });
                }
                Request::Checked { passed, .. } => review.checked(passed)?,
                _ => return Err("review_state"),
            }
        }
        if let Request::Checked {
            revision,
            passed,
            at,
        } = step
        {
            if !self.awaiting_check || revision != self.revision {
                return Err("unexpected_check");
            }
            if passed {
                return Ok(Response::Complete { revision });
            }
            if self.repairs >= self.max_repairs {
                return Err("check_failed");
            }
            self.repairs += 1;
            self.awaiting_check = false;
            self.history.failed_revision = Some(revision);
            if let Some(plan) = &mut self.checklist {
                plan.reset();
            }
            if at > 0 {
                self.window = focus(&self.source, at).map_err(|err| err.code())?;
                self.anchor = at.min(self.window.lines);
            }
            self.reductions = 0;
            return Ok(self.observe(Some("check_failed")));
        }
        if self.awaiting_check {
            return Err("check_required");
        }
        if let Request::EditMemory {
            revision,
            steps,
            repairs,
        } = step
        {
            if self.summarized
                || self.reductions > 0
                || revision != self.revision
                || steps != self.steps
                || repairs != self.repairs
            {
                return Err("stale_view");
            }
            if steps >= MAX_STEPS {
                return Err("step_limit");
            }
            self.summarized = true;
            return Ok(Response::EditSummary {
                revision,
                steps,
                repairs,
                memory: self.history.summary(
                    &self.window,
                    MAX_STEPS - steps,
                    self.max_repairs - repairs,
                ),
            });
        }
        if let Request::CompactEdit {
            revision,
            steps,
            repairs,
            level,
        } = step
        {
            if revision != self.revision
                || steps != self.steps
                || repairs != self.repairs
                || level != self.reductions + 1
                || level > crate::context::MAX_REDUCTIONS
            {
                return Err("stale_view");
            }
            self.window = crate::context::reduce(&self.window, self.anchor, level);
            self.reductions = level;
            return Ok(Response::ReducedEdit {
                revision,
                steps,
                repairs,
                level,
                window: self.window.clone(),
                changes: self.history.lines.clone(),
            });
        }
        if self.steps >= MAX_STEPS {
            return Err("step_limit");
        }
        self.steps += 1;
        self.reductions = 0;
        self.summarized = false;
        // Normalize before comparing. Switching between the embedding API and
        // the model-facing schema cannot reset the no-progress guard.
        let step = match step {
            Request::Invoke { revision, mut call }
                if revision == self.revision && self.readers.contains(&call.action) =>
            {
                call.start = call.start.max(1);
                Request::Invoke { revision, call }
            }
            Request::Invoke { revision, call } if revision == self.revision => {
                call.resolve(revision)?
            }
            Request::Invoke { .. } => return Err("stale_revision"),
            Request::FindText {
                revision,
                needle,
                start: 0,
            } => Request::FindText {
                revision,
                needle,
                start: 1,
            },
            step => step,
        };
        if self.last_unproductive.as_ref() == Some(&step) {
            return Err("no_progress");
        }
        let view = match &step {
            Request::Invoke { call, .. } => Some(self.readers.read(&self.source, call)?),
            Request::ReadRange {
                revision,
                start,
                end,
            } if *revision == self.revision => {
                Some(range(&self.source, *start, *end).map(|view| (*start, view)))
            }
            Request::FindText {
                revision,
                needle,
                start,
            } if *revision == self.revision => Some(
                search::find_line(&self.source, needle, *start)
                    .and_then(|line| focus(&self.source, line).map(|view| (line, view))),
            ),
            _ => None,
        };
        if let Some(result) = view {
            return match result {
                Ok((anchor, window)) => {
                    self.history.visit(&self.window);
                    self.anchor = anchor;
                    self.window = window;
                    self.last_unproductive = Some(step);
                    Ok(self.observe(None))
                }
                Err(err) => Ok(self.observe_error(step, err)),
            };
        }
        match &step {
            Request::ReplaceExact {
                revision,
                old,
                new,
                more,
            } if *revision == self.revision => {
                // A model may edit only what it has seen in the current window.
                // The anchor must also be unique in the entire snapshot.
                if !self.window.text.contains(old) {
                    return Ok(self.observe_error(step, EditError::NotFound));
                }
                let candidate = match replace_exact(&self.source, old, new) {
                    Ok(text) => text,
                    Err(err) => return Ok(self.observe_error(step, err)),
                };
                if candidate.trim().is_empty() || candidate == self.original {
                    return Err("invalid_draft");
                }
                let prefix = self.window.text.split_once(old).ok_or("not_found")?.0;
                let at = self.window.start + prefix.bytes().filter(|&b| b == b'\n').count();
                if let Some(review) = &mut self.review {
                    let (left, right) = self.source.split_once(old).ok_or("not_found")?;
                    review.record(at, left, old, new, right)?;
                }
                self.window = focus(&candidate, at).map_err(|err| err.code())?;
                self.anchor = at.min(self.window.lines);
                self.history.record(at, old, new);
                self.source = candidate;
                self.revision += 1;
                self.last_unproductive = None;
                if let Some((pending, at)) =
                    crate::edit_memory::pending(&self.source, &self.targets)
                {
                    if let Some(line) = at {
                        self.anchor = line;
                        self.window = focus(&self.source, line).map_err(|err| err.code())?;
                    }
                    return Ok(Response::ContinueEdit {
                        revision: self.revision,
                        repairs: self.repairs,
                        window: self.window.clone(),
                        pending,
                    });
                }
                if *more {
                    Ok(self.observe(None))
                } else if let Some(plan) = &mut self.checklist {
                    Ok(Response::AssessGoals {
                        revision: self.revision,
                        assessment: plan.assess(&self.original, &self.source)?,
                    })
                } else {
                    self.awaiting_check = true;
                    Ok(Response::Verify {
                        revision: self.revision,
                        source: self.source.clone(),
                    })
                }
            }
            Request::ReplaceExact { .. } | Request::ReadRange { .. } | Request::FindText { .. } => {
                Err("stale_revision")
            }
            _ => Err("invalid_state"),
        }
    }
}

/// One session per task. Terminal responses consume the draft, including errors.
#[derive(Debug, Default)]
pub struct Session {
    review: Option<review::Review>,
    readers: skills::readers::ReaderPack,
    draft: Option<Box<Draft>>,
    closed: bool,
}

impl Session {
    /// Bind an owner-selected reader pack to this session before the draft exists.
    pub fn with_readers(readers: skills::readers::ReaderPack) -> Self {
        Self {
            readers,
            ..Self::default()
        }
    }

    pub fn handle(&mut self, request: Request) -> Response {
        let response = self
            .dispatch(request)
            .unwrap_or_else(|code| Response::Failed { code });
        if matches!(
            response,
            Response::Complete { .. } | Response::Failed { .. }
        ) {
            self.draft = None;
            self.closed = true;
        }
        response
    }

    fn dispatch(&mut self, request: Request) -> Result<Response, &'static str> {
        if self.closed {
            return Err("closed");
        }
        if let Some(draft) = &mut self.draft {
            return draft.advance(request);
        }
        let mut targets = Vec::new();
        let mut checklist = None;
        let (request, hint) = match request {
            Request::StartChecklist {
                source,
                request_units,
                goals,
                max_repairs,
            } => {
                let plan = checklist::Checklist::new(&source, request_units, goals)?;
                checklist = Some(plan);
                (
                    Request::Start {
                        source,
                        at: 1,
                        max_repairs,
                    },
                    None,
                )
            }
            Request::StartPlanned {
                source,
                targets: plan,
                max_repairs,
            } => {
                crate::edit::checked_units(&source).map_err(|err| err.code())?;
                let at = crate::edit_memory::validate(&source, &plan).ok_or("invalid_targets")?;
                targets = plan;
                (
                    Request::Start {
                        source,
                        at,
                        max_repairs,
                    },
                    None,
                )
            }
            Request::StartFocused {
                source,
                symbol,
                max_repairs,
            } => (
                Request::Start {
                    source,
                    at: 1,
                    max_repairs,
                },
                Some(symbol),
            ),
            other => (other, None),
        };
        match request {
            Request::Ping {} => Ok(Response::Pong),
            Request::EnableReview { parallel } if self.review.is_none() => {
                self.review = Some(review::Review::new(parallel));
                Ok(Response::ReviewEnabled {})
            }
            Request::Start {
                source,
                at,
                max_repairs,
            } if max_repairs <= 5 => {
                let (at, window) = match checklist.as_ref().and_then(|plan| plan.view(&source, 0)) {
                    Some(view) => view,
                    None => (at, focus(&source, at).map_err(|err| err.code())?),
                };
                let mut draft = Draft {
                    review: self.review.take(),
                    readers: std::mem::take(&mut self.readers),
                    anchor: at.clamp(window.start, window.end),
                    window,
                    reductions: 0,
                    history: crate::edit_memory::History::default(),
                    targets,
                    checklist,
                    summarized: false,
                    original: source.clone(),
                    source,
                    revision: 0,
                    steps: 0,
                    repairs: 0,
                    max_repairs,
                    awaiting_check: false,
                    last_unproductive: None,
                };
                let response = if let Some(call) =
                    hint.and_then(|name| draft.readers.unique(&draft.source, &name))
                {
                    let reader = call.action.clone();
                    match draft.advance(Request::Invoke { revision: 0, call })? {
                        Response::Observe {
                            window,
                            issue: None,
                            ..
                        } => Response::Focused { reader, window },
                        _ => return Err("invalid_start"),
                    }
                } else {
                    draft.observe(None)
                };
                self.draft = Some(Box::new(draft));
                Ok(response)
            }
            _ => Err("invalid_start"),
        }
    }
}
