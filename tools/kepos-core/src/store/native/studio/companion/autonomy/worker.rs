use super::*;
use std::{
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

/// Held exclusively by the owning profile. The thread holds a weak handle.
/// Only the current actor's credential can be copied into an admitted turn.
pub(in crate::store) struct LifeWorker {
    cancel: Arc<AtomicBool>,
    wake: thread::Thread,
    keys: Credentials,
}
impl Drop for LifeWorker {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.wake.unpark();
    }
}

struct Job {
    host: Host,
    id: String,
    owner: Weak<Mutex<Option<LifeWorker>>>,
    cancel: Arc<AtomicBool>,
    deadline: Instant,
}

pub(super) fn start(host: &Host, id: &str, keys: Credentials) -> Result<LifeWorker> {
    let job = Job::prepare(host, id)?;
    let cancel = job.cancel.clone();
    let handle = thread::Builder::new()
        .name("kepos-life".into())
        .spawn(move || job.run())
        .map_err(|_| Problem("busy"))?;
    Ok(LifeWorker {
        cancel,
        wake: handle.thread().clone(),
        keys,
    })
}

enum Work {
    Stop,
    Wait(Duration),
    Step(Box<(field::Request, Roster)>),
}

impl Job {
    fn prepare(host: &Host, id: &str) -> Result<Self> {
        let mut profile = host.profile();
        let owner = Arc::downgrade(&profile.life_worker);
        profile.life_worker = Default::default();
        let mut private = Host::attach(profile)?;
        private.terminal = false;
        private.projects = host.projects.clone();
        private.models = host.models.clone();
        // Use independent analysis state. A background turn has no permission to
        // interrupt a foreground model call or cancel the owner's other work.
        let db = host.reader.connect(false)?;
        host.reader.verify(&db)?;
        let end = journal::load(&db, id)?.expires_at;
        let deadline = Instant::now()
            + Duration::from_millis(end.saturating_sub(now()?).clamp(0, 86_400_000) as u64);
        Ok(Self {
            host: private,
            id: id.into(),
            owner,
            cancel: Arc::new(AtomicBool::new(false)),
            deadline,
        })
    }

