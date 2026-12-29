//! Token reservation for one inference. The adapter retains the messages
//! and counts them again after removing each complete historical pair.

use serde::{Deserialize, Serialize};

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MIN_REPLY: u64 = 160;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Probe {
    pub capacity: u64,
    pub requested: u64,
    pub input: u64,
    /// Only consecutive user/assistant pairs eligible for eviction.
    /// Instructions and the current request are never counted here.
    pub remaining_pairs: u16,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Decision {
    DropPair {},
    Fit { limit: u64 },
    TooLong {},
}

/// Only for an editor observation or a continuation checkpoint that can
/// shrink without dropping the actual task. The host recounts each new
/// view. Once no smaller view is available, use ordinary reservation.
pub fn reserve_tool(probe: Probe) -> Option<Decision> {
    let decision = reserve(probe);
    if probe.remaining_pairs != 0
        || probe.capacity == 0
        || probe.requested == 0
        || [probe.capacity, probe.requested, probe.input]
            .into_iter()
            .any(|n| n > MAX_SAFE_INTEGER)
    {
        return Some(decision);
    }
    // Keep room for a structured tool call. Do not trade away a useful
    // window merely to fill the model's entire output allowance.
    let goal = probe
        .requested
        .min(384)
        .min((probe.capacity / 3).max(MIN_REPLY));
    match decision {
        Decision::TooLong {} => None,
        Decision::Fit { limit } if limit < goal => None,
        other => Some(other),
    }
}

/// Reserve at most half the context before evicting history. The final
/// reply can use all free space up to the requested maximum.
pub fn reserve(probe: Probe) -> Decision {
    let Probe {
        capacity,
        requested,
        input,
        remaining_pairs,
    } = probe;
    if capacity == 0
        || requested == 0
        || capacity > MAX_SAFE_INTEGER
        || requested > MAX_SAFE_INTEGER
        || input > MAX_SAFE_INTEGER
    {
        return Decision::TooLong {};
    }

    let target = requested.min(capacity / 2);
    // Compare by subtraction so even an overfull prompt needs no addition
    // above JavaScript's safe integer range.
    if remaining_pairs > 0 && input > capacity - target {
        return Decision::DropPair {};
    }
    let limit = requested.min(capacity.saturating_sub(input));
    if limit < requested.min(MIN_REPLY) {
        Decision::TooLong {}
    } else {
        Decision::Fit { limit }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn decide(capacity: u64, requested: u64, input: u64, remaining_pairs: u16) -> Decision {
        reserve(Probe {
            capacity,
            requested,
            input,
            remaining_pairs,
        })
    }

    #[test]
    fn drop_one_pair_then_decide_again_using_the_new_count() {
        for capacity in [2_048, 8_192] {
            let requested = 300;
            let boundary = capacity - requested;
            assert_eq!(
                decide(capacity, requested, capacity + 9, 2),
                Decision::DropPair {}
            );
            assert_eq!(
                decide(capacity, requested, boundary + 1, 1),
                Decision::DropPair {}
            );
            assert_eq!(
                decide(capacity, requested, boundary, 1),
                Decision::Fit { limit: 300 }
            );
            assert_eq!(
                decide(capacity, requested, boundary + 1, 0),
                Decision::Fit { limit: 299 }
            );
        }
    }

    #[test]
    fn long_replies_keep_history_when_half_the_window_is_free() {
        for requested in [2_049, 4_096, MAX_SAFE_INTEGER] {
            assert_eq!(decide(2_049, requested, 1_026, 1), Decision::DropPair {});
            assert_eq!(
                decide(2_049, requested, 1_025, 1),
                Decision::Fit { limit: 1_024 }
            );
            assert_eq!(
                decide(2_049, requested, 200, 1),
                Decision::Fit { limit: 1_849 }
            );
        }
    }

    #[test]
    fn immutable_prompt_must_leave_the_minimum_reply_or_shorter_request() {
        for requested in [1, 100, 160, 4_096] {
            let floor = requested.min(160);
            let input = 2_048 - floor;
            assert_eq!(
                decide(2_048, requested, input, 0),
                Decision::Fit { limit: floor }
            );
            assert_eq!(decide(2_048, requested, input + 1, 0), Decision::TooLong {});
        }
        assert_eq!(decide(2_048, 1, 2_049, 0), Decision::TooLong {});
    }

    #[test]
    fn counters_must_be_safe_on_the_javascript_side() {
        assert_eq!(decide(0, 100, 0, 1), Decision::TooLong {});
        assert_eq!(decide(1, 0, 0, 1), Decision::TooLong {});
        for invalid in [MAX_SAFE_INTEGER + 1, u64::MAX] {
            assert_eq!(decide(invalid, 100, 0, 0), Decision::TooLong {});
            assert_eq!(decide(1_000, invalid, 0, 0), Decision::TooLong {});
            assert_eq!(decide(1_000, 100, invalid, 1), Decision::TooLong {});
        }
        let max = MAX_SAFE_INTEGER;
        assert_eq!(decide(max, max, max, u16::MAX), Decision::DropPair {});
        assert_eq!(decide(max, max, 0, 0), Decision::Fit { limit: max });
    }

    #[test]
    fn protocol_uses_only_numeric_metadata_and_closed_decisions() {
        let wire = json!({"capacity": 512, "requested": 200, "input": 310, "remaining_pairs": 1});
        let probe: Probe = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(reserve(probe)).unwrap(),
            json!({"type": "fit", "limit": 200})
        );
        assert_eq!(
            serde_json::to_value(Decision::DropPair {}).unwrap(),
            json!({"type": "drop_pair"})
        );
        assert_eq!(
            serde_json::to_value(Decision::TooLong {}).unwrap(),
            json!({"type": "too_long"})
        );
        for (field, invalid) in [
            ("text", json!("not accepted")),
            ("remaining_pairs", json!(65_536)),
            ("input", json!(-1)),
            ("requested", json!(1.5)),
        ] {
            let mut bad = wire.clone();
            bad[field] = invalid;
            assert!(serde_json::from_value::<Probe>(bad).is_err());
        }
    }
}
