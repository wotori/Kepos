//! Versioned editor prompt recipes. Only the installed skill catalog supplies
//! interpolated text. No user request or source is substituted into the system
//! instruction. Keep released recipes stable and give experiments a new ID.
use serde::Serialize;

const BASE: &str = include_str!("../prompts/edit-classic-v1.txt");
const PRECISE: &str = include_str!("../prompts/edit-precise-v1.txt");

#[derive(Debug, Serialize)]
pub struct Profile {
    pub id: &'static str,
    pub instruction: String,
    pub request_last: bool,
}

/// Both variants advertise exactly the same operations and limits.
pub fn editor(skills: &str) -> [Profile; 2] {
    let base = BASE.trim_end().replace("{{skills}}", skills);
    [
        Profile {
            id: "classic-v1",
            instruction: base.clone(),
            request_last: false,
        },
        Profile {
            id: "precise-v1",
            instruction: format!("{base}\n{}", PRECISE.trim_end()),
            request_last: true,
        },
    ]
}
