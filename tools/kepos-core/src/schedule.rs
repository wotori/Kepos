//! Plan one FIFO step from an ordered snapshot of a single host's queue.
//! The host resolves branch identity and live outputs. Only earlier positions
//! may be dependencies, so a valid snapshot cannot contain a cycle.

use crate::jobs::{CAPACITY, State};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Schedule { rows: Vec<Row> },
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Row {
    pub state: State,
    pub output: bool,
    pub source: Source,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Source {
    None {},
    Stale {},
    Previous { index: usize },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Idle {},
    Dispatch {
        index: usize,
        previous: Option<usize>,
    },
    PauseDependency {
        index: usize,
    },
}

/// Validate the entire snapshot before returning even an idle decision.
/// A missing dependency pauses the first queued job, without skipping ahead.
pub fn decide(event: Request) -> Option<Response> {
    let Request::Schedule { rows } = event;
    if rows.len() > CAPACITY {
        return None;
    }
    let mut running = false;
    let mut first = None;
    for (position, row) in rows.iter().enumerate() {
        if matches!(row.source, Source::Previous { index } if index >= position) {
            return None;
        }
        match row.state {
            State::Running if running => return None,
            State::Running => running = true,
            State::Queued if first.is_none() => first = Some(position),
            _ => {}
        }
    }

    let Some(index) = first.filter(|_| !running) else {
        return Some(Response::Idle {});
    };
    let previous = match rows[index].source {
        Source::None {} => None,
        Source::Previous { index: p }
            if matches!(rows[p].state, State::Completed) && rows[p].output =>
        {
            Some(p)
        }
        Source::Stale {} | Source::Previous { .. } => {
            return Some(Response::PauseDependency { index });
        }
    };
    Some(Response::Dispatch { index, previous })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const QUEUED: Row = Row {
        state: State::Queued,
        output: false,
        source: Source::None {},
    };

    fn linked(index: usize) -> Row {
        Row {
            source: Source::Previous { index },
            ..QUEUED
        }
    }

    fn plan(rows: &[Row]) -> Option<Response> {
        decide(Request::Schedule {
            rows: rows.to_vec(),
        })
    }

    #[test]
    fn only_a_completed_predecessor_with_live_output_can_supply_a_dependency() {
        for state in [
            State::Queued,
            State::Running,
            State::Unknown,
            State::Paused,
            State::Completed,
            State::NeedsInput,
            State::Failed,
            State::Cancelled,
        ] {
            for output in [false, true] {
                let previous = Row {
                    state,
                    output,
                    ..QUEUED
                };
                let expected = match state {
                    State::Running => Response::Idle {},
                    State::Queued => Response::Dispatch {
                        index: 0,
                        previous: None,
                    },
                    State::Completed if output => Response::Dispatch {
                        index: 1,
                        previous: Some(0),
                    },
                    _ => Response::PauseDependency { index: 1 },
                };
                assert_eq!(plan(&[previous, linked(0), QUEUED]), Some(expected));
            }
        }
    }

    #[test]
    fn stale_head_blocks_later_jobs_and_running_anywhere_blocks_dispatch() {
        let stale = Row {
            source: Source::Stale {},
            ..QUEUED
        };
        let running = Row {
            state: State::Running,
            ..QUEUED
        };
        assert_eq!(
            plan(&[stale, QUEUED]),
            Some(Response::PauseDependency { index: 0 })
        );
        assert_eq!(
            plan(&[QUEUED, stale]),
            Some(Response::Dispatch {
                index: 0,
                previous: None
            })
        );
        assert_eq!(plan(&[stale, QUEUED, running]), Some(Response::Idle {}));
        assert_eq!(plan(&[QUEUED, running, running]), None);
    }

    #[test]
    fn invalid_links_in_any_row_reject_the_whole_snapshot() {
        let running = Row {
            state: State::Running,
            ..QUEUED
        };
        for index in [1, 2, usize::MAX] {
            let invalid = Row {
                state: State::Cancelled,
                ..linked(index)
            };
            assert_eq!(plan(&[QUEUED, invalid, QUEUED]), None);
            assert_eq!(plan(&[running, invalid]), None);
        }
        assert_eq!(plan(&[linked(0)]), None);
    }

    #[test]
    fn capacity_and_zero_based_positions_include_non_queued_rows() {
        assert_eq!(plan(&[]), Some(Response::Idle {}));
        let done = Row {
            state: State::Completed,
            output: true,
            ..QUEUED
        };
        let mut rows = vec![done; 64];
        assert_eq!(plan(&rows), Some(Response::Idle {}));
        rows[63] = linked(11);
        assert_eq!(
            plan(&rows),
            Some(Response::Dispatch {
                index: 63,
                previous: Some(11)
            })
        );
        rows.push(done);
        assert_eq!(plan(&rows), None);
    }

    #[test]
    fn wire_contract_is_strict_and_always_reports_previous_on_dispatch() {
        let row = json!({"state":"queued","output":false,"source":{"kind":"none"}});
        let wire = |row| json!({"type":"schedule","rows":[row]});
        let answer = |request| {
            let event: Request = serde_json::from_value(request).unwrap();
            serde_json::to_value(decide(event).unwrap()).unwrap()
        };
        assert_eq!(
            answer(wire(row.clone())),
            json!({"type":"dispatch","index":0,"previous":null})
        );
        assert_eq!(
            answer(json!({"type":"schedule","rows":[
                {"state":"completed","output":true,"source":{"kind":"none"}},
                {"state":"queued","output":false,"source":{"kind":"previous","index":0}}
            ]})),
            json!({"type":"dispatch","index":1,"previous":0})
        );
        assert_eq!(
            answer(wire(
                json!({"state":"queued","output":false,"source":{"kind":"stale"}})
            )),
            json!({"type":"pause_dependency","index":0})
        );
        for source in [
            json!({"kind":"none","index":0}),
            json!({"kind":"stale","name":"private"}),
            json!({"kind":"previous"}),
            json!({"kind":"previous","index":-1}),
            json!({"kind":"previous","index":"0"}),
            json!({"kind":"unknown"}),
        ] {
            let mut invalid = row.clone();
            invalid["source"] = source;
            assert!(serde_json::from_value::<Request>(wire(invalid)).is_err());
        }
        for request in [
            json!({"type":"schedule","rows":[],"extra":true}),
            wire(json!({"state":"queued","source":{"kind":"none"}})),
            wire(json!({"state":"unknown_state","output":true,"source":{"kind":"none"}})),
            wire(json!({"state":"queued","output":0,"source":{"kind":"none"}})),
            wire(json!({"state":"queued","output":true,"source":{"kind":"none"},"id":"private"})),
        ] {
            assert!(serde_json::from_value::<Request>(request).is_err());
        }
    }
}
