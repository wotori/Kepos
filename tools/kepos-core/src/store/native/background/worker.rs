use super::*;
#[cfg(test)]
mod tests;
use crate::{schedule, store::Reader};
use std::{collections::VecDeque, thread, time::Duration};

#[derive(Default)]
pub(super) struct Live {
    pub id: String,
    pub cancelled: bool,
    seq: u64,
    deltas: VecDeque<Value>,
}
impl Live {
    fn emit(&mut self, chunk: Value) -> bool {
        if self.cancelled {
            return false;
        }
        if chunk["text"].is_string() || chunk["stage"].is_string() {
            self.seq += 1;
            if self.deltas.len() == 128 {
                self.deltas.pop_front();
            }
            self.deltas
                .push_back(if let Some(stage) = chunk["stage"].as_str() {
                    json!({"type":"stage","seq":self.seq,"stage":stage})
                } else {
                    json!({"type":"delta","seq":self.seq,"text":chunk["text"]})
                });
        }
        true
    }
    pub fn events(&self, db: &Connection, row: &mut Record, after: u64) -> Result<Value, Error> {
        let mut events = row.log.clone();
        if self.id == row.request_id && row.state == State::Running {
            if row.seq < self.seq {
                // Cursor durability without writing private token deltas.
                journal::apply(
                    db,
                    Job::Checkpoint {
                        request: self.id.clone(),
                        seq: self.seq as i64,
                    },
                )?;
                row.seq = self.seq;
            }
            events.extend(self.deltas.iter().cloned());
        }
        events.retain(|v| v["seq"].as_u64().is_some_and(|s| s > after));
        let reset = row.seq.checked_sub(after) != Some(events.len() as u64);
        Ok(json!({"job":row.summary(false),"events":events,"reset":reset}))
    }
}

pub(in crate::store::native) struct Ticket(Record);
impl Ticket {
    pub(in crate::store::native) fn key(&self) -> &str {
        &self.0.request_id
    }
    fn index(&self, rows: &[Record]) -> Result<usize, Error> {
        let old = &self.0;
        rows.iter()
            .position(|r| {
                r.request_id == old.request_id
                    && r.state == State::Running
                    && r.native_run == old.native_run
                    && r.request == old.request
                    && r.depends_on == old.depends_on
                    && r.pinned == old.pinned
                    && r.id == old.id
                    && r.branch == old.branch
                    && r.path == old.path
                    && r.order == old.order
                    && r.created_at == old.created_at
            })
            .ok_or(Error::Stale)
    }
    /// Run under the guarded append transaction. Cancellation, removal or a
    /// competing branch write must roll back *all* changes, including followers.
    pub(in crate::store::native) fn confirm(
        &self,
        db: &Connection,
        id: &str,
        turn: &str,
        execution: &Value,
    ) -> Result<Job, Error> {
        let mut rows = read(db)?;
        let i = self.index(&rows)?;
        let (row, following) = rows[i..].split_first_mut().ok_or(Error::Stale)?;
        if !crate::library::view::valid_execution(execution)
            || execution["mode"] != row.request["selection"]["mode"]
        {
            return Err(Error::Invalid);
        }
        let state: State = serde_json::from_value(execution["outcome"].clone())?;
        row.execution = Some(execution.clone());
        row.status(db, state, None, false)?;
        for next in following
            .iter_mut()
            .filter(|r| r.same(row) && queue::active(r.state) && r.path == row.path)
        {
            next.path.push(turn.into());
            if state != State::Completed && next.state == State::Queued {
                next.status(db, State::Paused, Some(AFTER), false)?;
                continue;
            }
            if journal::apply(
                db,
                Job::Update {
                    request: next.request_id.clone(),
                    data: serde_json::to_string(next)?,
                },
            )? != 1
            {
                return Err(Error::Stale);
            }
        }
        Ok(Job::Receipt {
            request: row.request_id.clone(),
            id: id.into(),
            branch: row.branch.clone(),
            turn: turn.into(),
            stamp: now()?,
        })
    }
}

