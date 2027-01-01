//! A bounded, single-token interpreter for versioned Kepos workflows.
//!
//! The graph is data. Import and validation perform no work. The host pins an
//! immutable graph revision and source, owns result references, clocks, model
//! calls and permissions. It supplies a named outcome only after verifying the
//! operation. A cursor can never authorize a read, approval or write. In
//! particular, the host must bind a memory approval to the actual proposal,
//! revision, owner, source and scope again before committing it.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fmt;

mod cycle;
mod presets;
pub use cycle::{Cycle, Visit, add_guides};
pub use presets::{npc, personal};
#[cfg(test)]
mod tests;

pub const FORMAT: &str = "kepos.graph/1";
pub const OWNER: &str = "owner.message";
pub const NPC: &str = "npc.turn";
const MAX_NODES: usize = 32;
const MAX_STEPS: u16 = 64;
const MAX_CALLS: u16 = 8;
const MAX_TOKENS: u32 = 131_072;
const MAX_SECONDS: u32 = 1800;

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Graph {
    pub format: String,
    pub id: String,
    pub revision: u32,
    pub on: String,
    pub entry: String,
    pub budget: Budget,
    pub nodes: Vec<Node>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub next: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Budget {
    pub steps: u16,
    pub model_calls: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Error {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}
fn error(code: &'static str) -> Error {
    Error {
        code,
        node_id: None,
    }
}
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code)?;
        if let Some(id) = &self.node_id {
            write!(f, " ({id})")?;
        }
        Ok(())
    }
}
impl std::error::Error for Error {}

// A single registry for the editor and interpreter. Neither endpoint accepts
// extra operations or arbitrary expressions. Ports must match exactly.
#[derive(Clone, Copy, Serialize)]
struct Spec {
    kind: &'static str,
    outcomes: &'static [&'static str],
    params: &'static [&'static str],
    capability: &'static str,
    model: bool,
}
fn specs(on: &str) -> impl Iterator<Item = Spec> {
    const COMMON: &[Spec] = &[
        spec("branch.contains", &["yes", "no"], &["text"], "", false),
        spec("end", &[], &[], "", false),
    ];
    const ASSISTANT: &[Spec] = &[
        spec(
            "memory.read",
            &["ok", "empty", "unavailable"],
            &["limit"],
            "memory.read",
            false,
        ),
        spec("chat.reply", &["delivered"], &["prompt"], "model", true),
        spec(
            "memory.propose",
            &["candidate", "none"],
            &["source"],
            "model",
            true,
        ),
        spec(
            "owner.approval",
            &["approved", "declined", "expired"],
            &[],
            "owner.approval",
            false,
        ),
        spec(
            "memory.write",
            &["saved", "already_saved", "conflict"],
            &[],
            "memory.write",
            false,
        ),
        spec("loop.limit", &["again", "done"], &["limit"], "", false),
    ];
    const CHARACTER: &[Spec] = &[
        spec("npc.restore", &["ready"], &[], "encounter.read", false),
        spec("npc.observe", &["seen"], &[], "encounter.observe", false),
        spec(
            "npc.prepare",
            &["online", "offline"],
            &["limit"],
            "encounter.read",
            false,
        ),
        spec("npc.guide", &["ready"], &["text"], "encounter.read", false),
        spec("npc.wait", &["ready"], &["limit"], "", false),
        spec("npc.decide", &["chosen", "unavailable"], &[], "model", true),
        spec("npc.rules", &["chosen"], &[], "encounter.rules", false),
        spec("npc.commit", &["applied"], &[], "encounter.commit", false),
        spec("npc.save", &["saved"], &[], "encounter.save", false),
    ];
    COMMON
        .iter()
        .chain(if on == OWNER { ASSISTANT } else { CHARACTER })
        .copied()
}
const fn spec(
    kind: &'static str,
    outcomes: &'static [&'static str],
    params: &'static [&'static str],
    capability: &'static str,
    model: bool,
) -> Spec {
    Spec {
        kind,
        outcomes,
        params,
        capability,
        model,
    }
}

