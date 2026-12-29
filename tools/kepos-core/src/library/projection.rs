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

    pub fn check_append(
        &self,
        branch: &str,
        expected: &[String],
        next: &str,
    ) -> Result<usize, super::tree::Error> {
        use serde_json::json;
        // Only ownership and fork points determine the visible path.
        let turns = self
            .0
            .turns
            .iter()
            .map(|t| json!({"id":t.id,"branch":t.branch}))
            .collect::<Vec<_>>();
        let branches = self
            .0
            .branches
            .iter()
            .map(|b| json!({"id":b.id,"parent":b.parent,"at":b.at}))
            .collect::<Vec<_>>();
        super::tree::check_append(
            &json!({"turns":turns,"branches":branches}),
            branch,
            expected,
            next,
        )?;
        Ok(self.0.turns.len())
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
