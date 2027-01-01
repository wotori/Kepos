//! A bounded snapshot per private companion. SQLite owns the atomic write
//! and checks the expected version even across separate hosts/processes.
//! The caller supplies an authorized path in a trusted, private directory.
use super::{
    Avatar, Character, Config, Error, Result, Session, Traits, View, character::valid_about,
};
use rusqlite::{Connection, OpenFlags, limits::Limit, params};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub struct Companion {
    db: Connection,
}
/// Roster entry for the trusted host. Expose only name, id, avatar and about
/// to the public renderer. Numeric traits are for the neighbour simulation.
pub struct Member {
    pub id: String,
    pub name: String,
    pub traits: Traits,
    pub avatar: Avatar,
    pub about: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct State {
    pub view: View,
    pub snapshot: String,
    pub carry: [i16; 3],
    pub ticks: u64,
}
impl State {
    pub fn session(&self) -> Result<Session> {
        Session::restore(&self.snapshot).map_err(|_| Error::Storage)
    }
}
const MAX_REVISION: u64 = 9_007_199_254_740_991;

// Normalize the trusted directory (e.g. /var on macOS), never the leaf.
fn resolve(path: &Path) -> Result<PathBuf> {
    let parent = path.parent().ok_or(Error::Invalid)?;
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    Ok(parent
        .canonicalize()
        .map_err(|_| Error::Storage)?
        .join(path.file_name().ok_or(Error::Invalid)?))
}

impl Companion {
    /// Create a new file, never overwrite a database. The stable id must
    /// be unique per companion in the host (for example a random UUID).
    pub fn create(path: impl AsRef<Path>, id: &str, config: Config) -> Result<Self> {
        Self::from_character(path.as_ref(), id, Character::new(config))
    }

    pub(crate) fn from_character(path: &Path, id: &str, character: Character) -> Result<Self> {
        Self::create_with_state(path, Self::initial(id, character)?)
    }

    pub(crate) fn initial(id: &str, character: Character) -> Result<State> {
        if !super::mind::valid_id(id) {
            return Err(Error::Invalid);
        }
        let Character {
            config,
            avatar,
            about,
            style,
            harness,
            traits,
            outlook,
            ..
        } = character;
        let mut mind = super::Mind::default();
        if let Some(o) = outlook {
            mind.temperament = o.temperament;
            mind.values = o.values;
        }
        let mut session = config.session()?;
        let traits = traits.unwrap_or(config.base);
        if traits != config.base {
            session
                .retune(0, config.actor(traits))
                .map_err(|_| Error::Invalid)?;
        }
        Ok(State {
            view: View {
                id: id.into(),
                revision: 0,
                traits,
                avatar,
                about,
                style,
                harness,
                config,
                trust: session.world().trust(0, 1).ok_or(Error::Invalid)?,
                stress: session.world().stress(0).ok_or(Error::Invalid)?,
                history: vec![],
                memories: vec![],
                mind,
            },
            snapshot: session.save(),
            carry: [0; 3],
            ticks: 0,
        })
    }

    pub(crate) fn create_with_state(path: &Path, state: State) -> Result<Self> {
        let path = &resolve(path)?;
        let mut options = std::fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|_| Error::Storage)?;
        let mut c = Self::connect(path)?;
        let tx = c.db.transaction()?;
        tx.execute_batch(
            "PRAGMA user_version=1;
            CREATE TABLE companion(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            revision INTEGER NOT NULL, state TEXT NOT NULL) STRICT;",
        )?;
        tx.execute(
            "INSERT INTO companion VALUES(1,?,?)",
            params![state.view.revision, serde_json::to_string(&state)?],
        )?;
        tx.commit()?;
        Ok(c)
    }

    fn connect(path: &Path) -> Result<Self> {
        let meta = std::fs::symlink_metadata(path).map_err(|_| Error::Storage)?;
        if !meta.is_file() {
            return Err(Error::Storage);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 || meta.mode() & 0o077 != 0 {
                return Err(Error::Storage);
            }
        }
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW
                | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
        )?;
        db.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 1_048_576)?;
        db.execute_batch(
            "PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON;",
        )?;
        Ok(Self { db })
    }

    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let c = Self::connect(&resolve(path.as_ref())?)?;
        if c.db
            .query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))?
            != 1
        {
            return Err(Error::Storage);
        }
        Ok(c)
    }

    /// Minimal neighbourhood projection. No speech, quotes or NPC snapshot
    /// leaves SQLite while listing other companions.
    pub fn summary(&self) -> Result<(String, String, Traits)> {
        let m = self.listing()?;
        Ok((m.id, m.name, m.traits))
    }

    pub fn listing(&self) -> Result<Member> {
        let (id, name, traits, avatar, about): (String, String, String, Option<String>, String) =
            self.db.query_row(
                "SELECT state->>'$.view.id', state->>'$.view.config.name',
                        state->>'$.view.traits', state->'$.view.avatar', coalesce(state->>'$.view.about', '')
                 FROM companion WHERE singleton=1",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
        if !valid_about(&about) {
            return Err(Error::Storage);
        }
        Ok(Member {
            id,
            name,
            traits: serde_json::from_str(&traits)?,
            avatar: avatar
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?
                .unwrap_or_default(),
            about,
        })
    }

    pub fn view(&self) -> Result<View> {
        Ok(self.load(None)?.view)
    }

    pub(crate) fn load(&self, expected: Option<u64>) -> Result<State> {
        let (revision, raw): (u64, String) = self.db.query_row(
            "SELECT revision,state FROM companion WHERE singleton=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if expected.is_some_and(|v| v != revision) {
            return Err(Error::Stale);
        }
        let s: State = serde_json::from_str(&raw)?;
        let v = &s.view;
        if v.revision != revision
            || revision > MAX_REVISION
            || s.ticks > revision
            || v.history.len() > 30
            || v.memories.len() > 48
            || v.history.iter().any(|e| e.source.validate().is_err())
            || v.memories.iter().any(|m| m.source.decision().is_err())
            || v.mind.validate().is_err()
            || v.mind.episodes.last().is_some_and(|e| e.step > revision)
            || !v.traits.within(v.config.base)
            || !valid_about(&v.about)
            || v.harness.as_ref().is_some_and(|h| h.validate().is_err())
            || s.carry.iter().any(|&n| !(-99..=99).contains(&n))
            || v.config.session().is_err()
            || s.session()?.scene().participants.first() != Some(&v.config.actor(v.traits))
        {
            return Err(Error::Storage);
        }
        Ok(s)
    }

    pub(crate) fn save(&self, mut s: State) -> Result<View> {
        let previous = s.view.revision;
        if previous >= MAX_REVISION {
            return Err(Error::Limit);
        }
        s.view.revision += 1;
        if s.view.history.len() > 30 {
            s.view.history.remove(0);
        }
        let changed = self.db.execute(
            "UPDATE companion SET revision=?,state=? WHERE singleton=1 AND revision=?",
            params![s.view.revision, serde_json::to_string(&s)?, previous],
        )?;
        if changed != 1 {
            return Err(Error::Stale);
        }
        Ok(s.view)
    }
}