pub fn catalog() -> Value {
    Value::Array(
        [OWNER, NPC]
            .into_iter()
            .flat_map(|on| {
                specs(on).map(move |s| {
                    let mut item = json!(s);
                    item["on"] = json!(on);
                    item
                })
            })
            .collect(),
    )
}

fn key(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}
fn text(s: &str, limit: usize) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= limit
        && !s.chars().any(|c| {
            (c.is_control() && !matches!(c, '\n' | '\t'))
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
}
impl Node {
    fn err(&self, code: &'static str) -> Error {
        Error {
            code,
            node_id: key(&self.id).then(|| self.id.clone()),
        }
    }
    fn validate(&self, on: &str) -> Result<Spec, Error> {
        let spec = specs(on)
            .find(|s| s.kind == self.kind)
            .ok_or_else(|| self.err("unknown_kind"))?;
        if self.next.len() != spec.outcomes.len()
            || !spec.outcomes.iter().all(|k| self.next.contains_key(*k))
        {
            return Err(self.err("invalid_outcomes"));
        }
        let params = [
            ("limit", self.limit.is_some()),
            ("prompt", self.prompt.is_some()),
            ("source", self.source.is_some()),
            ("text", self.text.is_some()),
        ];
        if params
            .iter()
            .any(|(param, present)| *present != spec.params.contains(param))
            || self.prompt.as_ref().is_some_and(|s| !text(s, 2000))
            || self.text.as_ref().is_some_and(|s| !text(s, 120))
            || self
                .source
                .as_deref()
                .is_some_and(|s| s != "current_user_turn")
            || self
                .limit
                .is_some_and(|n| n < 1 || n > if self.kind == "loop.limit" { 8 } else { 12 })
        {
            return Err(self.err("invalid_parameters"));
        }
        Ok(spec)
    }
}

/// Verification propagates these *obligations*, not real capabilities. No
/// payload, approval token, or recalled material enters this machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum Phase {
    Question,
    Delivered,
    Candidate,
    Reviewed,
    Finished,
    New,
    Restored,
    Observed,
    Online,
    Offline,
    Chosen,
    Applied,
    Saved,
}
impl Phase {
    fn after(self, node: &Node, port: &str) -> Result<Self, Error> {
        use Phase::*;
        let phase = match (self, node.kind.as_str(), port) {
            (Question, "memory.read", _) => Question,
            (Question, "chat.reply", "delivered") => Delivered,
            (Delivered, "memory.propose", "candidate") => Candidate,
            (Delivered, "memory.propose", "none") => Delivered,
            (Candidate, "owner.approval", "approved") => Reviewed,
            (Candidate, "owner.approval", "declined" | "expired") => Finished,
            (Reviewed, "memory.write", _) => Finished,
            (Question | Delivered, "loop.limit", _) => self,
            (Question | Delivered | Observed | Online, "branch.contains", _) => self,
            (New, "npc.restore", "ready") => Restored,
            (Restored, "npc.observe", "seen") => Observed,
            (Observed, "npc.guide", "ready") => Observed,
            (Applied, "npc.wait", "ready") => Applied,
            (Observed, "npc.prepare", "online") => Online,
            (Observed, "npc.prepare", "offline") => Offline,
            (Online, "npc.decide", "chosen") => Chosen,
            (Online, "npc.decide", "unavailable") => Offline,
            (Online | Offline, "npc.rules", "chosen") => Chosen,
            (Chosen, "npc.commit", "applied") => Applied,
            (Applied, "npc.save", "saved") => Saved,
            _ => return Err(node.err("incompatible_input")),
        };
        Ok(phase)
    }
    fn complete(self) -> bool {
        matches!(self, Self::Delivered | Self::Finished | Self::Saved)
    }
}