    fn alive(&self) -> bool {
        !self.cancel.load(Ordering::Acquire) && self.owner.strong_count() > 0
    }
    fn run(&self) {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.drive()))
            .unwrap_or(Err(Problem("storage")));
        if let Some(owner) = self.owner.upgrade()
            && let Ok(mut slot) = owner.lock()
            && slot
                .as_ref()
                .is_some_and(|w| Arc::ptr_eq(&w.cancel, &self.cancel))
        {
            if let Err(e) = result {
                let _ = journal::fail(&self.host, &self.id, e.0);
            }
            slot.take();
        }
    }
    fn drive(&self) -> Result<()> {
        while self.alive() {
            match self.reserve()? {
                Work::Stop => break,
                Work::Wait(d) => thread::park_timeout(d),
                Work::Step(ticket) => {
                    let (req, roster) = *ticket;
                    let result = field::run(&self.host, &roster, req, &|| {
                        self.alive() && Instant::now() < self.deadline
                    });
                    self.finish(&roster, result)?;
                }
            }
        }
        Ok(())
    }
    fn reserve(&self) -> Result<Work> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(Work::Stop);
        };
        let slot = owner.lock().map_err(|_| Problem("busy"))?;
        let Some(controller) = slot
            .as_ref()
            .filter(|w| Arc::ptr_eq(&w.cancel, &self.cancel))
        else {
            return Ok(Work::Stop);
        };
        let tx = self.host.writer.begin()?;
        let db = tx.journal();
        let mut s = journal::load(db, &self.id)?;
        if s.status != Running || s.acting.is_some() {
            return Ok(Work::Stop);
        }
        let at = now()?;
        let until = self.deadline.saturating_duration_since(Instant::now());
        if at >= s.expires_at || until.is_zero() {
            s.transition(Done, Some("deadline"));
        } else if s.completed >= s.turns {
            s.transition(Done, Some("turns"));
        } else {
            let due = s.next_at.ok_or(Problem("storage"))?;
            if due > at {
                return Ok(Work::Wait(
                    Duration::from_millis((due - at) as u64).min(until),
                ));
            }
            s.authorize(!controller.keys.is_empty(), &controller.keys)?;
            let world = journal::world(db, &self.id, s.seq)?;
            let mut actors = world.actors.iter().filter(|a| a.id != "human");
            let id = actors
                .nth(s.rotation as usize % (world.actors.len() - 1))
                .ok_or(Problem("invalid"))?
                .id
                .clone();
            let model = s.models.get(&id).cloned();
            if model.is_some() && s.used_calls >= s.calls {
                s.transition(Done, Some("calls"));
            } else if model.is_some() && self.host.reader.model_busy.load(Ordering::Acquire) {
                // Yield without consuming a reservation. Hard wall-clock time
                // still advances while a foreground task owns the model.
                return Ok(Work::Wait(Duration::from_millis(750).min(until)));
            } else {
                let _guard = EDIT.lock().map_err(|_| Problem("busy"))?;
                let roster = Roster::read(&self.host.reader.directory)?;
                let revision = roster.open(&id)?.view()?.revision;
                let recent = journal::prepare(db, &s, &id)?;
                let key = controller.keys.get(&id).cloned();
                let request = field::Request::autonomous(
                    world,
                    id.clone(),
                    revision,
                    recent,
                    model.clone(),
                    key,
                );
                // Reserve *before* dispatch. Only confirmed no-model routes
                // refund. An interrupted or ambiguous attempt remains charged.
                s.used_calls += u32::from(model.is_some());
                s.acting = Some(id);
                s.next_at = None;
                s.earliest_at = at + i64::from(s.interval) * 1000;
                journal::save(db, &s)?;
                tx.finish()?;
                return Ok(Work::Step(Box::new((request, roster))));
            }
        }
        journal::save(db, &s)?;
        tx.finish()?;
        Ok(Work::Stop)
    }

    fn finish(&self, roster: &Roster, result: std::result::Result<Value, Failure>) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let _slot = owner.lock().map_err(|_| Problem("busy"))?;
        let tx = self.host.writer.begin()?;
        let db = tx.journal();
        let mut s = journal::load(db, &self.id)?;
        let actor = s.acting.take().ok_or(Problem("revision"))?;
        let at = now()?;
        if at >= s.expires_at || Instant::now() >= self.deadline {
            s.transition(Done, Some("deadline"));
        }
        match result {
            Ok(reply) if reply["scene"]["event"].is_object() => {
                let scene = &reply["scene"];
                let world: World = serde_json::from_value(scene["world"].clone())?;
                validate(&world)?;
                let event = &scene["event"];
                let text = event["reply"]
                    .as_str()
                    .ok_or(Problem("storage"))?
                    .to_owned();
                let used = scene["modelUsed"].as_bool().ok_or(Problem("storage"))?;
                let selected = s.models.get(&actor);
                let source = reply["companion"]["mind"]["episodes"]
                    .as_array()
                    .and_then(|list| list.last())
                    .map(|e| &e["source"])
                    .unwrap_or(&Value::Null);
                let actual = source["model"].as_str();
                let model = actual.or_else(|| selected.map(String::as_str));
                if selected.is_some() && !used {
                    s.used_calls = s.used_calls.saturating_sub(1);
                }
                let mut frame = json!({"action":event["action"],"target":event["target"],
                    "gesture":event["gesture"],"trace":scene["trace"],"modelUsed":used,
                    "model":if used {model.unwrap_or_default()} else {"rules"}});
                if used && (actual.is_none() || source["requested"] == true) {
                    frame["modelRequested"] = json!(true);
                }
                // Record only the field mood and trust in this visible target.
                // Never copy the mind, other bonds or private recollections into a replay.
                let mind = &reply["companion"]["mind"];
                if let Some(mood) = mind["mood"].as_i64() {
                    frame["mood"] = json!(mood);
                }
                if let Some(target) = event["target"].as_str()
                    && s.names.contains_key(target)
                    && let Some(trust) = mind["bonds"]
                        .as_array()
                        .and_then(|peers| peers.iter().find(|p| p["peer"] == target))
                        .and_then(|p| p["trust"].as_i64())
                {
                    frame["trust"] = json!(trust);
                }
                if let Some(name) = reply["companion"]["harness"]["name"].as_str() {
                    frame["harness"] = json!(name);
                }
                s.completed += 1;
                s.rotation = (s.rotation + 1) % (world.actors.len() - 1) as u32;
                let wait = scene["waitSeconds"].as_u64().unwrap_or_default().min(12) as u32;
                s.earliest_at = at + i64::from(wait.max(s.interval)) * 1000;
                if s.completed >= s.turns {
                    s.transition(Done, Some("turns"))
                } else if used && s.used_calls >= s.calls {
                    s.transition(Done, Some("calls"))
                } else if s.status == Running {
                    s.next_at = Some(s.earliest_at)
                }
                journal::append(db, &mut s, &world, &actor, text, frame, roster)?;
            }
            issue => {
                if s.status == Running {
                    let reason = match issue {
                        Ok(reply) => match reply["issue"].as_str() {
                            Some("quota") => "quota",
                            Some("provider") => "provider",
                            Some("credential") => "credential",
                            Some("revision") => "revision",
                            Some("graph") => "graph",
                            Some("storage") => "storage",
                            Some("limit" | "budget") => "limit",
                            Some("invalid") => "invalid",
                            _ => "model",
                        },
                        Err(Failure::Busy) => "busy",
                        Err(Failure::Store(_)) => "storage",
                        Err(_) => "model",
                    };
                    s.transition(Failed, Some(reason));
                }
                journal::save(db, &s)?;
            }
        }
        tx.finish()?;
        Ok(())
    }
}

