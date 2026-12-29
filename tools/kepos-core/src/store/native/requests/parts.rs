//! Crash boundary for ordinary foreground text. A confirmed length stop
//! replaces one cumulative checkpoint. The final receipt removes it inside
//! the append transaction. Recovery never opens a provider or runs tools.
use super::{
    Connection, Error, Host, Identity, OptionalExtension, RETENTION, Value, json, now, params,
};
use crate::store::{
    Reader, prompt,
    writer::{Change, TurnTarget, Writer},
};

pub(in crate::store::native) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS owner_parts(
            request TEXT PRIMARY KEY REFERENCES owner_runs(request) ON DELETE CASCADE,
            seq INTEGER NOT NULL, target TEXT NOT NULL, data TEXT NOT NULL
         ) STRICT;
         CREATE TRIGGER IF NOT EXISTS drop_part_on_receipt AFTER INSERT ON owner_receipts BEGIN
            DELETE FROM owner_parts WHERE request=new.request;
         END;
         CREATE TRIGGER IF NOT EXISTS drop_part_on_advance AFTER INSERT ON turns BEGIN
            DELETE FROM owner_parts WHERE request IN (SELECT request FROM owner_runs
                WHERE chat=new.chat AND branch=new.branch);
         END;
         CREATE TRIGGER IF NOT EXISTS drop_part_on_remove AFTER DELETE ON turns BEGIN
            DELETE FROM owner_parts WHERE request IN (SELECT request FROM owner_runs WHERE chat=old.chat)
                AND old.id IN (SELECT value FROM json_each(target,'$.path'));
         END;
         CREATE TRIGGER IF NOT EXISTS drop_part_on_edit AFTER UPDATE ON turns
         WHEN old.question IS NOT new.question OR old.answer IS NOT new.answer BEGIN
            DELETE FROM owner_parts WHERE request IN (SELECT request FROM owner_runs WHERE chat=old.chat)
                AND old.id IN (SELECT value FROM json_each(target,'$.path'));
         END;
         CREATE TRIGGER IF NOT EXISTS drop_part_on_prune AFTER DELETE ON branches BEGIN
            DELETE FROM owner_parts WHERE request IN (SELECT request FROM owner_runs
                WHERE chat=old.chat AND branch=json_extract(old.data,'$.id'));
         END;"
    )?;
    Ok(())
}

pub(in crate::store::native) struct Checkpoint {
    reader: Reader,
    key: String,
    target: TurnTarget,
    row: Value,
}

impl Identity {
    pub(in crate::store::native) fn checkpoint(
        &self,
        host: &Host,
        target: &TurnTarget,
        row: &Value,
    ) -> Option<Checkpoint> {
        self.plain_text.then(|| Checkpoint {
            reader: host.profile(),
            key: self.key.clone(),
            target: target.clone(),
            row: row.clone(),
        })
    }

    /// The caller still owns the model slot. Another request may already
    /// have moved the branch by the time the profile is reopened.
    pub(in crate::store::native) fn restore(&self, host: &Host) -> Result<(), Error> {
        let mut pending = host.writer.begin()?;
        let db = pending.journal();
        let Some((seq, raw, data)) = db
            .query_row(
                "SELECT p.seq,p.target,p.data FROM owner_parts p JOIN owner_runs r USING(request)
             WHERE p.request=? AND r.digest=? AND r.stamp>=?",
                params![self.key, self.hash, now()? - RETENTION],
                |r| {
                    Ok((
                        r.get::<_, usize>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(());
        };
        let target: TurnTarget = serde_json::from_str(&raw)?;
        let row: Value = serde_json::from_str(&data)?;
        if !(1..=3).contains(&seq)
            || row["energy"]["generation"]["stop"] != "interrupted"
            || row["energy"]["generation"]["calls"]
                .as_array()
                .is_none_or(|v| v.len() != seq)
            || row.get("execution").is_some()
            || row["answer"]
                .as_str()
                .is_none_or(|s| s.is_empty() || s.encode_utf16().count() > 64000)
        {
            return Err(Error::Incompatible);
        }
        if target.create.is_none()
            && !prompt::matches_path(db, &target.id, &target.branch, &target.path)?
        {
            return Err(Error::Stale);
        }
        let receipt = self.confirm(db, &target.id, &target.branch, &target.turn)?;
        pending.prepare_turn(target)?;
        pending.commit(
            Some(Change::Append {
                data,
                updated: now()?,
            }),
            Some(receipt),
        )
    }
}

impl Checkpoint {
    pub(in crate::store::native) fn save(
        &self,
        text: &str,
        energy: Value,
        seq: usize,
    ) -> Result<(), Error> {
        let mut row = self.row.clone();
        row["answer"] = json!(text);
        row["energy"] = energy;
        let writer = Writer::open(&self.reader.directory, self.reader.expected.clone())?;
        let pending = writer.begin()?;
        let db = pending.journal();
        let target = &self.target;
        if target.create.is_none()
            && !prompt::matches_path(db, &target.id, &target.branch, &target.path)?
        {
            return Err(Error::Stale);
        }
        if db.execute(
            "INSERT INTO owner_parts(request,seq,target,data)
             SELECT request,?2,?3,?4 FROM owner_runs WHERE request=?1 AND chat=?5 AND branch=?6
             AND NOT EXISTS(SELECT 1 FROM owner_receipts WHERE request=?1)
             ON CONFLICT(request) DO UPDATE SET seq=excluded.seq,data=excluded.data
             WHERE excluded.seq=owner_parts.seq+1 AND excluded.target=owner_parts.target",
            params![
                self.key,
                seq,
                serde_json::to_string(target)?,
                row.to_string(),
                target.id,
                target.branch
            ],
        )? != 1
        {
            return Err(Error::Stale);
        }
        pending.finish()
    }
}

/// Only invoked on startup under the profile lease. An incompatible or
/// stale checkpoint must not prevent opening the remaining conversations.
pub(in crate::store::native) fn recover(host: &Host) -> Result<(), Error> {
    let db = host.reader.connect(false)?;
    host.reader.verify(&db)?;
    let mut query = db.prepare(
        "SELECT request,digest FROM owner_parts JOIN owner_runs USING(request) ORDER BY stamp",
    )?;
    let rows = query
        .query_map([], |r| {
            Ok(Identity {
                key: r.get(0)?,
                hash: r.get(1)?,
                plain_text: true,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(query);
    drop(db);
    for identity in rows {
        match identity.restore(host) {
            Err(Error::Unavailable) => return Err(Error::Unavailable),
            Ok(()) | Err(_) => (),
        }
    }
    Ok(())
}
