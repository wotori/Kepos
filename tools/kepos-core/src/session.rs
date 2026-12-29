//! Bounded decision loop for one authorized snapshot. Inputs carry no path,
//! command or credentials. The caller validates and tests a candidate outside
//! this library. A completed session grants no right to publish anything.
use crate::context::{Window, focus, range};
use crate::edit::{EditError, replace_exact};
use crate::{search, skills};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_STEPS: u8 = 11; // The owner also budgets the initial route and all retries.

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Ping {},
    Start {
        source: String,
        at: usize,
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
    Observe {
        revision: u8,
        repairs: u8,
        window: Window,
        issue: Option<&'static str>,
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
    original: String,
    source: String,
    window: Window,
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
            if at > 0 {
                self.window = focus(&self.source, at).map_err(|err| err.code())?;
            }
            return Ok(self.observe(Some("check_failed")));
        }
        if self.awaiting_check {
            return Err("check_required");
        }
        if self.steps >= MAX_STEPS {
            return Err("step_limit");
        }
        self.steps += 1;
        // Normalize before comparing. Switching between the embedding API and
        // the model-facing schema cannot reset the no-progress guard.
        let step = match step {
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
            Request::ReadRange {
                revision,
                start,
                end,
            } if *revision == self.revision => Some(range(&self.source, *start, *end)),
            Request::FindText {
                revision,
                needle,
                start,
            } if *revision == self.revision => {
                Some(search::find_text(&self.source, needle, *start))
            }
            _ => None,
        };
        if let Some(result) = view {
            return match result {
                Ok(window) => {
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
                self.window = focus(&candidate, at).map_err(|err| err.code())?;
                self.source = candidate;
                self.revision += 1;
                self.last_unproductive = None;
                if *more {
                    Ok(self.observe(None))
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
    draft: Option<Box<Draft>>,
    closed: bool,
}

impl Session {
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
        match request {
            Request::Ping {} => Ok(Response::Pong),
            Request::Start {
                source,
                at,
                max_repairs,
            } if max_repairs <= 5 => {
                let draft = Draft {
                    window: focus(&source, at).map_err(|err| err.code())?,
                    original: source.clone(),
                    source,
                    revision: 0,
                    steps: 0,
                    repairs: 0,
                    max_repairs,
                    awaiting_check: false,
                    last_unproductive: None,
                };
                let response = draft.observe(None);
                self.draft = Some(Box::new(draft));
                Ok(response)
            }
            _ => Err("invalid_start"),
        }
    }
}
