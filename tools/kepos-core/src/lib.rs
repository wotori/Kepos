//! Kepos decision engine. No network, filesystem or subprocess authority.
#![forbid(unsafe_code)]

pub mod context;
pub mod edit;
pub mod generation;
pub mod handoff;
pub mod lineage;
pub mod protocol;
pub mod reservation;
pub mod session;
