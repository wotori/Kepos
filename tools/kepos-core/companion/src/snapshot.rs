//! Two distinct transfer boundaries. An owner may explicitly export approved
//! memories in a private file. The game host can branch a field experiment
//! without ever copying a personal quote into the experiment database.
use super::{
    Character, Companion, Error, Memory, Mind, Result, Source, character::strict_wire,
    mind::valid_id, world::line,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};

const PRIVATE: &str = "kepos.private/1";
const CHECKPOINT: &str = "kepos.checkpoint/1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivateSnapshot {
    pub format: String,
    pub character: Character,
    pub mind: Mind,
    pub memories: Vec<String>,
    /// Parallel to the approved quotes to preserve the original string list.
    #[serde(rename = "memorySources", skip_serializing_if = "Option::is_none")]
    pub memory_sources: Option<Vec<Source>>,
}

/// Trusted host data only. Unlike a private snapshot this can hold local
/// peer IDs. Forking requires an explicit mapping to fresh actors.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checkpoint {
    format: String,
    character: Character,
    mind: Mind,
}

impl Companion {
    /// Caller must obtain explicit consent before transmitting this object.
    /// No owner ID, raw transcript, unapproved quote, or provider credentials.
    pub fn private_snapshot(&self, revision: u64) -> Result<PrivateSnapshot> {
        PrivateSnapshot::from_view(self.load(Some(revision))?.view)
    }

    /// Snapshot one actor for a replay fork. Include only peers on that map.
    pub fn checkpoint(&self, revision: u64, peers: &[String]) -> Result<Checkpoint> {
        let v = self.load(Some(revision))?.view;
        let character = v.template(true);
        let mut mind = v.mind;
        mind.redact_for_field();
        mind.bonds.retain(|b| peers.contains(&b.peer));
        // Private turns between field steps must not be inferable here.
        rebase(&mut mind);
        Ok(Checkpoint {
            format: CHECKPOINT.into(),
            character,
            mind,
        })
    }
}

/// Imported steps belong to a new history and must not point at old chats.
fn rebase(mind: &mut Mind) {
    for (index, e) in mind.episodes.iter_mut().enumerate() {
        e.step = index as u64 + 1;
    }
}

fn instantiate(
    path: &Path,
    id: &str,
    name: &str,
    mut character: Character,
    mut mind: Mind,
    memories: &[String],
    sources: Option<&[Source]>,
) -> Result<Companion> {
    character.config.name = name.into();
    character.validate()?;
    rebase(&mut mind);
    let mut state = Companion::initial(id, character)?;
    let v = &mut state.view;
    v.revision = mind.episodes.len() as u64 + memories.len() as u64;
    v.mind = mind;
    v.memories = memories
        .iter()
        .enumerate()
        .map(|(i, text)| {
            let step = v.revision - i as u64;
            Memory {
                source: sources.map(|list| list[i].clone()).unwrap_or_default(),
                id: step as i64,
                step,
                text: text.clone(),
                approved: true,
            }
        })
        .collect();
    Companion::create_with_state(path, state)
}

impl PrivateSnapshot {
    /// Build a personal copy after adding evidence from a trusted host journal.
    /// Only approved quotes and detached contacts may leave the owner's view.
    pub fn from_view(v: super::View) -> Result<Self> {
        let character = v.template(true);
        let mut mind = v.mind;
        for (index, b) in mind.bonds.iter_mut().enumerate() {
            b.peer = format!("#{}", index + 1);
        }
        let (memories, sources): (_, Vec<_>) = v
            .memories
            .into_iter()
            .filter(|m| m.approved)
            .map(|m| (m.text, m.source))
            .unzip();
        let memory_sources = sources.iter().any(|s| !s.unknown()).then_some(sources);
        let data = PrivateSnapshot {
            format: PRIVATE.into(),
            character,
            mind,
            memories,
            memory_sources,
        };
        data.validate()?;
        Ok(data)
    }

    pub fn parse(value: Value) -> Result<Self> {
        let data: Self = strict_wire(value)?;
        data.validate()?;
        Ok(data)
    }
    pub fn validate(&self) -> Result<()> {
        self.character.validate()?;
        self.mind.validate()?;
        if self.format != PRIVATE
            || self.character.traits.is_none()
            || self.character.outlook != self.mind.outlook()
            || self.mind.episodes.iter().any(|e| !e.generated_lesson())
            || self
                .mind
                .bonds
                .iter()
                .enumerate()
                .any(|(i, b)| b.peer != format!("#{}", i + 1))
            || self.memories.len() > 48
            || self.memory_sources.as_ref().is_some_and(|sources| {
                sources.len() != self.memories.len()
                    || sources.iter().any(|s| s.decision().is_err())
            })
            || self
                .memories
                .iter()
                .enumerate()
                .any(|(i, s)| !line(s, 160) || s.trim() != s || self.memories[..i].contains(s))
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }

    /// Explicit import accepts the reviewed list of approved quotations.
    /// Every contact stays detached even when a local name happens to match.
    pub fn instantiate(&self, path: impl AsRef<Path>, id: &str, name: &str) -> Result<Companion> {
        self.validate()?;
        instantiate(
            path.as_ref(),
            id,
            name,
            self.character.clone(),
            self.mind.clone(),
            &self.memories,
            self.memory_sources.as_deref(),
        )
    }
}

impl Checkpoint {
    pub fn fork(
        &self,
        path: impl AsRef<Path>,
        id: &str,
        name: &str,
        peers: &BTreeMap<String, String>,
    ) -> Result<Companion> {
        if self.format != CHECKPOINT
            || self.character.traits.is_none()
            || self.character.outlook != self.mind.outlook()
            || self.mind.episodes.iter().any(|e| !e.generated_lesson())
        {
            return Err(Error::Invalid);
        }
        self.character.validate()?;
        self.mind.validate()?;
        let mut mind = self.mind.clone();
        mind.redact_for_field();
        mind.bonds.retain_mut(|b| {
            if b.peer == "human" {
                return true;
            }
            let Some(replacement) = peers.get(&b.peer) else {
                return false;
            };
            b.peer = replacement.clone();
            true
        });
        if mind
            .bonds
            .iter()
            .any(|b| b.peer == id || !valid_id(&b.peer))
            || peers
                .iter()
                .any(|(from, to)| from != "human" && to == "human")
        {
            return Err(Error::Invalid);
        }
        mind.validate()?;
        instantiate(
            path.as_ref(),
            id,
            name,
            self.character.clone(),
            mind,
            &[],
            None,
        )
    }
}
