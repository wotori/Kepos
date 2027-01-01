//! Bridge between an SDK graph ticket and a host-authorized inference.
//! Never expose the prompt, cursor's message, or credentials through polling.
//! The caller commits the proposed result with its original revision only
//! after all checks pass. Neither polling nor replay invokes a provider.
use super::{Failure, Host, Value, external, json};
use kepos_companion::Source;
use kepos_npc::{
    Prompt,
    graph::{Cycle, Graph, Visit},
};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};

struct Running {
    directory: PathBuf,
    id: String,
    path: Value,
}
static RUNNING: Mutex<Vec<Running>> = Mutex::new(Vec::new());
struct Guard<'a>(&'a Host, &'a str);
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = RUNNING.lock() {
            active.retain(|v| v.directory != self.0.reader.directory || v.id != self.1);
        }
    }
}

pub(super) fn status(host: &Host, id: &str) -> Value {
    let path = RUNNING.lock().ok().and_then(|v| {
        v.iter()
            .find(|r| r.directory == host.reader.directory && r.id == id)
            .map(|r| r.path.clone())
    });
    json!({"progress":path})
}

pub(super) struct Decision {
    pub raw: Option<String>,
    pub source: Source,
    pub trace: Vec<Visit>,
    pub wait: u8,
}

pub(super) struct Route<'a> {
    pub actor: &'a str,
    pub graph: &'a Graph,
    pub model: Option<&'a str>,
    pub access: Option<external::Access>,
}

impl Route<'_> {
    pub fn decide(
        self,
        host: &Host,
        cycle: Cycle<'_>,
        prompt: &mut Prompt,
        connected: &dyn Fn() -> bool,
    ) -> Result<Result<Decision, &'static str>, Failure> {
        let start = Instant::now();
        let mut reserved = 0;
        let (raw, source) = if cycle.uses_model() {
            let Some(model) = self.model else {
                return Ok(Err("graph"));
            };
            if cycle.guide(prompt).is_err() {
                return Ok(Err("graph"));
            }
            // A conservative reservation when no provider-independent tokenizer
            // exists. Charge UTF-8 bytes for input/schema plus the full output
            // allowance and chat template overhead, never report it as usage.
            reserved = (prompt.system.len()
                + prompt.user.len()
                + prompt.schema.to_string().len()
                + 640
                + 512) as u32;
            if self.graph.budget.tokens.is_some_and(|max| reserved > max) {
                return Ok(Err("budget"));
            }
            {
                let mut active = RUNNING.lock().map_err(|_| Failure::Busy)?;
                if active
                    .iter()
                    .any(|r| r.id == self.actor && r.directory == host.reader.directory)
                {
                    return Err(Failure::Busy);
                }
                // Only expose the shape of the running graph. In particular,
                // never return branch text, guide contents or recalled messages.
                let topology: Vec<_> = self
                    .graph
                    .nodes
                    .iter()
                    .map(|n| {
                        json!({
                            "id":n.id,"kind":n.kind,"next":n.next
                        })
                    })
                    .collect();
                active.push(Running {
                    directory:host.reader.directory.clone(),
                    id:self.actor.into(),
                    path:json!({"visits":cycle.visits(),"current":cycle.active(),"revision":self.graph.revision,
                        "topology":topology,"entry":self.graph.entry})
                });
            }
            let _guard = Guard(host, self.actor);
            let in_time = || {
                self.graph
                    .budget
                    .seconds
                    .is_none_or(|s| start.elapsed().as_secs() < u64::from(s))
            };
            let timeout = Duration::from_secs(u64::from(self.graph.budget.seconds.unwrap_or(60)))
                .saturating_sub(start.elapsed());
            if timeout.is_zero() {
                return Ok(Err("budget"));
            }
            let result = external::decide(
                host,
                model.to_owned(),
                self.access,
                prompt,
                timeout,
                &|| connected() && in_time(),
            );
            if !in_time() {
                return Ok(Err("budget"));
            }
            match result? {
                Ok((raw, source)) => (Some(raw), source),
                Err(code) => return Ok(Err(code)),
            }
        } else {
            (None, Source::Rules)
        };
        if !connected() {
            return Err(Failure::Disconnected);
        }
        host.reader.check()?;
        let Ok((trace, wait)) = cycle.finish(reserved, start.elapsed().as_millis() as u64) else {
            return Ok(Err("budget"));
        };
        Ok(Ok(Decision {
            raw,
            source,
            trace,
            wait,
        }))
    }
}