fn recover(host: &Host) -> Result<(), Error> {
    let pending = host.writer.begin()?;
    let db = pending.journal();
    let before = now()? - super::LIFETIME;
    db.execute(
        "DELETE FROM owner_jobs WHERE (json_extract(data,'$.request.selection.mode')='chat' OR length(json_extract(data,'$.nativeRun'))=36)
         AND json_extract(data,'$.updatedAt')<=?",
        [before],
    )?;
    db.execute(
        "DELETE FROM owner_receipts WHERE paths IS NULL AND stamp<? AND NOT EXISTS
        (SELECT 1 FROM owner_jobs j WHERE j.request=owner_receipts.request)",
        [before],
    )?;
    let mut rows = read(db)?;
    let evidence = rows
        .iter()
        .map(|r| jobs::Row {
            state: r.state,
            receipt: r.state == State::Completed,
            pending: false,
        })
        .collect();
    let Some(jobs::Response::Recovered { actions }) =
        jobs::decide(jobs::Request::Recover { rows: evidence })
    else {
        return Err(Error::Incompatible);
    };
    for (row, action) in rows.iter_mut().zip(actions) {
        match action {
            jobs::Action::Pause => row.status(
                db,
                State::Paused,
                Some("После перезапуска подтвердите задание заново."),
                false,
            )?,
            jobs::Action::Unknown if row.state == State::Running => {
                // A file may already have been renamed at process death.
                if row.native_run.is_empty() || row.agent() {
                    row.status(
                        db,
                        State::Unknown,
                        Some("Результат неизвестен. Сверьте историю и файлы перед повтором."),
                        false,
                    )?;
                } else {
                    row.status(
                        db,
                        State::Paused,
                        Some("После перезапуска подтвердите задание заново."),
                        false,
                    )?;
                }
            }
            _ => {}
        }
    }
    pending.finish()
}

struct Worker {
    host: Host,
    live: Arc<Mutex<Live>>,
    epoch: String,
    run: generation::Runner,
}
impl Worker {
    fn take(&self) -> Result<Option<Record>, Error> {
        let guard = self.host.writer.begin()?;
        let db = guard.journal();
        let mut rows = read(db)?;
        let decisions = rows
            .iter()
            .enumerate()
            .map(|(i, row)| schedule::Row {
                state: row.state,
                output: row.native_run == self.epoch
                    && row.turn.is_some()
                    && row.execution.as_ref().is_some_and(|e| {
                        matches!(e["operation"].as_str(), Some("create" | "edit"))
                    }),
                source: match &row.depends_on {
                    Some(key) if row.state == State::Queued => rows[..i]
                        .iter()
                        .position(|r| &r.request_id == key && r.same(row))
                        .map_or(schedule::Source::Stale {}, |index| {
                            schedule::Source::Previous { index }
                        }),
                    _ => schedule::Source::None {},
                },
            })
            .collect();
        let choice = schedule::decide(schedule::Request::Schedule { rows: decisions })
            .ok_or(Error::Invalid)?;
        let index = match choice {
            schedule::Response::Dispatch { index, .. } => index,
            schedule::Response::Idle {} => return Ok(None),
            schedule::Response::PauseDependency { index } => {
                settle(db, &mut rows, index, State::Paused, AFTER)?;
                guard.finish()?;
                return self.take();
            }
        };
        let row = &mut rows[index];
        if row.native_run != self.epoch {
            return Err(Error::Stale);
        }
        row.status(db, State::Running, None, false)?;
        *self.live.lock().map_err(|_| Error::Unavailable)? = Live {
            id: row.request_id.clone(),
            seq: row.seq,
            ..Default::default()
        };
        guard.finish()?;
        Ok(Some(rows.remove(index)))
    }

