//! One local NetworkX node-link snapshot for Graphify's query/path readers.
//! Only project known fields. The private database and model context stay local.
use super::View;
use serde_json::{Value, json};

fn node(id: &str, label: &str) -> Value {
    json!({"id":id, "label":label, "file_type":"concept", "source_file":"graph.json"})
}

fn link(source: &str, target: &str, relation: &str) -> Value {
    json!({"source":source, "target":target, "relation":relation,
           "confidence":"EXTRACTED", "source_file":"graph.json"})
}

impl View {
    /// Export one companion's name, state, recent actions and trait changes.
    /// Explicit opt-in adds approved memory text. No raw conversation is copied.
    pub fn graph(&self, include_memories: bool) -> Value {
        let mut nodes = vec![node("companion", &self.config.name)];
        let mut links = vec![];
        let mut actions = std::collections::BTreeSet::new();
        for (id, value) in [
            ("empathy", i16::from(self.traits.empathy)),
            ("resolve", i16::from(self.traits.resolve)),
            ("curiosity", i16::from(self.traits.curiosity)),
            ("trust", self.trust),
            ("stress", self.stress),
        ] {
            let mut metric = node(id, &format!("{id} {value}"));
            metric["value"] = json!(value);
            nodes.push(metric);
            links.push(link("companion", id, "has_state"));
        }
        for entry in &self.history {
            let step = format!("step_{}", entry.step);
            let kind = match entry.kind.as_str() {
                "talk" | "tick" | "tune" => entry.kind.as_str(),
                _ => "event",
            };
            nodes.push(node(&step, &format!("{kind} #{}", entry.step)));
            links.push(link("companion", &step, "experienced"));
            let action = entry.action.as_str();
            if matches!(
                action,
                "ask" | "help" | "press" | "resist" | "reconcile" | "tune"
            ) {
                let key = format!("action_{action}");
                if actions.insert(action) {
                    nodes.push(node(&key, action));
                }
                links.push(link(&step, &key, "action"));
            }
            for (id, before, after) in [
                ("empathy", entry.before.empathy, entry.after.empathy),
                ("resolve", entry.before.resolve, entry.after.resolve),
                ("curiosity", entry.before.curiosity, entry.after.curiosity),
            ] {
                if before != after {
                    let mut delta =
                        link(&step, id, if after > before { "raised" } else { "lowered" });
                    delta["before"] = json!(before);
                    delta["after"] = json!(after);
                    links.push(delta);
                }
            }
        }
        if include_memories {
            for memory in self.memories.iter().filter(|m| m.approved) {
                let id = format!("memory_{}", memory.id);
                let mut fact = node(&id, &memory.text);
                fact["source_step"] = json!(memory.step);
                nodes.push(fact);
                links.push(link("companion", &id, "remembers"));
                // Older proposals can outlive the visible history window.
                if self.history.iter().any(|e| e.step == memory.step) {
                    links.push(link(&id, &format!("step_{}", memory.step), "from_step"));
                }
            }
        }
        json!({
            "directed": false, "multigraph": false,
            "graph": {"schema_version":1, "kepos_revision":self.revision},
            "nodes":nodes, "links":links
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn view() -> View {
        let base = json!({"empathy":20,"resolve":40,"curiosity":60});
        let traits = json!({"empathy":20,"resolve":39,"curiosity":62});
        serde_json::from_value(json!({
            "id":"private-db-id","revision":45,
            "config":{"name":"Ива","role":"private-role","goal":"private-goal",
                      "drive":"learn","base":base,"plasticity":25},
            "traits":traits,"trust":55,"stress":10,
            "history":[{"step":40,"kind":"talk","message":"private-message","reply":"private-reply",
                        "action":"ask","before":base,"after":traits}],
            "memories":[
                {"id":1,"step":1,"text":"old fact","approved":true},
                {"id":40,"step":40,"text":"new fact","approved":true},
                {"id":41,"step":41,"text":"private-draft","approved":false}
            ]
        }))
        .unwrap()
    }

    #[test]
    fn memory_text_requires_consent_and_explicit_export() {
        let mut v = view();
        v.history[0].action = "private-action".into();
        v.history[0].kind = "private-kind".into();
        for include in [false, true] {
            let text = v.graph(include).to_string();
            assert!(!text.contains("private"));
            assert_eq!(text.contains("old fact"), include);
            assert_eq!(text.contains("new fact"), include);
        }
    }

    #[test]
    fn graphify_node_link_snapshot_has_unique_ids_and_resolved_links() {
        let g = view().graph(true);
        assert_eq!(g["graph"]["schema_version"], 1);
        let mut ids = BTreeSet::new();
        for n in g["nodes"].as_array().unwrap() {
            assert!(ids.insert(n["id"].as_str().unwrap()));
            assert_eq!(n["file_type"], "concept");
            assert!(n["label"].is_string() && n["source_file"].is_string());
        }
        let mut arcs = BTreeSet::new();
        for e in g["links"].as_array().unwrap() {
            let (a, b) = (e["source"].as_str().unwrap(), e["target"].as_str().unwrap());
            assert!(ids.contains(a) && ids.contains(b));
            assert_eq!(e["confidence"], "EXTRACTED");
            assert!(e["source_file"].is_string());
            arcs.insert((a, b, e["relation"].as_str().unwrap()));
        }
        assert!(arcs.contains(&("step_40", "curiosity", "raised")));
        assert!(arcs.contains(&("step_40", "resolve", "lowered")));
        assert!(arcs.contains(&("step_40", "action_ask", "action")));
        assert!(arcs.contains(&("memory_40", "step_40", "from_step")));
        assert!(!ids.contains("step_1"));
    }
}
