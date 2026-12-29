//! Kepos decision engine. No network, filesystem or subprocess authority.
#![forbid(unsafe_code)]

pub mod admission;
pub mod batch;
pub mod context;
pub mod control;
pub mod edit;
pub mod generation;
pub mod handoff;
pub mod jobs;
pub mod lineage;
pub mod policy;
pub mod protocol;
pub mod reservation;
pub mod screen;
pub mod session;