    fn fail(&self, ticket: Ticket, err: Failure) -> Result<(), Error> {
        let guard = self.host.writer.begin()?;
        let db = guard.journal();
        let mut rows = read(db)?;
        let Ok(i) = ticket.index(&rows) else {
            return Ok(());
        };
        let pending = db
            .prepare_cached("SELECT 1 FROM owner_receipts WHERE request=? AND turn IS NULL")?
            .exists([ticket.key()])?;
        let facts = jobs::Facts {
            receipt: false,
            pending,
            ambiguous: false,
            aborted: false,
            error: true,
            status: err.status(),
        };
        let Some(jobs::Response::Resolved { action }) =
            jobs::decide(jobs::Request::Resolve { facts })
        else {
            return Err(Error::Invalid);
        };
        let (state, message) = match action {
            jobs::Action::Unknown => (State::Unknown, "Сверьте историю и файл перед повтором."),
            _ if ticket.0.agent() && matches!(err, Failure::Store(Error::Unavailable)) => {
                (State::Unknown, "Сверьте историю и файл перед повтором.")
            }
            jobs::Action::Pause if err == Failure::AnotherModel => (
                State::Paused,
                "Другая модель уже в памяти. Проверьте настройки загрузки.",
            ),
            jobs::Action::Pause => (
                State::Paused,
                "История ветки изменилась. Проверьте её перед продолжением.",
            ),
            _ => (
                State::Failed,
                "Не удалось выполнить задание. Проверьте модель и ветку.",
            ),
        };
        settle(db, &mut rows, i, state, message)?;
        guard.finish()
    }

    fn step(&self) -> Result<bool, Error> {
        // Leave the job queued (and cancellable) during foreground inference.
        let _slot = match self.host.acquire_slot() {
            Err(Failure::Busy) => {
                thread::sleep(Duration::from_millis(200));
                return Ok(true);
            }
            Err(_) => return Err(Error::Unavailable),
            Ok(slot) => slot,
        };
        let Some(row) = self.take()? else {
            return Ok(false);
        };
        let ticket = Ticket(row);
        let result = ticket.0.input().and_then(|input| {
            if ticket.0.agent() {
                let mut payload = ticket.0.payload()?;
                if let Some(key) = &ticket.0.depends_on {
                    let reader = self.host.reader.connect(false)?;
                    self.host.reader.verify(&reader)?;
                    let previous = read(&reader)?
                        .into_iter()
                        .find(|r| {
                            r.request_id == *key
                                && r.state == State::Completed
                                && r.native_run == self.epoch
                                && r.same(&ticket.0)
                        })
                        .ok_or(Error::Stale)?;
                    let view = self.host.reopen_file(
                        json!({"id":previous.id,"branch":previous.branch,"fileTurn":previous.turn}),
                    )?;
                    let file = view.get("activeFile").ok_or(Error::Stale)?;
                    payload["selection"]["target"] =
                        json!({"name":file["name"],"version":file["version"]});
                }
                return self.host.agent_turn(
                    payload,
                    &mut |event| self.live.lock().is_ok_and(|mut l| l.emit(event)),
                    self.run,
                    Some(&ticket),
                );
            }
            let plan = input.plan()?;
            self.host.generate(
                input,
                plan,
                Some(&ticket),
                &mut |chunk| self.live.lock().is_ok_and(|mut l| l.emit(chunk)),
                self.run,
            )
        });
        if let Err(e) = result {
            self.fail(ticket, e)?;
        }
        *self.live.lock().map_err(|_| Error::Unavailable)? = Live::default();
        Ok(true)
    }
}

impl Queue {
    pub(in crate::store::native) fn start(
        profile: Reader,
        projects: generation::Projects,
        files: super::super::workspace::Files,
        editor: generation::EditorConfig,
        run: generation::Runner,
    ) -> Result<Self, Error> {
        let mut host = Host::attach(profile)?;
        host.projects = Some(projects);
        host.files = files;
        host.editor = editor;
        recover(&host)?;
        let (wake, rx) = mpsc::sync_channel(1);
        let queue = Self {
            epoch: uuid()?,
            wake,
            live: Default::default(),
        };
        let worker = Worker {
            host,
            epoch: queue.epoch.clone(),
            live: queue.live.clone(),
            run,
        };
        thread::Builder::new()
            .name("kepos-jobs".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    loop {
                        match worker.step() {
                            Ok(true) => {},
                            Ok(false) => break,
                            Err(_) => {
                                eprintln!("Очередь Kepos остановлена. Проверьте историю и перезапустите сервер.");
                                return;
                            }
                        }
                    }
                }
            })
            .map_err(|_| Error::Unavailable)?;
        Ok(queue)
    }
}
