//! Feed only the fields needed for navigation into the same index used by
//! portable JSON. Never assemble a second copy of the user's answers.
use super::{Chat, InvalidDocument, Turn, index};

pub(crate) struct Projection(Chat);

impl Projection {
    pub fn new(metadata: &str, id: &str) -> Result<Self, InvalidDocument> {
        let chat: Chat = serde_json::from_str(metadata).map_err(|_| InvalidDocument)?;
        if chat.id != id
            || !chat.turns.is_empty()
            || !chat.branches.is_empty()
            || !chat.notes.is_empty()
            || !chat.topics.is_empty()
        {
            return Err(InvalidDocument);
        }
        Ok(Self(chat))
    }

    pub fn turn(&mut self, id: String, branch: String, question: String) {
        self.0.turns.push(Turn {
            id,
            branch,
            question,
        });
    }

    pub fn branch(&mut self, data: &str) -> serde_json::Result<()> {
        self.0.branches.push(serde_json::from_str(data)?);
        Ok(())
    }

    pub fn note(&mut self, data: &str) -> serde_json::Result<()> {
        self.0.notes.push(serde_json::from_str(data)?);
        Ok(())
    }

    pub fn topic(&mut self, data: &str) -> serde_json::Result<()> {
        self.0.topics.push(serde_json::from_str(data)?);
        Ok(())
    }

    pub fn finish(self) -> Result<String, InvalidDocument> {
        Ok(index(self.0)?.to_string())
    }
}
