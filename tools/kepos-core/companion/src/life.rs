//! Local rules work on a snapshot of the neighbourhood. No polling, hidden
//! inference or clock. For a synchronous world, gather traits first, then
//! apply one step per member using those frozen inputs.
use super::{
    Action, Channel, Companion, Drive, Entry, Error, Result, Session, Source, Traits, View,
    store::State,
};
use kepos_npc::{Encounter, growth::Growth};

impl Companion {
    /// Simulate one encounter. Neighbours contribute numeric traits only.
    /// No conversation or private relationship is simulated on the owner's behalf.
    pub fn tick(&self, revision: u64, neighbours: &[Traits]) -> Result<View> {
        if neighbours.len() > 64 || neighbours.iter().any(|t| !t.profile(Drive::Learn).valid()) {
            return Err(Error::Invalid);
        }
        let mut state = self.load(Some(revision))?;
        let mut session = state.session()?;
        let ambient = [
            Traits {
                empathy: 36,
                resolve: 35,
                curiosity: 80,
            },
            Traits {
                empathy: 75,
                resolve: 44,
                curiosity: 33,
            },
            Traits {
                empathy: 23,
                resolve: 97,
                curiosity: 26,
            },
        ];
        let peers = if neighbours.is_empty() {
            ambient.as_slice()
        } else {
            neighbours
        };
        let other = peers[(state.ticks % peers.len() as u64) as usize];
        let drive = match state.ticks % 3 {
            0 => Drive::Learn,
            1 => Drive::Bond,
            _ => Drive::Lead,
        };
        let mut world = Encounter::new(&[
            state.view.traits.profile(state.view.config.drive),
            other.profile(drive),
        ])
        .ok_or(Error::Invalid)?;
        // Retain the last tactic as an input to the SDK fatigue rule. No
        // text or private relationship enters the neighbour simulation.
        if let Some(last) = state.view.history.iter().rev().find(|e| e.kind == "tick") {
            let previous: Action =
                serde_json::from_value(serde_json::Value::String(last.action.clone()))?;
            world.observe(0, 1, previous).ok_or(Error::Invalid)?;
        }
        let signal = world.decide(1, 0).ok_or(Error::Invalid)?;
        world.observe(1, 0, signal).ok_or(Error::Invalid)?;
        let action = world.decide(0, 1).ok_or(Error::Invalid)?;
        let situation = match signal {
            Action::Ask => "Откуда-то доносится незнакомый сигнал",
            Action::Help => "Кто-то оставил припасы у тропы",
            Action::Press => "Сосед требует уступить проход",
            Action::Resist => "Сосед отказывается делиться находкой",
            Action::Reconcile => "После спора сосед протягивает ветку",
        };
        let reaction = match action {
            Action::Ask => "Исследует, что произошло",
            Action::Help => "Предлагает помощь",
            Action::Press => "Настаивает на своём",
            Action::Resist => "Отстаивает границы",
            Action::Reconcile => "Пытается договориться",
        };
        state.ticks += 1;
        state.view.mind.learn(
            revision + 1,
            Channel::Simulation,
            Some(signal),
            action,
            false,
            Source::Simulation,
        );
        state.evolve(&mut session, situation.into(), reaction.into())?;
        self.save(state)
    }
}

impl State {
    pub fn evolve(&mut self, session: &mut Session, message: String, reply: String) -> Result<()> {
        let v = &mut self.view;
        // The same observation determines both the reflection and the trait change.
        let episode = v
            .mind
            .episodes
            .last()
            .filter(|e| e.step == v.revision + 1)
            .ok_or(Error::Storage)?;
        let action = episode.action;
        let signal = episode.signal.unwrap_or(action);
        let kind = if episode.channel == Channel::Talk {
            "talk"
        } else {
            "tick"
        };
        let before = v.traits;
        let next = Growth {
            base: v.config.base,
            plasticity: v.config.plasticity,
            carry: self.carry,
        }
        .evolve(before, signal, action)
        .ok_or(Error::Storage)?;
        self.carry = next.carry;
        v.traits = next.traits;
        session
            .retune(0, v.config.actor(v.traits))
            .map_err(|_| Error::Storage)?;
        self.snapshot = session.save();
        v.trust = session.world().trust(0, 1).ok_or(Error::Storage)?;
        v.stress = session.world().stress(0).ok_or(Error::Storage)?;
        v.history.push(Entry {
            source: episode.source.clone(),
            step: v.revision + 1,
            kind: kind.into(),
            message,
            reply,
            action: serde_json::from_value(serde_json::to_value(action)?)?,
            before,
            after: v.traits,
        });
        Ok(())
    }
}
