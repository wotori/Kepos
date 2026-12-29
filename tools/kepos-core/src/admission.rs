//! Admission for one model call within a shared owner task. The host owns
//! the cumulative counters, cancellation, deadline and sequential execution.

use serde::{Deserialize, Serialize};

const MAX_CALLS: u64 = 12;
const MAX_OUTPUT: u64 = 32_768;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Probe {
    pub calls: u64,
    pub output: u64,
    pub max_calls: u64,
    pub max_output: u64,
    pub requested: u64,
    pub power_limit: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Decision {
    Allow { limit: u64 },
    CallsExhausted {},
    TokensExhausted {},
    InvalidBudget {},
}

pub fn admit(probe: Probe) -> Decision {
    if probe.max_calls > MAX_CALLS
        || probe.max_output > MAX_OUTPUT
        || probe.requested > MAX_SAFE_INTEGER
        || probe.power_limit > MAX_SAFE_INTEGER
    {
        return Decision::InvalidBudget {};
    }
    // A previous response may have overrun its allowance. Reject before
    // subtraction, even when the call budget is also exhausted.
    if probe.output > probe.max_output {
        return Decision::TokensExhausted {};
    }
    if probe.calls >= probe.max_calls {
        return Decision::CallsExhausted {};
    }
    let remaining = probe.max_output - probe.output;
    let limit = remaining.min(probe.requested).min(probe.power_limit);
    if limit == 0 {
        Decision::TokensExhausted {}
    } else {
        Decision::Allow { limit }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const INITIAL: Probe = Probe {
        calls: 0,
        output: 0,
        max_calls: MAX_CALLS,
        max_output: MAX_OUTPUT,
        requested: 4_096,
        power_limit: 4_096,
    };

    #[test]
    fn cumulative_output_limits_later_calls_in_the_same_task() {
        let mut probe = Probe {
            max_output: 22,
            power_limit: 10,
            ..INITIAL
        };
        for (requested, allowed, used) in [(4, 4, 3), (16, 10, 8), (9, 9, 8), (20, 3, 3)] {
            probe.requested = requested;
            assert_eq!(admit(probe), Decision::Allow { limit: allowed });
            probe.calls += 1;
            probe.output += used;
        }
        assert_eq!(admit(probe), Decision::TokensExhausted {});
    }

    #[test]
    fn no_extra_call_after_the_last_allowed_request() {
        let last = Probe {
            calls: 11,
            output: 32_767,
            ..INITIAL
        };
        assert_eq!(admit(last), Decision::Allow { limit: 1 });
        for probe in [
            Probe {
                max_calls: 0,
                ..INITIAL
            },
            Probe {
                calls: 2,
                max_calls: 2,
                ..INITIAL
            },
            Probe {
                calls: 12,
                output: MAX_OUTPUT,
                ..INITIAL
            },
            Probe {
                calls: u64::MAX,
                ..INITIAL
            },
        ] {
            assert_eq!(admit(probe), Decision::CallsExhausted {});
        }
    }

    #[test]
    fn rejects_zero_allowances_and_provider_overruns_without_underflow() {
        for probe in [
            Probe {
                requested: 0,
                ..INITIAL
            },
            Probe {
                power_limit: 0,
                ..INITIAL
            },
            Probe {
                max_output: 0,
                ..INITIAL
            },
            Probe {
                output: 301,
                max_output: 300,
                ..INITIAL
            },
            Probe {
                output: u64::MAX,
                calls: MAX_CALLS,
                ..INITIAL
            },
        ] {
            assert_eq!(admit(probe), Decision::TokensExhausted {});
        }
    }

    #[test]
    fn checks_task_caps_and_safe_integer_bounds_before_taking_the_minimum() {
        let max = MAX_SAFE_INTEGER;
        assert_eq!(
            admit(Probe {
                requested: max,
                power_limit: max,
                ..INITIAL
            }),
            Decision::Allow { limit: MAX_OUTPUT }
        );
        for probe in [
            Probe {
                max_calls: MAX_CALLS + 1,
                ..INITIAL
            },
            Probe {
                max_output: MAX_OUTPUT + 1,
                ..INITIAL
            },
            Probe {
                requested: max + 1,
                ..INITIAL
            },
            Probe {
                power_limit: max + 1,
                ..INITIAL
            },
        ] {
            assert_eq!(admit(probe), Decision::InvalidBudget {});
        }
    }

    #[test]
    fn transport_uses_numeric_counters_only() {
        let mut wire = json!({
            "calls": 1, "output": 90, "max_calls": 3,
            "max_output": 100, "requested": 40, "power_limit": 30
        });
        let probe: Probe = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(admit(probe)).unwrap(),
            json!({"type":"allow","limit":10})
        );
        wire["prompt"] = json!("not accepted");
        assert!(serde_json::from_value::<Probe>(wire).is_err());
    }
}
