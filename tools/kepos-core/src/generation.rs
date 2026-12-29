//! Whole-file generation. The host supplies model output and a validation
//! verdict, never a path. Set members stop at assembly: their *shared* review
//! owns retries and publication. A cut-off answer is never a candidate.
use crate::edit::FILE_UNITS;
use crate::handoff::{Checkpoint, checkpoint, complete_lines};
use crate::prompts;
use serde::{Deserialize, Serialize};

const MAX_PARTS: u8 = 4;
const MAX_CALLS: u8 = 12;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    Create,
    Edit,
    Member,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    Once,
    Repair,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Passed,
    Failed,
    Unavailable,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    CompactDraft {
        attempt: u8,
        part: u8,
        level: u8,
    },
    Generate {
        purpose: Purpose,
        strategy: Strategy,
        max_repairs: u8,
    },
    GenerateGuided {
        #[serde(deserialize_with = "crate::workflow::label")]
        purpose: Purpose,
        #[serde(deserialize_with = "crate::workflow::label")]
        strategy: Strategy,
        max_repairs: u8,
        #[serde(deserialize_with = "crate::workflow::label")]
        profile: prompts::DraftProfile,
        #[serde(deserialize_with = "crate::workflow::label")]
        style: prompts::Style,
        diagnostic: bool,
    },
    Submit {
        raw: String,
        truncated: bool,
    },
    Inspected {
        verdict: Verdict,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    ReducedDraft {
        attempt: u8,
        part: u8,
        level: u8,
        checkpoint: Checkpoint,
    },
    Draft {
        attempt: u8,
        part: u8,
        invalid: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        guide: Option<Box<prompts::Draft>>,
        checkpoint: Option<Checkpoint>,
    },
    Verify {
        source: String,
    },
    Assembled {
        source: String,
    },
    Complete {},
    Failed {
        code: &'static str,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Output {
    source: String,
}

struct Attempt {
    writing: Option<prompts::Writing>,
    reductions: u8,
    purpose: Purpose,
    max_repairs: u8,
    max_parts: u8,
    attempt: u8,
    part: u8,
    calls: u8,
    prefix: String,
    verifying: bool,
}

impl Attempt {
    fn next(&mut self, invalid: bool) -> Result<Response, &'static str> {
        if self.calls >= MAX_CALLS {
            return Err("step_limit");
        }
        self.calls += 1;
        self.part += 1;
        self.reductions = 0;
        Ok(Response::Draft {
            attempt: self.attempt,
            part: self.part,
            invalid,
            guide: self
                .writing
                .map(|spec| Box::new(spec.draft(self.attempt, self.part))),
            checkpoint: (!self.prefix.is_empty()).then(|| checkpoint(&self.prefix)),
        })
    }

    fn retry(&mut self, invalid: bool) -> Result<Response, &'static str> {
        if self.attempt >= self.max_repairs {
            return Err(if invalid {
                "invalid_output"
            } else {
                "check_failed"
            });
        }
        self.attempt += 1;
        self.verifying = false;
        self.part = 0;
        self.prefix.clear();
        self.next(invalid)
    }

    fn submit(&mut self, raw: String, truncated: bool) -> Result<Response, &'static str> {
        if raw.encode_utf16().count() > 65_536 {
            return Err("output_limit");
        }
        let chunk = if truncated {
            if self.part >= self.max_parts {
                return Err("part_limit");
            }
            complete_lines(&raw).ok_or("incomplete_line")?
        } else {
            // serde can also deserialize a struct from a positional array.
            // The model contract is a closed JSON object, never an array.
            if !raw.trim_start().starts_with('{') {
                return self.retry(true);
            }
            match serde_json::from_str::<Output>(&raw) {
                Ok(output) if !output.source.contains('\0') => output.source,
                _ => return self.retry(true),
            }
        };
        if !self.prefix.is_empty() {
            // Match JS slice(0, 100) even when the boundary splits a surrogate pair.
            let beginning: Vec<u16> = self.prefix.encode_utf16().take(100).collect();
            if chunk.trim().is_empty()
                || chunk.encode_utf16().take(beginning.len()).eq(beginning)
                || self.prefix.ends_with(&chunk)
            {
                return Err("no_progress");
            }
        }
        if self.prefix.encode_utf16().count() + chunk.encode_utf16().count() > FILE_UNITS {
            return Err("file_too_large");
        }
        self.prefix.push_str(&chunk);
        if truncated {
            return self.next(false);
        }
        let source = std::mem::take(&mut self.prefix);
        if self.purpose == Purpose::Member {
            Ok(Response::Assembled { source })
        } else {
            self.verifying = true;
            Ok(Response::Verify { source })
        }
    }

    fn handle(&mut self, req: Request) -> Result<Response, &'static str> {
        match req {
            Request::CompactDraft {
                attempt,
                part,
                level,
            } if !self.verifying
                && !self.prefix.is_empty()
                && self.attempt == attempt
                && self.part == part
                && level == self.reductions + 1
                && level <= crate::context::MAX_REDUCTIONS =>
            {
                self.reductions = level;
                let mut checkpoint = checkpoint(&self.prefix);
                checkpoint.reduce(level);
                Ok(Response::ReducedDraft {
                    attempt,
                    part,
                    level,
                    checkpoint,
                })
            }
            Request::Submit { raw, truncated } if !self.verifying => self.submit(raw, truncated),
            Request::Inspected { verdict } if self.verifying => match verdict {
                Verdict::Failed => self.retry(false),
                Verdict::Unavailable if self.purpose == Purpose::Edit => Err("check_unavailable"),
                Verdict::Passed | Verdict::Unavailable => Ok(Response::Complete {}),
            },
            _ => Err("invalid_state"),
        }
    }
}

