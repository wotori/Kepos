//! Who supplied the decision for one committed step. This is host metadata,
//! never a field of model output or permission to invoke a provider.
//! The engine computes the scores, lesson and focus even on a model step.
use super::{Error, Result, world::line};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Source {
    #[default]
    Unknown,
    Model {
        model: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        digest: Option<String>,
        /// The external provider did not identify the model that served this request.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        requested: bool,
    },
    Rules,
    Simulation,
    Owner,
}

impl Source {
    pub fn model(id: &str) -> Result<Self> {
        Self::inference(id, None, false)
    }

    /// Use a stable provider:model identifier, never a path, URL or credential.
    /// Hosts should omit unverifiable digests instead of inventing one.
    pub fn inference(id: &str, digest: Option<&str>, requested: bool) -> Result<Self> {
        let source = Self::Model {
            model: id.into(),
            digest: digest.map(str::to_owned),
            requested,
        };
        source.validate()?;
        Ok(source)
    }

    /// Only confirmed model IDs can count towards harness testing.
    pub fn model_id(&self) -> Option<&str> {
        match self {
            Self::Model {
                model,
                requested: false,
                ..
            } => Some(model),
            _ => None,
        }
    }

    pub(crate) fn unknown(&self) -> bool {
        matches!(self, Self::Unknown)
    }

    pub(crate) fn validate(&self) -> Result<()> {
        if let Self::Model {
            model,
            digest,
            requested,
        } = self
        {
            let (provider, id) = model.split_once(':').ok_or(Error::Invalid)?;
            if model.len() > 512
                || !super::mind::valid_id(provider)
                || !line(id, 512)
                || id.trim() != id
                || id.starts_with(['/', '~'])
                || id.contains(['?', '#', '@', '\\'])
                || id.contains(":/")
                || id.to_ascii_lowercase().contains("sk-or-")
                || id.split(['/', ':']).any(|s| s.starts_with("sk-"))
                || digest.as_ref().is_some_and(|s| {
                    *requested || s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit())
                })
            {
                return Err(Error::Invalid);
            }
        }
        Ok(())
    }

    pub(crate) fn decision(&self) -> Result<()> {
        if matches!(self, Self::Owner | Self::Simulation) {
            return Err(Error::Invalid);
        }
        self.validate()
    }
}
