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
        if let Some(text) = chunk["text"].as_str() {
            self.seq += 1;
            if self.deltas.len() == 128 {
                self.deltas.pop_front();
            }
            self.deltas
                .push_back(json!({"type":"delta","seq":self.seq,"text":text}));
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
    fn index(&self, rows: &[Record]) -> Result<usize, Error> {
        let old = &self.0;
        rows.iter()
            .position(|r| {
                r.request_id == old.request_id
                    && r.state == State::Running
                    && r.native_run == old.native_run
                    && r.request == old.request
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
    ) -> Result<Job, Error> {
        let mut rows = read(db)?;
        let i = self.index(&rows)?;
        let (row, following) = rows[i..].split_first_mut().ok_or(Error::Stale)?;
        row.execution = Some(json!({"mode":"chat","outcome":"completed"}));
        row.status(db, State::Completed, None, false)?;
        for next in following
            .iter_mut()
            .filter(|r| r.same(row) && queue::active(r.state) && r.path == row.path)
        {
            next.path.push(turn.into());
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
        "DELETE FROM owner_jobs WHERE json_extract(data,'$.request.selection.mode')='chat'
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
                // Only our chat-only worker publishes state and receipt atomically.
                // Interrupted full-owner work may have external effects.
                if row.native_run.is_empty() {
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
            .map(|row| schedule::Row {
                state: row.state,
                output: false,
                source: schedule::Source::None {},
            })
            .collect();
        let choice = schedule::decide(schedule::Request::Schedule { rows: decisions })
            .ok_or(Error::Invalid)?;
        let schedule::Response::Dispatch { index, .. } = choice else {
            return Ok(None);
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
        let facts = jobs::Facts {
            receipt: false,
            pending: false,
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
        run: generation::Runner,
    ) -> Result<Self, Error> {
        let host = Host::attach(profile)?;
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
