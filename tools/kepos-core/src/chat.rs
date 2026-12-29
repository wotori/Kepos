//! Shared reply contract. Clients supply presentation preferences and three
//! format flags, never question text, IDs, system prompts or model endpoints.
//! Native hosts with the library feature can detect the flags in-process.
//! The inference stage applies the remaining context and model capabilities.

use crate::workflow::label;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::LazyLock;

/// Private host payload. These types are never accepted by the decision channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub role: Role,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Formats {
    pub plot: bool,
    pub diagram: bool,
    pub math: bool,
}

#[derive(Deserialize)]
struct Tokens {
    short: u32,
    medium: u32,
    detailed: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recipe {
    tokens: Tokens,
    min_thinking_tokens: u32,
    base: String,
    plot: String,
    diagram: String,
    math: String,
    short: String,
    medium: String,
    detailed: String,
    #[cfg(feature = "library")]
    graph_request: String,
    #[cfg(feature = "library")]
    diagram_request: String,
    #[cfg(feature = "library")]
    math_request: String,
}

static RECIPE: LazyLock<Recipe> = LazyLock::new(|| {
    serde_json::from_str(include_str!("library/chat-v1.json")).expect("built-in chat recipe")
});

pub fn min_thinking_tokens() -> u32 {
    RECIPE.min_thinking_tokens
}

#[cfg(feature = "library")]
impl Formats {
    /// Match only the latest instruction. Branch quotes and older messages
    /// should never enable diagrams or math formatting on the next turn.
    pub fn detect(question: &str) -> Self {
        use regex::Regex;
        static RULES: LazyLock<[Regex; 3]> = LazyLock::new(|| {
            [
                &RECIPE.graph_request,
                &RECIPE.diagram_request,
                &RECIPE.math_request,
            ]
            .map(|pattern| {
                // JavaScript uses ASCII word boundaries even for Russian text.
                Regex::new(&format!(r"(?i){}", pattern.replace(r"\b", r"(?-u:\b)")))
                    .expect("chat format")
            })
        });
        Self {
            plot: RULES[0].is_match(question),
            diagram: RULES[1].is_match(question),
            math: RULES[2].is_match(question),
        }
    }
}

#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Length {
    #[default]
    Auto,
    Short,
    Medium,
    Detailed,
}

#[derive(Debug, Default, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Power {
    #[default]
    Standard,
    Eco,
    Balanced,
    Fast,
    Plugged,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Threads {
    Count(u32),
    All(AllThreads),
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum AllThreads {
    All,
}

#[derive(Deserialize)]
struct Profile {
    tokens: Option<u32>,
    threads: Option<Threads>,
}

static PROFILES: LazyLock<HashMap<Power, Profile>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("library/power.json")).expect("built-in power profiles")
});

#[derive(Debug, Default, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Thinking {
    #[default]
    Off,
    Preview,
    Quiet,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    pub formats: Formats,
    #[serde(deserialize_with = "label")]
    pub length: Length,
    /// Optional explicit ceiling. The writing style still follows length.
    pub tokens: Option<u32>,
    #[serde(deserialize_with = "label")]
    pub power: Power,
    pub cpus: u32,
    #[serde(deserialize_with = "label")]
    pub thinking: Thinking,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Plan {
    pub system: String,
    /// None delegates the limit to the provider.
    pub requested: Option<u32>,
    pub limit: Option<u32>,
    pub threads: Option<u32>,
    pub power: Power,
    pub thinking: Thinking,
}

pub fn plan(p: Preferences) -> Option<Plan> {
    plan_with_power_limit(p, true)
}

/// Older clients always retain the profile's token budget. The owner may
/// explicitly use the CPU thread setting alone for a text conversation.
pub(crate) fn plan_with_power_limit(p: Preferences, cap_output: bool) -> Option<Plan> {
    if p.cpus == 0
        || p.tokens
            .is_some_and(|n| !(1..=RECIPE.tokens.detailed).contains(&n))
    {
        return None;
    }
    let r = &*RECIPE;
    let (style, preset) = match p.length {
        Length::Auto => (None, None),
        Length::Short => (Some(&r.short), Some(r.tokens.short)),
        Length::Medium => (Some(&r.medium), Some(r.tokens.medium)),
        Length::Detailed => (Some(&r.detailed), Some(r.tokens.detailed)),
    };
    let mut system = r.base.clone();
    for extra in [
        p.formats.plot.then_some(&r.plot),
        p.formats.diagram.then_some(&r.diagram),
        p.formats.math.then_some(&r.math),
        style,
    ]
    .into_iter()
    .flatten()
    {
        system.push(' ');
        system.push_str(extra);
    }
    let requested = p.tokens.or(preset);
    let profile = PROFILES.get(&p.power)?;
    let threads = match profile.threads {
        None => None,
        Some(Threads::Count(n)) => Some(n.min(p.cpus)),
        Some(Threads::All(_)) => Some(p.cpus),
    };
    let limit = match cap_output {
        true => requested.into_iter().chain(profile.tokens).min(),
        false => requested,
    };
    let thinking = if limit.is_some_and(|n| n < min_thinking_tokens()) {
        Thinking::Off
    } else {
        p.thinking
    };
    Some(Plan {
        system,
        requested,
        limit,
        threads,
        power: p.power,
        thinking,
    })
}
