//! An owner-supplied map can reference existing roster members only.
//! Project each peer before inference. No provider or renderer gets a View.
use super::{Deserialize, Error, Failure, Host, Result, Roster, Value, View, issue, json, tested};
use kepos_companion::world::{Line, Person, World};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in super::super) struct Request {
    world: World,
    selected: String,
    debug: bool,
    step: Option<Step>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Step {
    revision: u64,
    recent: Vec<Line>,
    model: Option<String>,
    external: Option<super::external::Access>,
}

impl Request {
    fn bind(&self, roster: &Roster) -> Result<(Vec<Person>, Option<View>)> {
        self.world.validate()?;
        let mut selected = None;
        let mut people = Vec::new();
        for actor in self.world.actors.iter().filter(|a| a.id != "human") {
            let view = roster.open(&actor.id)?.view()?;
            people.push(Person {
                id: actor.id.clone(),
                config: view.config.clone(),
                traits: view.traits,
            });
            if actor.id == self.selected {
                selected = Some(view);
            }
        }
        Ok((people, selected))
    }
}

pub(super) fn run(
    host: &Host,
    roster: &Roster,
    request: Request,
    connected: &dyn Fn() -> bool,
) -> std::result::Result<Value, Failure> {
    let (people, mut view) = match request.bind(roster) {
        Ok(bound) => bound,
        Err(e) => return Ok(issue(e)),
    };
    let Request {
        mut world,
        selected,
        debug,
        step,
    } = request;
    let mut event = None;
    if let Some(step) = step {
        let Some(person) = &view else {
            return Ok(issue(Error::Invalid));
        };
        if person.revision != step.revision {
            return Ok(issue(Error::Stale));
        }
        let turn = match world.prepare_with_behavior(
            &selected,
            &people,
            debug,
            &step.recent,
            person.style,
            person.harness.as_ref(),
        ) {
            Ok(turn) => turn,
            Err(e) => return Ok(issue(e)),
        };
        let raw = match (&step.model, step.external) {
            (None, None) => None,
            (None, Some(_)) => return Ok(issue(Error::Invalid)),
            (Some(_), Some(_)) if debug => return Ok(json!({"issue":"private"})),
            (Some(model), access) => {
                match super::external::decide(host, model.clone(), access, &turn.prompt, connected)?
                {
                    Ok(text) => Some(text),
                    Err(code) => return Ok(json!({"issue":code})),
                }
            }
        };
        if !connected() {
            return Err(Failure::Disconnected);
        }
        host.reader.check()?;
        let outcome = match turn.finish(raw.as_deref()) {
            Ok(outcome) => outcome,
            Err(e) => return Ok(issue(e)),
        };
        // Debug is a separate, ephemeral simulation. Only normal turns can
        // change the acting companion, subject to optimistic concurrency.
        if !debug {
            match roster
                .open(&selected)
                .and_then(|c| c.apply_world(step.revision, &outcome))
            {
                Ok(updated) => {
                    if let Some(model) = step.model {
                        tested::record(host, updated.harness.as_ref(), &model, tested::Kind::Field);
                    }
                    view = Some(updated);
                }
                Err(e) => return Ok(issue(e)),
            }
        }
        event = Some(json!({"action":outcome.action, "gesture":outcome.gesture,
            "reply":outcome.reply, "target":outcome.target}));
        world = outcome.world;
    }
    let perception = match world.perceive(&selected, &people, debug) {
        Ok(v) => v,
        Err(e) => return Ok(issue(e)),
    };
    // The local inspector only needs the selected configuration and revision.
    // Leave the personal transcript and quotes in the companion room.
    if let Some(person) = &mut view {
        person.history.clear();
        person.memories.clear();
    }
    let mut reply = roster.reply(view);
    reply["scene"] = json!({"world":world,"perception":perception,"event":event});
    Ok(reply)
}
