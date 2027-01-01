//! Kepos decision engine with separate SQLite and local owner adapters.
//!
//! A native client can select the path and reserve the reply directly.
//! Keep messages, model-specific tokenization and file permissions in the host.
//! ```
//! use kepos_core::lineage::{select, Fork, Selection, Tree};
//! use kepos_core::reservation::{reserve, Decision, Probe};
//!
//! let tree = Tree {
//!     forks: vec![Fork { parent: 0, at: 0, variant: false }],
//!     turns: vec![0, 0, 1],
//!     branch: 1,
//! };
//! let Selection::Selected { path, start, .. } = select(tree) else {
//!     panic!("invalid conversation");
//! };
//! assert_eq!(&path[start..], &[0, 2]); // Parent turn 1 is after the fork.
//! let probe = Probe { capacity: 4096, requested: 512, input: 1000, remaining_pairs: 2 };
//! assert_eq!(reserve(probe), Decision::Fit { limit: 512 });
//! ```
#![forbid(unsafe_code)]

pub use kepos_npc as actors;
pub mod admission;
pub mod art;
pub mod batch;
pub mod chat;
pub mod checklist;
pub mod context;
pub mod control;
pub mod edit;
pub mod edit_memory;
pub mod generation;
pub use kepos_npc::graph;
pub mod handoff;
pub mod inference;
#[cfg(feature = "library")]
pub mod instruction;
pub mod intent;
pub mod jobs;
#[cfg(feature = "library")]
pub mod library;
pub mod lineage;
#[cfg(feature = "local-http")]
pub mod local_http;
pub mod output;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub mod owner;
pub mod policy;
#[cfg(all(feature = "library", any(target_os = "linux", target_os = "macos")))]
pub mod project;
pub mod prompts;
pub mod protocol;
pub mod provider;
pub mod queue;
#[cfg(feature = "library")]
pub mod queue_files;
pub mod recall;
pub mod reflection;
pub mod reservation;
pub mod review;
pub mod schedule;
pub mod screen;
pub mod search;
pub mod session;
pub mod shape;
pub mod skills;
#[cfg(feature = "sqlite")]
pub mod store;
pub mod workflow;
