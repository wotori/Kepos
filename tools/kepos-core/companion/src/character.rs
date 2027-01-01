//! A portable blueprint, deliberately separate from a database snapshot.
//! Role, goal, outlook and about are visible to the recipient. No identity,
//! chat, memory, relationship or model settings can be attached to a blueprint.
use super::{Companion, Config, Error, Harness, Result, Style, Traits, View, world::line};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

pub const FORMAT: &str = "kepos.character/1";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Avatar {
    #[default]
    Astronaut,
    Jennifer,
    David,
    Kate,
    Orbit,
    Kitten,
}

impl std::str::FromStr for Avatar {
    type Err = Error;
    fn from_str(id: &str) -> Result<Self> {
        use serde::de::value::{Error as DecodeError, StrDeserializer};
        Self::deserialize(StrDeserializer::<DecodeError>::new(id)).map_err(|_| Error::Invalid)
    }
}

pub(crate) fn default_style() -> Style {
    Style::Reflective
}

pub(crate) fn speaking_style(style: Style) -> &'static str {
    match style {
        Style::Concise => " Keep the reply to one short sentence.",
        Style::Expressive => " Convey a distinct emotion in lively conversational language.",
        Style::Reflective => " Speak thoughtfully and notice a subtle detail.",
        Style::Storyteller => " Illustrate your point with a vivid little scene.",
    }
}

pub(crate) fn valid_about(text: &str) -> bool {
    text.is_empty() || line(text, 120)
}

/// Only author-defined values and temperament, never inferred experience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outlook {
    pub temperament: String,
    pub values: String,
}

impl super::Mind {
    pub(crate) fn outlook(&self) -> Option<Outlook> {
        (!self.temperament.is_empty() || !self.values.is_empty()).then(|| Outlook {
            temperament: self.temperament.clone(),
            values: self.values.clone(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Character {
    pub format: String,
    pub config: Config,
    pub avatar: Avatar,
    pub about: String,
    pub style: Style,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub harness: Option<Harness>,
    /// Absolute trait scores, bounded by the same drift as a living companion.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub traits: Option<Traits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outlook: Option<Outlook>,
}

pub(crate) fn strict_wire<T: serde::de::DeserializeOwned + Serialize>(value: Value) -> Result<T> {
    let c = T::deserialize(&value).map_err(|_| Error::Invalid)?;
    if serde_json::to_value(&c)? != value {
        return Err(Error::Invalid);
    }
    Ok(c)
}

impl Character {
    pub fn new(config: Config) -> Self {
        Self {
            format: FORMAT.into(),
            config,
            avatar: Avatar::default(),
            about: String::new(),
            style: default_style(),
            harness: None,
            traits: None,
            outlook: None,
        }
    }

    /// Check the exact JSON shape before preview or import. Serde also accepts
    /// positional structs, explicit null for missing options and tagged enums;
    /// those representations are outside the portable wire format.
    pub fn parse(value: Value) -> Result<Self> {
        let c: Self = strict_wire(value)?;
        c.validate()?;
        Ok(c)
    }

    pub fn validate(&self) -> Result<()> {
        if self.format != FORMAT
            || !valid_about(&self.about)
            || self.traits.is_some_and(|t| !t.within(self.config.base))
            || self.outlook.as_ref().is_some_and(|o| {
                (o.temperament.is_empty() && o.values.is_empty())
                    || !super::mind::valid_outlook(&o.temperament, &o.values)
            })
        {
            return Err(Error::Invalid);
        }
        if let Some(h) = &self.harness {
            h.validate()?;
        }
        self.config.session()?;
        Ok(())
    }

    /// The host supplies a fresh ID and path. Even an experienced copy starts
    /// with a new session and no relationship to its original owner.
    pub fn instantiate(
        &self,
        path: impl AsRef<Path>,
        id: &str,
        name: &str,
        experience: bool,
    ) -> Result<Companion> {
        self.validate()?;
        let mut copy = self.clone();
        copy.config.name = name.into();
        if !experience {
            copy.traits = None;
        }
        Companion::from_character(path.as_ref(), id, copy)
    }
}

impl View {
    /// Only the fields listed here are exportable. Never serialize a View for sharing.
    pub fn template(&self, experience: bool) -> Character {
        Character {
            format: FORMAT.into(),
            config: self.config.clone(),
            avatar: self.avatar,
            about: self.about.clone(),
            style: self.style,
            harness: self.harness.clone(),
            traits: experience.then_some(self.traits),
            outlook: self.mind.outlook(),
        }
    }
}

impl Companion {
    pub fn appearance(
        &self,
        revision: u64,
        avatar: Avatar,
        about: String,
        style: Style,
    ) -> Result<View> {
        if !valid_about(&about) {
            return Err(Error::Invalid);
        }
        let mut state = self.load(Some(revision))?;
        state.view.avatar = avatar;
        state.view.about = about;
        state.view.style = style;
        self.save(state)
    }
}
