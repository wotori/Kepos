//! Deterministic, bounded trait changes shared by the private companion and
//! game hosts. Only a committed exchange advances the fractional counters.
//! Store the result alongside the host's checkpoint, never in the prompt.
use super::{Action, Drive, Profile};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Traits {
    pub empathy: u8,
    pub resolve: u8,
    pub curiosity: u8,
}

impl From<Profile> for Traits {
    fn from(p: Profile) -> Self {
        Self {
            empathy: p.empathy,
            resolve: p.resolve,
            curiosity: p.curiosity,
        }
    }
}

impl Traits {
    pub fn profile(self, drive: Drive) -> Profile {
        Profile {
            drive,
            empathy: self.empathy,
            resolve: self.resolve,
            curiosity: self.curiosity,
        }
    }

    /// The immutable base limits cumulative drift to 20 points per trait.
    pub fn within(self, base: Self) -> bool {
        let in_range = |n: u8, anchor: u8| n <= 100 && anchor <= 100 && n.abs_diff(anchor) <= 20;
        in_range(self.empathy, base.empathy)
            && in_range(self.resolve, base.resolve)
            && in_range(self.curiosity, base.curiosity)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Growth {
    pub base: Traits,
    pub plasticity: u8,
    /// Fractional points in hundredths, in empathy, resolve, curiosity order.
    pub carry: [i16; 3],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Evolution {
    pub traits: Traits,
    pub carry: [i16; 3],
}

fn influence(action: Action) -> [i16; 3] {
    match action {
        Action::Ask => [0, 0, 1],
        Action::Help => [1, 0, 0],
        Action::Press => [-1, 1, 0],
        Action::Resist => [0, 1, -1],
        Action::Reconcile => [1, -1, 0],
    }
}

impl Growth {
    pub fn valid(self, current: Traits) -> bool {
        self.plasticity <= 100
            && current.within(self.base)
            && self.carry.iter().all(|v| (-99..=99).contains(v))
    }

    /// The character's own response has twice the weight of the incoming
    /// signal. Invalid persisted state produces no update.
    pub fn evolve(self, current: Traits, signal: Action, response: Action) -> Option<Evolution> {
        if !self.valid(current) {
            return None;
        }
        let incoming = influence(signal);
        let outgoing = influence(response);
        let mut carry = self.carry;
        let mut adapt = |i: usize, old: u8, anchor: u8| {
            let force = incoming[i] + 2 * outgoing[i];
            let total = carry[i] + force * i16::from(self.plasticity);
            carry[i] = total % 100;
            let anchor = i16::from(anchor);
            (i16::from(old) + total / 100).clamp((anchor - 20).max(0), (anchor + 20).min(100)) as u8
        };
        let traits = Traits {
            empathy: adapt(0, current.empathy, self.base.empathy),
            resolve: adapt(1, current.resolve, self.base.resolve),
            curiosity: adapt(2, current.curiosity, self.base.curiosity),
        };
        Some(Evolution { traits, carry })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn small_signed_changes_accumulate_without_unbounded_drift() {
        let base = Traits {
            empathy: 50,
            resolve: 99,
            curiosity: 1,
        };
        let mut growth = Growth {
            base,
            plasticity: 25,
            carry: [0; 3],
        };
        let first = growth.evolve(base, Action::Press, Action::Resist).unwrap();
        assert_eq!(
            first,
            Evolution {
                traits: base,
                carry: [-25, 75, -50]
            }
        );
        growth.carry = first.carry;
        let next = growth
            .evolve(first.traits, Action::Press, Action::Resist)
            .unwrap();
        assert_eq!(
            next.traits,
            Traits {
                empathy: 50,
                resolve: 100,
                curiosity: 0
            }
        );
        assert_eq!(next.carry, [-50, 50, 0]);
        let mut latest = next;
        for _ in 0..400 {
            growth.carry = latest.carry;
            latest = growth
                .evolve(latest.traits, Action::Press, Action::Resist)
                .unwrap();
        }
        assert_eq!(
            latest.traits,
            Traits {
                empathy: 30,
                resolve: 100,
                curiosity: 0
            }
        );
        growth.carry = [i16::MIN, 0, 0];
        assert_eq!(growth.evolve(base, Action::Press, Action::Press), None);
    }
}
