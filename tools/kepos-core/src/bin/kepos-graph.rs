//! Trusted game-server adapter. One process handles one private two-party
//! encounter turn. The server validates the visitor, supplies local rules and
//! decides whether a provider is permitted. Rust alone walks the graph and
//! owns the SDK ticket. No socket, file access or model invocation here.
#![forbid(unsafe_code)]
use kepos_core::actors::{
    Action, Scene, Session,
    growth::{Growth, Traits},
};
use kepos_core::graph::{self, Graph};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Read, Write};
use std::time::Instant;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    graph: Graph,
    scene: Scene,
    snapshot: Option<String>,
    growth: Option<Growth>,
    action: Action,
    message: String,
    online: bool,
    rules: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    raw: Option<String>,
    tokens: Option<u32>,
}

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn read<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<T> {
    let mut bytes = Vec::new();
    let n = input.by_ref().take(1 << 20).read_until(b'\n', &mut bytes)?;
    if n == 0 || n >= 1 << 20 || bytes.last() != Some(&b'\n') {
        return Err("invalid frame".into());
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn encounter(input: &mut impl BufRead, output: &mut impl Write) -> Result<Value> {
    let Open {
        graph,
        scene,
        snapshot,
        growth,
        action,
        message,
        online,
        rules,
    } = read(input)?;
    if graph.on != graph::NPC || scene.participants.len() != 2 {
        return Err("invalid scene".into());
    }
    // A resident can change between visits. Growth is supplied exclusively
    // by the trusted host and must be valid before we expose a prompt.
    let resident = &scene.participants[0];
    let growth = if let Some(policy) = growth {
        let current = resident.behavior.ok_or("missing profile")?;
        if !policy.valid(Traits::from(current)) {
            return Err("invalid growth".into());
        }
        Some((policy, current))
    } else {
        None
    };
    let mut evolved = None;
    let mut cursor = graph.start()?;
    let mut state = None::<Session>;
    let mut seen = None;
    let mut pending = None;
    let mut chosen = None;
    let mut reply = None;
    let mut saved = None;
    let mut trace = vec![];
    let mut guides = Vec::new();
    let mut wait = 0u8;
    loop {
        let started = Instant::now();
        let node = cursor.current(&graph)?;
        let mut tokens = None;
        let outcome = match node.kind.as_str() {
            "npc.restore" => {
                let room = if let Some(raw) = &snapshot {
                    let mut room = Session::restore(raw)?;
                    // Keep the visitor's relationship and events. Only the
                    // three evolving traits may differ from this checkpoint.
                    if room.scene().participants.len() != 2 {
                        return Err("stale scene".into());
                    }
                    let mut previous = room.scene().participants[0].clone();
                    if &previous != resident {
                        let (_, current) = growth.ok_or("stale scene")?;
                        let old = previous.behavior.ok_or("stale scene")?;
                        previous.behavior = Some(Traits::from(current).profile(old.drive));
                        if &previous != resident {
                            return Err("stale scene".into());
                        }
                        room.retune(0, previous)?;
                    }
                    room
                } else {
                    Session::new(scene.clone())?
                };
                state = Some(room);
                "ready"
            }
            "npc.observe" => {
                let event = state
                    .as_mut()
                    .ok_or("restore required")?
                    .observe(1, 0, action, &message)?;
                seen = Some(event.interaction);
                "seen"
            }
            "branch.contains" => cursor
                .automatic(&graph, &message)?
                .ok_or("invalid condition")?,
            "npc.guide" => {
                guides.push(node.text.as_deref().ok_or("guide required")?);
                "ready"
            }
            "npc.wait" => {
                wait = wait.max(node.limit.ok_or("wait required")?);
                "ready"
            }
            "npc.prepare" => {
                let mut ticket = state.as_ref().ok_or("restore required")?.prepare(0, "")?;
                let mut user: Value = serde_json::from_str(&ticket.prompt.user)?;
                user["setting"] = json!(scene.setting);
                user["others"][0]["name"] = json!(scene.participants[1].name);
                user["others"][0]["role"] = json!(scene.participants[1].role);
                let recent = user["recent"].as_array_mut().ok_or("invalid memory")?;
                recent.drain(
                    ..recent
                        .len()
                        .saturating_sub(usize::from(node.limit.ok_or("missing limit")?)),
                );
                ticket.prompt.user = user.to_string();
                graph::add_guides(&mut ticket.prompt, &guides)?;
                pending = Some(ticket);
                // The Space host can spend at most 8192 input + 320 output
                // tokens. Reserve that ceiling before exposing a prompt.
                if online && graph.budget.tokens.is_none_or(|n| n >= 8512) {
                    "online"
                } else {
                    "offline"
                }
            }
            "npc.decide" => {
                let prompt = &pending.as_ref().ok_or("ticket required")?.prompt;
                writeln!(output, "{}", json!({"type":"prompt","prompt":prompt}))?;
                output.flush()?;
                let answer: Decision = read(input)?;
                if answer.raw.is_some() && answer.tokens.is_none() && graph.budget.tokens.is_some()
                {
                    return Err("unmetered".into());
                }
                tokens = answer.tokens;
                chosen = answer.raw;
                if chosen.is_some() {
                    "chosen"
                } else {
                    "unavailable"
                }
            }
            "npc.rules" => "chosen",
            "npc.commit" => {
                let ticket = pending.take().ok_or("ticket required")?;
                let decision = chosen.as_deref().unwrap_or(&rules);
                let room = state.as_mut().ok_or("restore required")?;
                let event = room.commit(&ticket, decision)?;
                if let Some((policy, current)) = growth {
                    let next = policy
                        .evolve(current.into(), action, event.interaction.action)
                        .ok_or("invalid growth")?;
                    let mut updated = resident.clone();
                    updated.behavior = Some(next.traits.profile(current.drive));
                    room.retune(0, updated)?;
                    evolved = Some(next);
                }
                reply = Some(event);
                "applied"
            }
            "npc.save" => {
                // This is a proposed snapshot. The host checks cancellation,
                // residency and the predecessor revision before storing it.
                saved = Some(state.as_ref().ok_or("restore required")?.save());
                "saved"
            }
            "end" => {
                trace.push(json!({"seq":cursor.steps+1,"graphRevision":graph.revision,
                    "nodeId":node.id,"visit":cursor.visit,"type":"finished","outcome":"end"}));
                let mut result = json!({
                    "type":"result","event":reply.ok_or("missing event")?,
                    "seen":seen.ok_or("missing observation")?,
                    "snapshot":saved.ok_or("missing snapshot")?,
                    "engine":if chosen.is_some(){"kepos"}else{"rules"},
                    "waitSeconds":wait,"trace":trace
                });
                if let Some(next) = evolved {
                    result["growth"] = json!(next);
                }
                return Ok(result);
            }
            _ => return Err("unexpected node".into()),
        };
        let visit = cursor.visit;
        let elapsed = u64::try_from(started.elapsed().as_millis())?;
        cursor.advance_metered(&graph, outcome, tokens.unwrap_or_default(), elapsed)?;
        let mut event = json!({"seq":cursor.steps,"graphRevision":graph.revision,"nodeId":node.id,
            "visit":visit,"type":"finished","outcome":outcome,"next":cursor.node_id,"elapsedMs":elapsed});
        if let Some(measured) = tokens {
            event["tokens"] = json!(measured);
        }
        trace.push(event);
    }
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--npc") => println!("{}", json!(graph::npc())),
        Some("--personal") => println!("{}", json!(graph::personal())),
        Some("--catalog") => println!("{}", graph::catalog()),
        Some(_) => std::process::exit(2),
        None => {
            let mut out = io::stdout().lock();
            // The input may contain a private dialogue. Never echo parser diagnostics.
            let result = encounter(&mut io::stdin().lock(), &mut out)
                .unwrap_or_else(|_| json!({"error":"invalid_turn"}));
            let _ = writeln!(out, "{result}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn open() -> Value {
        json!({"graph":graph::npc(),"scene":{"participants":[
            {"name":"Mira","role":"Guide","behavior":{"drive":"learn","empathy":65,"curiosity":90,"resolve":70}},
            {"name":"Guest","role":"Visitor"}
        ]},"action":"help","message":"Hello!","online":false,
        "rules":json!({"target":1,"action":"ask","reply":"Go outside?"}).to_string()})
    }
    #[test]
    fn one_turn_keeps_sdk_ticket_and_can_recover_with_rules_only() {
        let mut msg = open();
        msg["online"] = json!(true);
        let mut out = Vec::new();
        let decision = json!({"raw":json!({"target":1,"action":"help","reply":"Take this map!"}).to_string(),"tokens":37});
        let first = encounter(&mut format!("{msg}\n{decision}\n").as_bytes(), &mut out).unwrap();
        assert_eq!(first["engine"], "kepos");
        assert!(first.get("growth").is_none());
        assert_eq!(first["event"]["reply"], "Take this map!");
        assert_eq!(
            serde_json::from_slice::<Value>(&out).unwrap()["type"],
            "prompt"
        );
        msg["snapshot"] = first["snapshot"].clone();
        msg["online"] = json!(false);
        msg["action"] = json!("press");
        out.clear();
        let second = encounter(&mut format!("{msg}\n").as_bytes(), &mut out).unwrap();
        assert!(out.is_empty());
        assert_eq!(second["engine"], "rules");
        assert_eq!(second["seen"]["priorTrust"], first["seen"]["trust"]);
        assert_eq!(
            Session::restore(second["snapshot"].as_str().unwrap())
                .unwrap()
                .revision(),
            4
        );
        assert!(!second["trace"].to_string().contains("Take this map"));
        msg["scene"]["participants"][0]["name"] = json!("New");
        assert!(encounter(&mut format!("{msg}\n").as_bytes(), &mut out).is_err());
    }
    #[test]
    fn wrong_graph_and_invalid_choice_return_no_checkpoint() {
        let mut msg = open();
        msg["online"] = json!(true);
        msg["graph"] = json!(graph::personal());
        let mut out = Vec::new();
        assert!(encounter(&mut format!("{msg}\n").as_bytes(), &mut out).is_err());
        assert!(out.is_empty());
        msg["graph"] = json!(graph::npc());
        let answer = json!({"raw":json!({"target":0,"action":"press","reply":"No!"}).to_string()});
        assert!(encounter(&mut format!("{msg}\n{answer}\n").as_bytes(), &mut out).is_err());
        assert!(!String::from_utf8(out).unwrap().contains("snapshot"));
    }
    fn growing() -> Value {
        let mut msg = open();
        msg["growth"] = json!({"base":{"empathy":65,"curiosity":90,"resolve":70},"plasticity":50,"carry":[0,0,0]});
        msg
    }
    #[test]
    fn growth_retunes_an_old_visitors_session_without_losing_trust() {
        let mut msg = growing();
        let mut out = Vec::new();
        let first = encounter(&mut format!("{msg}\n").as_bytes(), &mut out).unwrap();
        assert_eq!(
            first["growth"],
            json!({"traits":{"empathy":65,"resolve":70,"curiosity":91},"carry":[50,0,0]})
        );
        let resident = Session::restore(first["snapshot"].as_str().unwrap()).unwrap();
        assert_eq!(
            resident.scene().participants[0].behavior.unwrap().curiosity,
            91
        );
        msg["snapshot"] = first["snapshot"].clone();
        msg["growth"]["carry"] = first["growth"]["carry"].clone();
        // Another visitor changed the resident before this private scene resumed.
        msg["scene"]["participants"][0]["behavior"]["curiosity"] = json!(94);
        msg["online"] = json!(true);
        let decision = json!({"raw":json!({"target":1,"action":"help","reply":"This way!"}).to_string(),"tokens":20});
        let second = encounter(&mut format!("{msg}\n{decision}\n").as_bytes(), &mut out).unwrap();
        assert_eq!(second["seen"]["priorTrust"], first["seen"]["trust"]);
        assert_eq!(
            second["growth"],
            json!({"traits":{"empathy":67,"resolve":70,"curiosity":94},"carry":[0,0,0]})
        );
        let prompt = serde_json::from_slice::<Value>(&out).unwrap();
        let user: Value = serde_json::from_str(prompt["prompt"]["user"].as_str().unwrap()).unwrap();
        assert_eq!(user["self"]["profile"]["behavior"]["curiosity"], 94);
        assert!(user.get("growth").is_none());
        for (field, new) in [
            ("goal", "another"),
            ("style", "concise"),
            ("role", "Chef"),
            ("name", "Mira II"),
        ] {
            let mut other = msg.clone();
            other["scene"]["participants"][0][field] = json!(new);
            out.clear();
            assert!(encounter(&mut format!("{other}\n{decision}\n").as_bytes(), &mut out).is_err());
            assert!(out.is_empty());
        }
        msg["scene"]["participants"][0]["behavior"]["drive"] = json!("lead");
        assert!(encounter(&mut format!("{msg}\n{decision}\n").as_bytes(), &mut out).is_err());
        assert!(out.is_empty());
    }
    #[test]
    fn invalid_growth_is_rejected_before_provider_admission() {
        for (field, value) in [
            ("plasticity", json!(101)),
            ("carry", json!([-100, 0, 0])),
            ("carry", json!([0, 32767, 0])),
            ("base", json!({"empathy":101,"resolve":70,"curiosity":90})),
            ("base", json!({"empathy":44,"resolve":70,"curiosity":90})),
        ] {
            let mut msg = growing();
            msg["online"] = json!(true);
            msg["growth"][field] = value;
            let mut out = Vec::new();
            assert!(encounter(&mut format!("{msg}\n").as_bytes(), &mut out).is_err());
            assert!(out.is_empty());
        }
    }
}
