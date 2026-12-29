//! Queue reconciliation from host evidence alone. A persisted row cannot
//! start a job or repeat file publication. The host validates each receipt
//! and retains all identifiers, history, file references and error messages.

use serde::{Deserialize, Serialize};
use std::cmp::Reverse;

pub(crate) const CAPACITY: usize = 64;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    QueueControl { input: crate::queue::Command },
    Recover { rows: Vec<Row> },
    Resolve { facts: Facts },
    Observe { rows: Vec<Snapshot> },
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Queued,
    Running,
    Unknown,
    Paused,
    Completed,
    NeedsInput,
    Failed,
    Cancelled,
}

/// Only a result already verified by the host can link a row to a saved turn.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(try_from = "String")]
pub enum Committed {
    Completed,
    NeedsInput,
    Failed,
}

// Embedded serde tags can otherwise accept a numeric variant index or a
// singleton object. Neither is evidence for linking a stored result.
impl TryFrom<String> for Committed {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "completed" => Ok(Self::Completed),
            "needs_input" => Ok(Self::NeedsInput),
            "failed" => Ok(Self::Failed),
            _ => Err("invalid committed state"),
        }
    }
}

/// Read-only evidence. The host retains the receipt, turn and journal contents.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub state: State,
    #[serde(deserialize_with = "Option::deserialize")]
    pub committed: Option<Committed>,
    pub pending: bool,
    /// Milliseconds since the epoch, representable exactly by the JS host.
    pub updated_at: u64,
}

