//! Select conversation history from topology alone. The host resolves
//! indices to its private messages and quotes after selection.

pub(crate) const MAX_TURNS: usize = 200;
pub(crate) const MAX_FORKS: usize = 4_096;
const HISTORY_PAIRS: usize = 12;

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tree {
    pub forks: Vec<Fork>,
    /// Chronological owners. Zero is root, other values are 1-based fork indices.
    pub turns: Vec<usize>,
    pub branch: usize,
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fork {
    pub parent: usize,
    /// Zero-based index of the last inherited turn in the parent.
    pub at: usize,
    pub variant: bool,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Selection {
    Selected {
        /// Full path for the host's stale-turn check.
        path: Vec<usize>,
        /// The model receives only path[start..] and the new question.
        start: usize,
        /// One flag per retained pair plus the incoming question.
        quotes: Vec<bool>,
    },
    InvalidTree {},
}

pub(crate) fn valid(tree: &Tree) -> bool {
    let Tree {
        forks,
        turns,
        branch,
    } = tree;
    if turns.len() > MAX_TURNS || forks.len() > MAX_FORKS || *branch > forks.len() {
        return false;
    }

    // Every anchor belongs to the declared parent. Every child turn must
    // follow its anchor, so anchor indices strictly decrease toward root.
    // This also excludes cycles without requiring topologically sorted forks.
    for fork in forks {
        if fork.parent > forks.len() || turns.get(fork.at) != Some(&fork.parent) {
            return false;
        }
    }
    for (index, &owner) in turns.iter().enumerate() {
        if owner > forks.len() || (owner != 0 && forks[owner - 1].at >= index) {
            return false;
        }
    }
    true
}

pub fn select(tree: Tree) -> Selection {
    if !valid(&tree) {
        return Selection::InvalidTree {};
    }
    let Tree {
        forks,
        turns,
        branch,
    } = tree;

    // Walk backward, changing owners at the exact inherited turn. Later
    // activity on the parent and all sibling turns stay outside this path.
    let mut path = Vec::new();
    let mut current = branch;
    for (index, &owner) in turns.iter().enumerate().rev() {
        if current != 0 && forks[current - 1].at == index {
            current = owner;
        }
        if current == owner {
            path.push(index);
        }
    }
    path.reverse();

    let start = path.len().saturating_sub(HISTORY_PAIRS);
    // Inspect the preceding owner even if the opening question was evicted.
    // Only the first question of a non-comparison fork carries its quote.
    let mut previous = path[..start].last().map_or(0, |&i| turns[i]);
    let mut quotes = Vec::with_capacity(path.len() - start + 1);
    for owner in path[start..].iter().map(|&i| turns[i]).chain([branch]) {
        quotes.push(owner != 0 && owner != previous && !forks[owner - 1].variant);
        previous = owner;
    }
    Selection::Selected {
        path,
        start,
        quotes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fork(parent: usize, at: usize) -> Fork {
        Fork {
            parent,
            at,
            variant: false,
        }
    }

    fn history(forks: Vec<Fork>, turns: &[usize], branch: usize) -> Selection {
        select(Tree {
            forks,
            turns: turns.to_vec(),
            branch,
        })
    }

    #[test]
    fn new_chat_and_empty_forks_include_a_flag_for_the_incoming_question() {
        assert_eq!(
            history(vec![], &[], 0),
            Selection::Selected {
                path: vec![],
                start: 0,
                quotes: vec![false],
            }
        );
        for variant in [false, true] {
            let child = Fork {
                variant,
                ..fork(0, 0)
            };
            assert_eq!(
                history(vec![child], &[0, 0], 1),
                Selection::Selected {
                    path: vec![0],
                    start: 0,
                    quotes: vec![false, !variant],
                }
            );
        }
    }

    #[test]
    fn nested_forks_can_precede_their_parents_in_the_registry() {
        let branches = || vec![fork(2, 5), fork(0, 0), fork(0, 1)];
        let turns = [0, 0, 2, 0, 3, 2, 1, 2, 1, 0];
        assert_eq!(
            history(branches(), &turns, 1),
            Selection::Selected {
                path: vec![0, 2, 5, 6, 8],
                start: 0,
                quotes: vec![false, true, false, true, false, false],
            }
        );
        assert_eq!(
            history(branches(), &turns, 0),
            Selection::Selected {
                path: vec![0, 1, 3, 9],
                start: 0,
                quotes: vec![false; 5],
            }
        );
    }

    #[test]
    fn comparison_keeps_the_anchor_without_priming_the_answer() {
        let comparison = Fork {
            variant: true,
            ..fork(0, 0)
        };
        let selection = history(vec![comparison, fork(1, 1)], &[0, 1, 1], 2);
        assert_eq!(
            serde_json::to_value(selection).unwrap(),
            json!({
                "type": "selected", "path": [0, 1], "start": 0, "quotes": [false, false, true],
            })
        );
    }

    #[test]
    fn only_a_real_fork_boundary_triggers_a_quote_at_the_history_cut() {
        for count in [12, 13] {
            let mut turns = vec![0];
            turns.resize(count + 1, 1);
            let mut quotes = vec![false; 13];
            quotes[0] = count == 12;
            assert_eq!(
                history(vec![fork(0, 0)], &turns, 1),
                Selection::Selected {
                    path: (0..=count).collect(),
                    start: count - 11,
                    quotes,
                }
            );
        }
    }

    #[test]
    fn invalid_owners_anchors_and_cycles_fail_closed() {
        for invalid in [
            history(vec![], &[], usize::MAX),
            history(vec![], &[usize::MAX], 0),
            history(vec![fork(usize::MAX, 0)], &[0], 1),
            history(vec![fork(0, usize::MAX)], &[0], 1),
            history(vec![fork(0, 0), fork(1, 0)], &[0, 1], 2),
            history(vec![fork(0, 1)], &[1, 0], 1),
            history(vec![fork(1, 0)], &[1], 1),
            history(vec![fork(2, 1), fork(1, 0)], &[1, 2], 0),
        ] {
            assert_eq!(invalid, Selection::InvalidTree {});
        }
    }

    #[test]
    fn accepts_deep_paths_and_legacy_siblings_with_explicit_limits() {
        let turns: Vec<_> = (0..MAX_TURNS).collect();
        let chain = turns.iter().map(|&i| fork(i, i)).collect();
        assert_eq!(
            history(chain, &turns, MAX_TURNS),
            Selection::Selected {
                path: turns.clone(),
                start: MAX_TURNS - 12,
                quotes: vec![true; 13],
            }
        );
        let siblings = |n| (0..n).map(|_| fork(0, 0)).collect();
        assert_eq!(
            history(siblings(MAX_FORKS), &[0], MAX_FORKS),
            Selection::Selected {
                path: vec![0],
                start: 0,
                quotes: vec![false, true],
            }
        );
        assert_eq!(
            history(siblings(MAX_FORKS + 1), &[0], 0),
            Selection::InvalidTree {}
        );
        assert_eq!(
            history(vec![], &[0; MAX_TURNS + 1], 0),
            Selection::InvalidTree {}
        );
    }

    #[test]
    fn transport_rejects_text_and_identifiers() {
        let mut wire = json!({
            "forks": [{"at":0, "parent":0, "variant":false}], "turns": [0], "branch": 1,
        });
        assert!(serde_json::from_value::<Tree>(wire.clone()).is_ok());
        wire["forks"][0]["quote"] = json!("private");
        assert!(serde_json::from_value::<Tree>(wire).is_err());
        let chat = json!({"forks": [], "turns": [], "branch": 0, "id": "private"});
        assert!(serde_json::from_value::<Tree>(chat).is_err());
    }
}