/// Explore every abstract branch. Loop counters are part of the proof so an
/// unbounded cycle, an unreachable port target or any over-budget path fails
/// publication. The cap bounds validation cost even for a hostile import.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct Path {
    at: usize,
    phase: Phase,
    steps: u16,
    calls: u16,
    counts: [u8; MAX_NODES],
}

impl Graph {
    pub fn validate(&self) -> Result<(), Error> {
        if self.format != FORMAT
            || !key(&self.id)
            || self.revision == 0
            || !matches!(self.on.as_str(), OWNER | NPC)
            || !(1..=MAX_NODES).contains(&self.nodes.len())
        {
            return Err(error("invalid_graph"));
        }
        if !(1..=MAX_STEPS).contains(&self.budget.steps)
            || self.budget.model_calls > MAX_CALLS
            || self
                .budget
                .tokens
                .is_some_and(|v| !(1..=MAX_TOKENS).contains(&v))
            || self
                .budget
                .seconds
                .is_some_and(|v| !(1..=MAX_SECONDS).contains(&v))
        {
            return Err(error("invalid_budget"));
        }
        let mut ids = BTreeMap::new();
        let mut specs = Vec::new();
        for (i, node) in self.nodes.iter().enumerate() {
            if !key(&node.id) || ids.insert(node.id.as_str(), i).is_some() {
                return Err(node.err("invalid_node_id"));
            }
            specs.push(node.validate(&self.on)?);
        }
        for node in &self.nodes {
            if node
                .next
                .values()
                .any(|target| !ids.contains_key(target.as_str()))
            {
                return Err(node.err("missing_target"));
            }
        }
        let first = Path {
            at: *ids
                .get(self.entry.as_str())
                .ok_or_else(|| error("missing_entry"))?,
            phase: if self.on == OWNER {
                Phase::Question
            } else {
                Phase::New
            },
            steps: 0,
            calls: 0,
            counts: [0; MAX_NODES],
        };
        let mut stack = vec![first];
        let mut visited = HashSet::new();
        let mut reached = [false; MAX_NODES];
        while let Some(mut path) = stack.pop() {
            if !visited.insert(path) {
                continue;
            }
            if visited.len() > 8192 {
                return Err(error("graph_too_complex"));
            }
            let i = path.at;
            let node = &self.nodes[i];
            reached[i] = true;
            if node.kind == "end" {
                if !path.phase.complete() {
                    return Err(node.err("premature_end"));
                }
                continue;
            }
            path.steps += 1;
            path.calls += u16::from(specs[i].model);
            if path.steps > self.budget.steps || path.calls > self.budget.model_calls {
                return Err(node.err("unbounded_or_over_budget"));
            }
            let forced = if node.kind == "loop.limit" {
                path.counts[i] += 1;
                Some(loop_port(node, u16::from(path.counts[i])))
            } else {
                None
            };
            for &port in specs[i].outcomes {
                if forced.is_some_and(|p| p != port) {
                    continue;
                }
                let at = ids[node.next[port].as_str()];
                let phase = path.phase.after(node, port)?;
                stack.push(Path { at, phase, ..path });
            }
        }
        if let Some((i, _)) = self.nodes.iter().enumerate().find(|(i, _)| !reached[*i]) {
            return Err(self.nodes[i].err("unreachable_node"));
        }
        Ok(())
    }

    pub fn start(&self) -> Result<Cursor, Error> {
        self.validate()?;
        Ok(Cursor {
            graph_id: self.id.clone(),
            graph_revision: self.revision,
            node_id: self.entry.clone(),
            visit: 1,
            steps: 0,
            model_calls: 0,
            tokens: 0,
            millis: 0,
            history: vec![],
        })
    }

    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }
}

fn loop_port(node: &Node, visit: u16) -> &'static str {
    if visit <= u16::from(node.limit.unwrap_or_default()) {
        "again"
    } else {
        "done"
    }
}

/// Host-only checkpoint. Outcomes are names, never model or user content.
/// Restore only trusted snapshots bound to the initial run and graph version.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cursor {
    pub graph_id: String,
    pub graph_revision: u32,
    pub node_id: String,
    pub visit: u16,
    pub steps: u16,
    pub model_calls: u16,
    pub tokens: u32,
    pub millis: u64,
    pub history: Vec<String>,
}

