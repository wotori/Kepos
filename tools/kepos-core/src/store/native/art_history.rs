//! Append-only topic timelines. Accept a card only when the gallery takes
//! it for display. Prefetch, replay, favorites and conversations are separate.
//! Stable positions let the player loop over a snapshot while other readers
//! continue the same topic. No model call holds a database transaction.
use super::{Error, Failure, Host, now};
use crate::art::{Card, live};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS art_history(
            subject TEXT NOT NULL, position INTEGER NOT NULL, shown INTEGER NOT NULL,
            title_key TEXT NOT NULL, body_key TEXT NOT NULL, card TEXT NOT NULL,
            PRIMARY KEY(subject,position), UNIQUE(subject,title_key), UNIQUE(subject,body_key)
        ) STRICT;",
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Topics {
        #[serde(default)]
        offset: u32,
    },
    Read {
        topic: String,
        index: u32,
    },
    Show {
        card: Card,
    },
}

fn subject(name: &str) -> Result<String, Error> {
    live::subject(name)
        .map(|name| name.to_lowercase())
        .ok_or(Error::Invalid)
}

fn key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

impl Host {
    /// Revisit previously shown cards for these subjects, interleaved with
    /// editorial material. Never pull unrelated personal topics into a mix.
    pub(super) fn collection_read(
        &self,
        topics: &[String],
        recent: &[String],
        seed: u32,
        round: u32,
    ) -> Result<Card, Error> {
        use crate::art::{self, TOPIC_COUNT, collection::SURPRISE};
        let db = self.reader.connect(false)?;
        self.reader.verify(&db)?;
        let mut stmt = db.prepare(
            "SELECT card FROM art_history WHERE subject=? ORDER BY position DESC LIMIT 17",
        )?;
        let fresh = |card: &Card| !recent.iter().any(|t| t == &card.title);
        let mut saved = None;
        for offset in 0..=topics.len() {
            let i = (seed as usize + round as usize + offset) % (topics.len() + 1);
            let name = topics.get(i).map_or(SURPRISE, String::as_str);
            let mut rows = stmt.query([subject(name)?])?;
            while let Some(row) = rows.next()? {
                let card: Card = serde_json::from_str(&row.get::<_, String>(0)?)?;
                if !card.valid() {
                    return Err(Error::Incompatible);
                }
                if fresh(&card) {
                    if round.is_multiple_of(2) {
                        return Ok(card);
                    }
                    saved = Some(card);
                    break;
                }
            }
            if saved.is_some() {
                break;
            }
        }
        let start = round.wrapping_mul(TOPIC_COUNT);
        let mut fallback = None;
        for offset in 0..TOPIC_COUNT * 16 {
            let card = art::card(seed, start.wrapping_add(offset));
            if fresh(&card) {
                if topics
                    .iter()
                    .any(|name| name.to_lowercase() == card.topic.to_lowercase())
                {
                    return Ok(card);
                }
                fallback.get_or_insert(card);
            }
        }
        Ok(saved.or(fallback).unwrap_or_else(|| art::card(seed, start)))
    }

    // The small prompt window is only a hint. Check the indexed archive
    // before returning a focused result, including after a session restart.
    pub(in crate::store::native) fn art_already_shown(&self, card: &Card) -> Result<bool, Error> {
        let db = self.reader.connect(false)?;
        self.reader.verify(&db)?;
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM art_history WHERE subject=?1 AND title_key=?2)
                 OR EXISTS(SELECT 1 FROM art_history WHERE subject=?1 AND body_key=?3)",
            params![subject(&card.topic)?, key(&card.title), key(&card.body)],
            |row| row.get(0),
        )?)
    }

    pub(in crate::store::native) fn topic_context(
        &self,
        req: &mut live::Request,
    ) -> Result<(), Error> {
        let name = subject(req.topic.as_deref().ok_or(Error::Invalid)?)?;
        let db = self.reader.connect(false)?;
        self.reader.verify(&db)?;
        let mut stmt = db.prepare(
            "SELECT position,card FROM art_history WHERE subject=? ORDER BY position DESC LIMIT 16",
        )?;
        let mut rows = stmt.query([name])?;
        req.index = 0;
        req.recent.clear();
        req.previous.clear();
        while let Some(row) = rows.next()? {
            let card: Card = serde_json::from_str(&row.get::<_, String>(1)?)?;
            if req.recent.is_empty() {
                req.topic = Some(card.topic);
                req.index = row.get::<_, u32>(0)?.checked_add(1).ok_or(Error::Limit)?;
            }
            if req.previous.len() < 3 {
                req.previous.push(card.body);
            }
            req.recent.push(card.title);
        }
        Ok(())
    }

    pub(super) fn art_history(&self, data: Value) -> Result<Value, Failure> {
        let req: Request = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        match req {
            Request::Show { card } => {
                let title = key(&card.title);
                let body = key(&card.body);
                if !card.valid()
                    || card.title.chars().count() > live::MAX_TITLE
                    || title.is_empty()
                    || body.is_empty()
                    || card.source != "Локальная модель · без проверки"
                {
                    return Err(Error::Invalid.into());
                }
                let name = subject(&card.topic)?;
                let guard = self.writer.begin()?;
                let db = guard.journal();
                let index: u32 = db.query_row(
                    "SELECT coalesce(max(position)+1,0) FROM art_history WHERE subject=?",
                    [&name],
                    |r| r.get(0),
                )?;
                let added = db.execute(
                    "INSERT INTO art_history(subject,position,shown,title_key,body_key,card)
                     VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT DO NOTHING",
                    params![name, index, now()?, title, body, json!(card).to_string()],
                )?;
                guard.finish()?;
                Ok(json!({"added":added==1,"index":index}))
            }
            Request::Read { topic, index } => {
                let name = subject(&topic)?;
                let db = self.reader.connect(false)?;
                self.reader.verify(&db)?;
                let (raw, count) = db
                    .query_row(
                        "SELECT card,(SELECT max(position)+1 FROM art_history WHERE subject=?1)
                     FROM art_history WHERE subject=?1 AND position=?2",
                        params![name, index],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)),
                    )
                    .map_err(|e| {
                        if matches!(e, rusqlite::Error::QueryReturnedNoRows) {
                            Error::Missing
                        } else {
                            e.into()
                        }
                    })?;
                let card: Card = serde_json::from_str(&raw).map_err(|_| Error::Incompatible)?;
                if !card.valid() {
                    return Err(Error::Incompatible.into());
                }
                Ok(json!({"card":card,"count":count}))
            }
            Request::Topics { offset } => {
                let db = self.reader.connect(false)?;
                self.reader.verify(&db)?;
                let mut stmt=db.prepare(
                    "SELECT json_extract(card,'$.topic'),count(*),max(shown)
                     FROM art_history GROUP BY subject ORDER BY max(shown) DESC,subject LIMIT 31 OFFSET ?"
                )?;
                let mut topics=stmt.query_map([offset],|r|Ok(json!({
                    "topic":r.get::<_,String>(0)?,"count":r.get::<_,u32>(1)?,"last":r.get::<_,i64>(2)?
                })))?.collect::<Result<Vec<_>,_>>()?;
                let more = topics.len() > 30;
                topics.truncate(30);
                Ok(json!({"topics":topics,"more":more}))
            }
        }
    }
}