/// A display state and a zero-based position in the original snapshot.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Entry {
    pub index: usize,
    pub state: State,
    pub linked: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Row {
    pub state: State,
    pub receipt: bool,
    pub pending: bool,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Facts {
    pub receipt: bool,
    pub pending: bool,
    pub ambiguous: bool,
    pub aborted: bool,
    pub error: bool,
    /// Zero when the host has no status code.
    pub status: u16,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Controlled { decision: crate::queue::Decision },
    Recovered { actions: Vec<Action> },
    Resolved { action: Action },
    Observed { entries: Vec<Entry> },
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Keep,
    Receipt,
    Pause,
    Unknown,
    Cancel,
    Fail,
}

fn recover(row: Row) -> Action {
    match row.state {
        State::Running | State::Queued | State::Unknown if row.receipt => Action::Receipt,
        State::Running => Action::Unknown,
        State::Queued if row.pending => Action::Unknown,
        State::Queued => Action::Pause,
        State::Unknown
        | State::Paused
        | State::Completed
        | State::NeedsInput
        | State::Failed
        | State::Cancelled => Action::Keep,
    }
}

fn resolve(facts: Facts) -> Action {
    // Cancellation and transport failures may arrive after publication.
    if facts.receipt {
        Action::Receipt
    } else if facts.pending || facts.ambiguous {
        Action::Unknown
    } else if facts.aborted {
        Action::Cancel
    } else if matches!(facts.status, 409 | 412) {
        Action::Pause
    } else if !facts.error && facts.status == 0 {
        Action::Unknown
    } else {
        Action::Fail
    }
}

/// Project a live journal for display without recovering or starting jobs.
/// A confirmed receipt wins over stale lifecycle flags. An unfinished write
/// may still belong to a running worker. Keep running and queued jobs in
/// journal order, then show all other states newest first, preserving ties.
pub fn observe(rows: &[Snapshot]) -> Option<Vec<Entry>> {
    if rows.len() > CAPACITY || rows.iter().any(|row| row.updated_at > MAX_SAFE_INTEGER) {
        return None;
    }
    let mut entries: Vec<_> = rows
        .iter()
        .enumerate()
        .map(|(index, row)| {
            let state = match (row.committed, row.state) {
                (Some(Committed::Completed), _) => State::Completed,
                (Some(Committed::NeedsInput), _) => State::NeedsInput,
                (Some(Committed::Failed), _) => State::Failed,
                (None, State::Running) => State::Running,
                (None, State::Completed | State::NeedsInput) => State::Unknown,
                (None, _) if row.pending => State::Unknown,
                (None, state) => state,
            };
            Entry {
                index,
                state,
                linked: row.committed.is_some(),
            }
        })
        .collect();
    entries.sort_by_key(|entry| match entry.state {
        State::Running => (0, Reverse(0)),
        State::Queued => (1, Reverse(0)),
        _ => (2, Reverse(rows[entry.index].updated_at)),
    });
    Some(entries)
}

/// Reject an oversized snapshot as a whole so indexes stay aligned with the
/// journal. Only recovery produces a per-row action list in original order.
pub fn decide(event: Request) -> Option<Response> {
    match event {
        Request::QueueControl { input } => {
            crate::queue::decide(input).map(|decision| Response::Controlled { decision })
        }
        Request::Recover { rows } if rows.len() <= CAPACITY => Some(Response::Recovered {
            actions: rows.into_iter().map(recover).collect(),
        }),
        Request::Recover { .. } => None,
        Request::Resolve { facts } => Some(Response::Resolved {
            action: resolve(facts),
        }),
        Request::Observe { rows } => observe(&rows).map(|entries| Response::Observed { entries }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EMPTY: Facts = Facts {
        receipt: false,
        pending: false,
        ambiguous: false,
        aborted: false,
        error: false,
        status: 0,
    };

    #[test]
    fn observation_orders_by_display_state_and_preserves_fifo_and_recency_ties() {
        let wire = json!({"type":"observe","rows":[
            {"state":"queued","committed":null,"pending":false,"updatedAt":1},
            {"state":"completed","committed":null,"pending":false,"updatedAt":90},
            {"state":"running","committed":null,"pending":true,"updatedAt":2},
            {"state":"cancelled","committed":"needs_input","pending":true,"updatedAt":100},
            {"state":"running","committed":null,"pending":false,"updatedAt":9},
            {"state":"queued","committed":null,"pending":false,"updatedAt":60},
            {"state":"queued","committed":null,"pending":true,"updatedAt":100},
            {"state":"running","committed":"completed","pending":true,"updatedAt":80},
            {"state":"failed","committed":null,"pending":false,"updatedAt":100}
        ]});
        let response = decide(serde_json::from_value(wire).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "type":"observed","entries":[
                    {"index":2,"state":"running","linked":false},
                    {"index":4,"state":"running","linked":false},
                    {"index":0,"state":"queued","linked":false},
                    {"index":5,"state":"queued","linked":false},
                    {"index":3,"state":"needs_input","linked":true},
                    {"index":6,"state":"unknown","linked":false},
                    {"index":8,"state":"failed","linked":false},
                    {"index":1,"state":"unknown","linked":false},
                    {"index":7,"state":"completed","linked":true}
                ]
            })
        );
    }

    #[test]
    fn observation_distinguishes_missing_receipts_from_live_writes() {
        use State::*;
        for (state, saved, writing) in [
            (Running, Running, Running),
            (Queued, Queued, Unknown),
            (Paused, Paused, Unknown),
            (Cancelled, Cancelled, Unknown),
            (Failed, Failed, Unknown),
            (Unknown, Unknown, Unknown),
            (Completed, Unknown, Unknown),
            (NeedsInput, Unknown, Unknown),
        ] {
            for pending in [false, true] {
                for (committed, expected) in [
                    (None, if pending { writing } else { saved }),
                    (Some(Committed::Completed), Completed),
                    (Some(Committed::NeedsInput), NeedsInput),
                    (Some(Committed::Failed), Failed),
                ] {
                    let row = Snapshot {
                        state,
                        committed,
                        pending,
                        updated_at: 0,
                    };
                    assert_eq!(
                        observe(&[row]),
                        Some(vec![Entry {
                            index: 0,
                            state: expected,
                            linked: committed.is_some()
                        }])
                    );
                }
            }
        }
    }

    #[test]
    fn observation_validates_the_entire_snapshot_before_returning_any_entries() {
        let row = Snapshot {
            state: State::Running,
            committed: None,
            pending: false,
            updated_at: MAX_SAFE_INTEGER,
        };
        assert_eq!(observe(&[]), Some(vec![]));
        assert_eq!(observe(&[row; 64]).unwrap().len(), 64);
        assert!(
            decide(Request::Observe {
                rows: vec![row; 65]
            })
            .is_none()
        );
        let bad = Snapshot {
            updated_at: MAX_SAFE_INTEGER + 1,
            ..row
        };
        assert!(
            decide(Request::Observe {
                rows: vec![row, bad]
            })
            .is_none()
        );
        let event = |row| json!({"type":"observe","rows":[row]});
        for invalid in [
            json!({"state":"queued","committed":"running","pending":false,"updatedAt":0}),
            json!({"state":"queued","committed":0,"pending":false,"updatedAt":0}),
            json!({"state":"queued","committed":{"failed":null},"pending":false,"updatedAt":0}),
            json!({"state":"queued","committed":null,"pending":false,"updatedAt":-1}),
            json!({"state":"queued","committed":null,"pending":false,"updatedAt":1.5}),
            json!({"state":"queued","pending":false,"updatedAt":0}),
            json!({"state":"queued","committed":null,"pending":false,"updatedAt":0,"id":"private"}),
        ] {
            assert!(serde_json::from_value::<Request>(event(invalid)).is_err());
        }
    }

    #[test]
    fn recovery_preserves_order_and_prefers_receipts_to_pending_writes() {
        let wire = json!({"type": "recover", "rows": [
            {"state": "running", "receipt": false, "pending": false},
            {"state": "queued", "receipt": false, "pending": false},
            {"state": "queued", "receipt": false, "pending": true},
            {"state": "unknown", "receipt": false, "pending": true},
            {"state": "unknown", "receipt": true, "pending": false},
            {"state": "running", "receipt": true, "pending": true},
            {"state": "queued", "receipt": true, "pending": true}
        ]});
        let response = decide(serde_json::from_value(wire).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "type": "recovered",
                "actions": ["unknown", "pause", "unknown", "keep", "receipt", "receipt", "receipt"]
            })
        );
    }

    #[test]
    fn settled_and_paused_rows_never_resume() {
        for state in [
            State::Paused,
            State::Completed,
            State::NeedsInput,
            State::Failed,
            State::Cancelled,
        ] {
            for receipt in [false, true] {
                for pending in [false, true] {
                    assert_eq!(
                        recover(Row {
                            state,
                            receipt,
                            pending
                        }),
                        Action::Keep
                    );
                }
            }
        }
        assert_eq!(
            recover(Row {
                state: State::Unknown,
                receipt: false,
                pending: false
            }),
            Action::Keep
        );
    }

    #[test]
    fn a_commit_or_ambiguous_write_takes_precedence_over_cancellation() {
        let cancelled = Facts {
            aborted: true,
            error: true,
            status: 409,
            ..EMPTY
        };
        assert_eq!(resolve(cancelled), Action::Cancel);
        for pending in [false, true] {
            for ambiguous in [false, true] {
                let evidence = Facts {
                    pending,
                    ambiguous,
                    ..cancelled
                };
                assert_eq!(
                    resolve(Facts {
                        receipt: true,
                        ..evidence
                    }),
                    Action::Receipt
                );
                if pending || ambiguous {
                    assert_eq!(resolve(evidence), Action::Unknown);
                }
            }
        }
    }

    #[test]
    fn conflicts_pause_and_silence_never_implies_success() {
        for status in [409, 412] {
            for error in [true, false] {
                assert_eq!(
                    resolve(Facts {
                        status,
                        error,
                        ..EMPTY
                    }),
                    Action::Pause
                );
            }
        }
        assert_eq!(
            resolve(Facts {
                error: true,
                ..EMPTY
            }),
            Action::Fail
        );
        for status in [200, 400, 500] {
            assert_eq!(resolve(Facts { status, ..EMPTY }), Action::Fail);
        }
        let response = decide(Request::Resolve { facts: EMPTY }).unwrap();
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({"type":"resolved","action":"unknown"})
        );
    }

    #[test]
    fn recovery_limit_applies_to_the_entire_snapshot() {
        let queued = Row {
            state: State::Queued,
            receipt: false,
            pending: false,
        };
        for size in [0, 64] {
            assert_eq!(
                decide(Request::Recover {
                    rows: vec![queued; size]
                }),
                Some(Response::Recovered {
                    actions: vec![Action::Pause; size]
                })
            );
        }
        assert_eq!(
            decide(Request::Recover {
                rows: vec![queued; 65]
            }),
            None
        );
    }

    #[test]
    fn rejects_unknown_states_private_data_and_invalid_evidence() {
        for row in [
            json!({"state":"new","receipt":false,"pending":true}),
            json!({"state":"queued","receipt":false,"pending":true,"request":"private"}),
            json!({"state":"running","receipt":"true","pending":false}),
            json!({"state":"paused","pending":false}),
        ] {
            let wire = json!({"type":"recover","rows":[row]});
            assert!(serde_json::from_value::<Request>(wire).is_err());
        }
        let mut facts = json!({
            "receipt":false, "pending":false, "ambiguous":false, "aborted":true,
            "error":true, "status":0
        });
        let event = |facts| json!({"type":"resolve","facts":facts});
        assert!(serde_json::from_value::<Request>(event(facts.clone())).is_ok());
        for status in [-1, 65_536] {
            facts["status"] = json!(status);
            assert!(serde_json::from_value::<Request>(event(facts.clone())).is_err());
        }
        facts["status"] = json!(0);
        facts["message"] = json!("private");
        assert!(serde_json::from_value::<Request>(event(facts)).is_err());
    }
}
