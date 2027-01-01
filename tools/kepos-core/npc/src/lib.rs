//! Social encounters with either deterministic or model-selected actions.
//! Use [Session] to pair a character with a host-provided LLM, accept player
//! events and checkpoint the results. [Encounter] also works entirely offline.
//! The library owns no network, clock, database or rendering dependencies.
//!
//! ```
//! use kepos_npc::{Drive, Profile, Encounter, Action};
//! let scout = Profile { drive: Drive::Learn, empathy: 35, resolve: 40, curiosity: 90 };
//! let guard = Profile { drive: Drive::Lead, empathy: 15, resolve: 95, curiosity: 20 };
//! let mut encounter = Encounter::new(&[scout, guard]).unwrap();
//! let intent = encounter.step();
//! assert_eq!(intent.action, Action::Ask);
//! // An external game event can also change the relationship.
//! encounter.observe(1, 0, Action::Help).unwrap();
//! ```
#![forbid(unsafe_code)]
use serde::{Deserialize, Serialize};
pub mod graph;
pub mod growth;
mod session;
pub use session::{Error, Event, Prompt, Session, Ticket, TurnError};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Controller {
    Model,
}

/// Portable scene data shared by the game host and the dialogue adapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scene {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub controller: Option<Controller>,
    pub participants: Vec<Participant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Participant {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub behavior: Option<Profile>,
    pub name: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<Style>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Style {
    Expressive,
    Concise,
    Reflective,
    Storyteller,
}

impl Scene {
    /// Ordinary scenes have no simulation. A new speaker added via the
    /// regular scene editor starts neutral when joining an existing cast.
    pub fn encounter(&self) -> Option<Encounter> {
        if !(2..=4).contains(&self.participants.len())
            || self.participants.iter().all(|p| p.behavior.is_none())
        {
            return None;
        }
        Encounter::new(
            &self
                .participants
                .iter()
                .map(|p| {
                    p.behavior.unwrap_or(Profile {
                        drive: Drive::Learn,
                        empathy: 50,
                        resolve: 50,
                        curiosity: 50,
                    })
                })
                .collect::<Vec<_>>(),
        )
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Drive {
    Bond,
    Lead,
    Learn,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub drive: Drive,
    pub empathy: u8,
    pub resolve: u8,
    pub curiosity: u8,
}

impl Profile {
    pub fn valid(self) -> bool {
        self.empathy <= 100 && self.resolve <= 100 && self.curiosity <= 100
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Ask,
    Help,
    Press,
    Resist,
    Reconcile,
}

/// Trust is directional: how the recipient views the speaker. Stress is
/// the recipient's arousal. Both are clamped to 0..=100 after each event.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Interaction {
    pub actor: usize,
    pub target: usize,
    pub action: Action,
    pub prior_trust: i16,
    pub trust: i16,
    pub prior_stress: i16,
    pub stress: i16,
}

#[derive(Clone, Debug)]
pub struct Encounter {
    cast: Vec<Profile>,
    trust: [[i16; 4]; 4],
    stress: [i16; 4],
    last: [Option<Action>; 4],
    cursor: usize,
}

impl Encounter {
    /// Position in the cast is the stable identity for this encounter.
    pub fn new(cast: &[Profile]) -> Option<Self> {
        if !(2..=4).contains(&cast.len()) || !cast.iter().all(|p| p.valid()) {
            return None;
        }
        Some(Self {
            cast: cast.to_vec(),
            trust: [[50; 4]; 4],
            stress: [20; 4],
            last: [None; 4],
            cursor: 0,
        })
    }

    /// Current stress of a participant. Unknown slots have no value.
    pub fn stress(&self, actor: usize) -> Option<i16> {
        self.cast.get(actor).map(|_| self.stress[actor])
    }

    /// How much the observer trusts another actor, not the reverse.
    pub fn trust(&self, observer: usize, other: usize) -> Option<i16> {
        (observer != other && observer < self.cast.len() && other < self.cast.len())
            .then(|| self.trust[observer][other])
    }

    /// The strongest motive wins, modulated by prior treatment and fatigue.
    /// The penalty makes it costly to repeat one tactic indefinitely.
    pub fn decide(&self, actor: usize, target: usize) -> Option<Action> {
        if actor == target || target >= self.cast.len() {
            return None;
        }
        let p = self.cast.get(actor)?;
        let trust = self.trust[actor][target];
        let stress = self.stress[actor];
        let empathy = i16::from(p.empathy);
        let resolve = i16::from(p.resolve);
        let priority = |d| if p.drive == d { 35 } else { 0 };
        use Action::*;
        let scores = [
            (
                Ask,
                i16::from(p.curiosity) + priority(Drive::Learn) - stress / 3,
            ),
            (Help, empathy + priority(Drive::Bond) + (trust - 50) / 2),
            (
                Press,
                resolve + priority(Drive::Lead) - empathy / 3 - stress / 4,
            ),
            (Resist, resolve / 2 + stress + (50 - trust)),
            (
                Reconcile,
                empathy / 2 + stress + self.stress[target] / 2 - 20,
            ),
        ];
        scores
            .into_iter()
            .max_by_key(|(action, score)| {
                score
                    - if self.last[actor] == Some(*action) {
                        55
                    } else {
                        0
                    }
            })
            .map(|(action, _)| action)
    }

    /// Apply a host-supplied action without consuming a scheduled turn.
    pub fn observe(&mut self, actor: usize, target: usize, action: Action) -> Option<Interaction> {
        if actor == target || actor >= self.cast.len() {
            return None;
        }
        let recipient = self.cast.get(target)?;
        let (affinity, pressure) = match action {
            Action::Ask => (2 + i16::from(recipient.curiosity) / 25, -2),
            Action::Help => (9 + i16::from(recipient.empathy) / 20, -8),
            Action::Press => (-7 - i16::from(recipient.resolve) / 20, 19),
            Action::Resist => (-5, 11),
            Action::Reconcile => (7, -22),
        };
        let prior_trust = self.trust[target][actor];
        let prior_stress = self.stress[target];
        let trust = (prior_trust + affinity).clamp(0, 100);
        let stress = (prior_stress + pressure).clamp(0, 100);
        self.trust[target][actor] = trust;
        self.stress[target] = stress;
        self.last[actor] = Some(action);
        Some(Interaction {
            actor,
            target,
            action,
            prior_trust,
            trust,
            prior_stress,
            stress,
        })
    }

    /// Round robin speakers, rotating partners each round. The schedule
    /// visits every ordered pair before repeating.
    pub fn step(&mut self) -> Interaction {
        let n = self.cast.len();
        let actor = self.cursor % n;
        let target = (actor + 1 + self.cursor / n) % n;
        self.cursor = (self.cursor + 1) % (n * (n - 1));
        let action = self.decide(actor, target).unwrap();
        self.observe(actor, target, action).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: Profile = Profile {
        drive: Drive::Bond,
        empathy: 90,
        resolve: 40,
        curiosity: 30,
    };
    #[test]
    fn host_actions_change_decisions_without_mutating_identity() {
        let mut game = Encounter::new(&[A, A]).unwrap();
        assert_eq!(game.decide(0, 1), Some(Action::Help));
        for _ in 0..5 {
            game.observe(1, 0, Action::Press).unwrap();
        }
        assert_eq!(game.decide(0, 1), Some(Action::Resist));
        assert_eq!(game.cast[0], A);
        assert!(game.observe(1, 1, Action::Help).is_none());
        assert!(game.observe(0, 2, Action::Ask).is_none());
        assert!(Encounter::new(&[A, Profile { resolve: 101, ..A }]).is_none());
    }
    #[test]
    fn exported_scene_works_without_a_model_or_database() {
        let input = serde_json::json!({"participants":[
            {"name":"Mira","role":"Medic","goal":"Help","behavior":A},
            {"name":"Leo","role":"Pilot","behavior":A}
        ]});
        let scene: Scene = serde_json::from_value(input.clone()).unwrap();
        assert_eq!(serde_json::to_value(&scene).unwrap(), input);
        let mut game = scene.encounter().unwrap();
        let event = game.step();
        assert_eq!(game.trust(1, 0), Some(event.trust));
        assert_eq!(game.trust(0, 1), Some(50));
        assert_eq!(game.stress(1), Some(event.stress));
        assert_eq!(game.stress(2), None);
    }

    #[test]
    fn visits_all_pairs_and_replays() {
        for n in 2..=4 {
            let mut a = Encounter::new(&[A; 4][..n]).unwrap();
            let mut b = a.clone();
            let mut pairs = std::collections::BTreeSet::new();
            for i in 0..500 {
                let t = a.step();
                assert_eq!(t, b.step());
                assert_eq!(t.actor, i % n);
                assert_ne!(t.actor, t.target);
                if i < n * (n - 1) {
                    assert!(pairs.insert((t.actor, t.target)));
                }
                assert!((0..=100).contains(&t.trust) && (0..=100).contains(&t.stress));
            }
        }
    }
}