#[derive(Default)]
pub struct Generation {
    current: Option<Attempt>,
    closed: bool,
}

impl Generation {
    pub fn handle(&mut self, req: Request) -> Response {
        let response = self
            .dispatch(req)
            .unwrap_or_else(|code| Response::Failed { code });
        if matches!(
            response,
            Response::Failed { .. } | Response::Complete {} | Response::Assembled { .. }
        ) {
            self.closed = true;
            self.current = None;
        }
        response
    }

    fn dispatch(&mut self, req: Request) -> Result<Response, &'static str> {
        if self.closed {
            return Err("closed");
        }
        if let Some(attempt) = &mut self.current {
            return attempt.handle(req);
        }
        let (purpose, strategy, max_repairs, writing) = match req {
            Request::Generate {
                purpose,
                strategy,
                max_repairs,
            } => (purpose, strategy, max_repairs, None),
            Request::GenerateGuided {
                purpose,
                strategy,
                max_repairs,
                profile,
                style,
                diagnostic,
            } => {
                if (style == prompts::Style::GameProbe && purpose != Purpose::Create)
                    || (style == prompts::Style::Traceback && purpose != Purpose::Edit)
                {
                    return Err("invalid_style");
                }
                (
                    purpose,
                    strategy,
                    max_repairs,
                    Some(prompts::Writing {
                        profile,
                        style,
                        diagnostic,
                    }),
                )
            }
            _ => return Err("invalid_start"),
        };
        if max_repairs > 5
            || ((strategy == Strategy::Once || purpose == Purpose::Member) && max_repairs > 0)
        {
            return Err("invalid_limits");
        }
        let mut attempt = Attempt {
            writing,
            reductions: 0,
            purpose,
            max_repairs,
            max_parts: if strategy == Strategy::Once {
                1
            } else {
                MAX_PARTS
            },
            attempt: 0,
            part: 0,
            calls: 0,
            prefix: String::new(),
            verifying: false,
        };
        let response = attempt.next(false)?;
        self.current = Some(attempt);
        Ok(response)
    }
}
