//! Private reading collection. A star writes only a card, never a turn, note,
//! embedding or job. The UI can quote it in a new draft. The normal send
//! path remains the only place where that draft becomes a conversation.
use super::{Error, Failure, Host, now};
use crate::art::Card;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    List {
        before: Option<i64>,
        #[serde(default)]
        topic: String,
        #[serde(default)]
        query: String,
    },
    Remove {
        id: i64,
        confirm: bool,
    },
}

/// Only the owner can play cards. Keep the terminal protocol and its
/// history queries private. A prefetched card is recorded only on display.
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Stream {
    Card {
        seed: u32,
        index: u32,
    },
    Collection {
        request: crate::art::live::Request,
        topics: Vec<String>,
    },
    Generate {
        request: crate::art::live::Request,
        #[serde(default)]
        progress: bool,
    },
    Save {
        card: Card,
    },
    Record {
        card: Card,
    },
}

impl Host {
    pub(super) fn art_stream(
        &self,
        data: Value,
        connected: &dyn Fn() -> bool,
        emit: &mut dyn FnMut(Value) -> bool,
    ) -> Result<Value, Failure> {
        use crate::art;
        match serde_json::from_value(data).map_err(|_| Error::Invalid)? {
            Stream::Card { seed, index } => {
                Ok(json!({"card":art::card(seed,index),"stride":art::TOPIC_COUNT}))
            }
            Stream::Collection {
                mut request,
                topics,
            } => {
                use art::collection::{self, Slot};
                match collection::plan(&request, &topics).ok_or(Error::Invalid)? {
                    Slot::Library { round } => {
                        let card =
                            self.collection_read(&topics, &request.recent, request.seed, round)?;
                        return Ok(json!({"card":card}));
                    }
                    Slot::New(name) => request.topic = Some(name),
                    Slot::Unexpected => {
                        request.topic = Some(collection::SURPRISE.into());
                        request.outside = topics;
                    }
                }
                let mut result = self.art_card(request, connected, None)?;
                result["record"] = json!(true);
                Ok(result)
            }
            Stream::Generate { request, progress } => {
                if progress && request.dialogue.is_none() {
                    return Err(Error::Invalid.into());
                }
                self.art_card(request, connected, progress.then_some(emit))
            }
            Stream::Save { card } => self.save_art(json!(card)),
            Stream::Record { card } => self.art_history(json!({"action":"show","card":card})),
        }
    }

    pub(super) fn initialize_art(&self) -> Result<(), Error> {
        let guard = self.writer.begin()?;
        super::art_history::initialize(guard.journal())?;
        super::art_dialogues::initialize(guard.journal())?;
        guard.journal().execute_batch(
            "CREATE TABLE IF NOT EXISTS art_favorites(
                id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint BLOB UNIQUE NOT NULL,
                saved INTEGER NOT NULL, topic TEXT NOT NULL, card TEXT NOT NULL, search TEXT NOT NULL
            ) STRICT;
            CREATE INDEX IF NOT EXISTS art_topic ON art_favorites(topic,id);"
        )?;
        guard.finish()
    }

    pub(super) fn save_art(&self, data: Value) -> Result<Value, Failure> {
        let card: Card = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        if !card.valid() {
            return Err(Error::Invalid.into());
        }
        // A different animation of the same text is still the same favorite.
        let content = [&card.topic[..], &card.title, &card.body, &card.source];
        let fingerprint = Sha256::digest(json!(content).to_string());
        let search = content.join("\n").to_lowercase();
        let guard = self.writer.begin()?;
        let inserted = guard.journal().execute(
            "INSERT INTO art_favorites(fingerprint,saved,topic,card,search)
             VALUES(?1,?2,?3,?4,?5) ON CONFLICT(fingerprint) DO NOTHING",
            params![
                &fingerprint[..],
                now()?,
                card.topic,
                json!(card).to_string(),
                search
            ],
        )?;
        guard.finish()?;
        Ok(json!({"saved":true,"duplicate":inserted == 0}))
    }

    pub(super) fn art_favorites(&self, data: Value) -> Result<Value, Failure> {
        let request: Request = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        match request {
            Request::Remove { id, confirm: true } if id > 0 => {
                let guard = self.writer.begin()?;
                guard
                    .journal()
                    .execute("DELETE FROM art_favorites WHERE id=?", [id])?;
                guard.finish()?;
                Ok(json!({"removed":true}))
            }
            Request::List {
                before,
                topic,
                query,
            } if topic.chars().count() <= 80 && query.chars().count() <= 160 => {
                let mut db = self.reader.connect(false)?;
                let tx = db.transaction()?;
                self.reader.verify(&tx)?;
                let topics = tx
                    .prepare(
                        "SELECT topic FROM art_favorites GROUP BY topic ORDER BY max(id) DESC",
                    )?
                    .query_map([], |r| r.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                let mut stmt = tx.prepare(
                    "SELECT id,saved,card FROM art_favorites WHERE id < ?1
                     AND (?2='' OR topic=?2) AND instr(search,?3)>0 ORDER BY id DESC LIMIT 41",
                )?;
                let mut rows = stmt.query(params![
                    before.unwrap_or(i64::MAX),
                    topic,
                    query.trim().to_lowercase()
                ])?;
                let mut items = Vec::new();
                while let Some(row) = rows.next()? {
                    let card: Card = serde_json::from_str(&row.get::<_, String>(2)?)
                        .map_err(|_| Error::Incompatible)?;
                    if !card.valid() {
                        return Err(Error::Incompatible.into());
                    }
                    items.push(
                        json!({"id":row.get::<_,i64>(0)?,"saved":row.get::<_,i64>(1)?,"card":card}),
                    );
                }
                let more = items.len() > 40;
                items.truncate(40);
                Ok(json!({"items":items,"topics":topics,"more":more}))
            }
            _ => Err(Error::Invalid.into()),
        }
    }
}