#[test]
fn reservations_precede_dispatch_and_only_confirmed_rule_decisions_refund() {
    use crate::store::native::tests::fixture;
    fixture(|owner| {
        let host = tests::web(owner);
        let mut input = tests::start(&host);
        let world: World = serde_json::from_value(input["world"].take()).unwrap();
        let a = &world.actors[1].id;
        let b = &world.actors[2].id;
        let at = now().unwrap();
        let roster = Roster::read(&host.reader.directory).unwrap();
        let id = "unit-test";
        let mut s = Summary {
            id: id.into(),
            title: world.title.clone(),
            names: journal::names(&roster, &world).unwrap(),
            status: Running,
            reason: None,
            started_at: at,
            expires_at: at + 60_000,
            next_at: Some(at),
            earliest_at: at,
            rotation: 0,
            completed: 0,
            used_calls: 0,
            turns: 3,
            calls: 1,
            interval: 2,
            minutes: 1,
            acting: None,
            seq: 0,
            parent: None,
            models: Models::from([
                (a.clone(), "openrouter:example/demo".into()),
                (b.clone(), "ollama:sample".into()),
            ]),
        };
        let tx = host.writer.begin().unwrap();
        journal::append(
            tx.journal(),
            &mut s,
            &world,
            "human",
            String::new(),
            json!({}),
            &roster,
        )
        .unwrap();
        tx.finish().unwrap();
        // Exercise the real admission and journal, without ever invoking a provider.
        let job = Job::prepare(&host, id).unwrap();
        let dummy = "opaque-test-credential";
        let keys: Credentials = serde_json::from_value(json!({a:{"token":dummy}})).unwrap();
        *host.reader.life_worker.lock().unwrap() = Some(LifeWorker {
            wake: thread::current(),
            cancel: job.cancel.clone(),
            keys,
        });
        let read = || journal::load(&host.reader.connect(false).unwrap(), id).unwrap();
        host.reader.model_busy.store(true, Ordering::Release);
        assert!(matches!(job.reserve().unwrap(), Work::Wait(_)));
        assert_eq!(read().used_calls, 0);
        host.reader.model_busy.store(false, Ordering::Release);
        assert!(matches!(job.reserve().unwrap(), Work::Step(_)));
        assert_eq!(read().used_calls, 1);
        assert_eq!(read().acting.as_ref(), Some(a));
        assert!(matches!(job.reserve().unwrap(), Work::Stop));
        let result = |used: bool| {
            Ok(
                json!({"scene":{"event":{"reply":"Да","target":"human","gesture":"wave","action":"ask"},
           "world":world,"modelUsed":used,"waitSeconds":9,"trace":[]}}),
            )
        };
        job.finish(&roster, result(false)).unwrap();
        let mut s = read();
        assert_eq!(s.used_calls, 0);
        assert!(s.next_at.unwrap() >= at + 9_000);
        assert!(matches!(job.reserve().unwrap(), Work::Wait(_)));
        // Move the persisted next due time forward in this fixture.
        s.next_at = Some(at);
        let tx = host.writer.begin().unwrap();
        journal::save(tx.journal(), &s).unwrap();
        tx.finish().unwrap();
        assert!(matches!(job.reserve().unwrap(), Work::Step(_)));
        assert_eq!(read().acting.as_ref(), Some(b));
        job.finish(&roster, result(true)).unwrap();
        let s = read();
        assert_eq!(s.reason.as_deref(), Some("calls"));
        assert_eq!(s.used_calls, 1);
        assert!(matches!(job.reserve().unwrap(), Work::Stop));
        let reply = journal::report(&host, Some(id), Some(0)).unwrap();
        assert!(!reply.to_string().contains(dummy));
        assert_eq!(reply["life"]["events"][1]["model"], "rules");
        assert!(reply["life"]["events"][1].get("modelRequested").is_none());
        assert_eq!(reply["life"]["events"][2]["modelRequested"], true);
        host.reader.life_worker.lock().unwrap().take();
        assert!(!job.alive());
    });
}