impl Cursor {
    pub fn visit(&self) -> u16 {
        self.visit
    }
    /// Validate the complete route and the remaining budget without rerunning
    /// any effects. The host must also verify data references and expiration.
    pub fn verify(&self, graph: &Graph) -> Result<(), Error> {
        let mut expected = graph.start()?;
        if self.graph_id != graph.id
            || self.graph_revision != graph.revision
            || self.history.len() > usize::from(graph.budget.steps)
        {
            return Err(error("stale_checkpoint"));
        }
        for outcome in &self.history {
            expected.step(graph, outcome)?;
        }
        expected.charge(graph, self.tokens, self.millis)?;
        if expected != *self {
            return Err(error("invalid_checkpoint"));
        }
        Ok(())
    }
    pub fn current<'a>(&self, graph: &'a Graph) -> Result<&'a Node, Error> {
        self.verify(graph)?;
        graph
            .node(&self.node_id)
            .ok_or_else(|| error("missing_node"))
    }
    pub fn automatic(&self, graph: &Graph, message: &str) -> Result<Option<&'static str>, Error> {
        let node = self.current(graph)?;
        Ok(match node.kind.as_str() {
            "loop.limit" => Some(loop_port(node, self.visit)),
            "branch.contains" => Some(
                if message
                    .to_lowercase()
                    .contains(&node.text.as_ref().unwrap().to_lowercase())
                {
                    "yes"
                } else {
                    "no"
                },
            ),
            _ => None,
        })
    }
    pub fn advance(&mut self, graph: &Graph, outcome: &str) -> Result<(), Error> {
        self.advance_metered(graph, outcome, 0, 0)
    }
    /// Report measured cost of this visit, not cumulative run totals. Any
    /// rejected result leaves the previous checkpoint intact.
    pub fn advance_metered(
        &mut self,
        graph: &Graph,
        outcome: &str,
        tokens: u32,
        millis: u64,
    ) -> Result<(), Error> {
        self.verify(graph)?;
        let mut next = self.clone();
        next.charge(graph, tokens, millis)?;
        next.step(graph, outcome)?;
        *self = next;
        Ok(())
    }
    fn charge(&mut self, g: &Graph, tokens: u32, millis: u64) -> Result<(), Error> {
        self.tokens = self
            .tokens
            .checked_add(tokens)
            .filter(|v| *v <= g.budget.tokens.unwrap_or(MAX_TOKENS))
            .ok_or_else(|| error("token_limit"))?;
        self.millis = self
            .millis
            .checked_add(millis)
            .filter(|v| *v <= u64::from(g.budget.seconds.unwrap_or(MAX_SECONDS)) * 1000)
            .ok_or_else(|| error("time_limit"))?;
        Ok(())
    }
    fn step(&mut self, g: &Graph, outcome: &str) -> Result<(), Error> {
        let node = g.node(&self.node_id).ok_or_else(|| error("missing_node"))?;
        let next = node
            .next
            .get(outcome)
            .ok_or_else(|| node.err("invalid_outcome"))?;
        if node.kind == "loop.limit" && outcome != loop_port(node, self.visit) {
            return Err(node.err("invalid_outcome"));
        }
        self.model_calls += u16::from(node.validate(&g.on)?.model);
        self.steps += 1;
        self.history.push(outcome.into());
        // Derive the new visit number from this bounded history. Never trust a
        // counter supplied independently by a model, editor or client.
        let mut at = &g.entry;
        let mut visit = 1;
        for outcome in &self.history {
            if at == next {
                visit += 1;
            }
            at = g
                .node(at)
                .and_then(|n| n.next.get(outcome))
                .ok_or_else(|| error("invalid_checkpoint"))?;
        }
        self.visit = visit;
        self.node_id = next.clone();
        Ok(())
    }
}
