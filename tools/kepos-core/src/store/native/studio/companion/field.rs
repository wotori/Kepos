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
    pub(super) fn autonomous(
        world: World,
        selected: String,
        revision: u64,
        recent: Vec<Line>,
        model: Option<String>,
        external: Option<super::external::Access>,
    ) -> Self {
        Self {
            world,
            selected,
            debug: false,
            step: Some(Step {
                revision,
                recent,
                model,
                external,
            }),
        }
    }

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
    let mut trace = Vec::new();
    let mut wait = 0;
    let mut model_used = false;
    if let Some(step) = step {
        let Some(person) = &view else {
            return Ok(issue(Error::Invalid));
        };
        if person.revision != step.revision {
            return Ok(issue(Error::Stale));
        }
        if debug && step.external.is_some() {
            return Ok(json!({"issue":"private"}));
        }
        if step.model.is_none() && step.external.is_some() {
            return Ok(issue(Error::Invalid));
        }
        // Branch on the same visible incoming speech the character is allowed
        // to use. Hidden lines must not affect paths or trigger paid calls.
        let sight = match world.perceive(&selected, &people, debug) {
            Ok(v) => v,
            Err(e) => return Ok(issue(e)),
        };
        // Consume an incoming signal only once. A participant who has
        // spoken since then must not keep processing a previous instruction.
        let heard = step
            .recent
            .iter()
            .rev()
            .take_while(|l| l.actor != selected)
            .find(|l| {
                sight["nearby"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|p| p["id"] == l.actor))
            })
            .map_or("", |l| l.text.as_str());
        let harness = person.harness.as_ref();
        let graph = harness
            .and_then(|h| h.graph.clone())
            .unwrap_or_else(crate::graph::npc);
        let cycle = match crate::graph::Cycle::start(
            &graph,
            if harness.is_some_and(|h| h.context == 0) {
                ""
            } else {
                heard
            },
            step.model.is_some(),
        ) {
            Ok(c) => c,
            Err(_) => return Ok(json!({"issue":"graph"})),
        };
        let narrowed = harness.cloned().map(|mut h| {
            h.context = h.context.min(cycle.context());
            h
        });
        let mut turn = match world.prepare_with_mind(
            &selected,
            &people,
            debug,
            &step.recent,
            person.style,
            narrowed.as_ref(),
            &person.mind,
        ) {
            Ok(turn) => turn,
            Err(e) => return Ok(issue(e)),
        };
        let route = super::decision::Route {
            actor: &selected,
            graph: &graph,
            model: step.model.as_deref(),
            access: step.external,
        };
        let decision = match route.decide(host, cycle, &mut turn.prompt, connected)? {
            Ok(d) => d,
            Err(code) => return Ok(json!({"issue":code})),
        };
        trace = decision.trace;
        wait = decision.wait;
        let raw = decision.raw;
        model_used = raw.is_some();
        let finished = match raw {
            Some(raw) => turn.finish_from(&raw, decision.source),
            None => turn.finish(None),
        };
        let outcome = match finished {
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
                    if let Some(model) = updated.history.last().and_then(|e| e.source.model_id()) {
                        tested::record(host, updated.harness.as_ref(), model, tested::Kind::Field);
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
        super::origins::recover(host, person);
        person.history.clear();
        person.memories.clear();
        person.mind.redact_for_field();
        person
            .mind
            .bonds
            .retain(|b| world.actors.iter().any(|a| a.id == b.peer));
    }
    let mut reply = roster.reply(view);
    if let Some(person) = reply["companion"].as_object_mut() {
        person.remove("trust");
        person.remove("stress");
    }
    reply["scene"] = json!({"world":world,"perception":perception,"event":event,"trace":trace,"modelUsed":model_used,"waitSeconds":wait});
    Ok(reply)
}
