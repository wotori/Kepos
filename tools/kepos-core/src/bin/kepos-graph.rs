//! Trusted game-server adapter. One process handles one private two-party
//! encounter turn. The server validates the visitor, supplies local rules and
//! decides whether a provider is permitted. Rust alone walks the graph and
//! owns the SDK ticket. No socket, file access or model invocation here.
#![forbid(unsafe_code)]
use kepos_core::actors::{Action, Scene, Session};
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
        action,
        message,
        online,
        rules,
    } = read(input)?;
    if graph.on != graph::NPC || scene.participants.len() != 2 {
        return Err("invalid scene".into());
    }
    let mut cursor = graph.start()?;
    let mut state = None::<Session>;
    let mut seen = None;
    let mut pending = None;
    let mut chosen = None;
    let mut reply = None;
    let mut saved = None;
    let mut trace = vec![];
    loop {
        let started = Instant::now();
        let node = cursor.current(&graph)?;
        let mut tokens = None;
        let outcome = match node.kind.as_str() {
            "npc.restore" => {
                let room = if let Some(raw) = &snapshot {
                    let room = Session::restore(raw)?;
                    // The visitor's display label and setting may change with
                    // locale. The host binds visitor identity, the SDK binds
                    // the resident's complete profile and two stable slots.
                    if room.scene().participants.len() != 2
                        || room.scene().participants[0] != scene.participants[0]
                    {
                        return Err("stale scene".into());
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
                reply = Some(
                    state
                        .as_mut()
                        .ok_or("restore required")?
                        .commit(&ticket, decision)?,
                );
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
                return Ok(json!({
                    "type":"result","event":reply.ok_or("missing event")?,
                    "seen":seen.ok_or("missing observation")?,
                    "snapshot":saved.ok_or("missing snapshot")?,
                    "engine":if chosen.is_some(){"kepos"}else{"rules"},
                    "trace":trace
                }));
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
}
