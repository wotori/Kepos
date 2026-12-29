//! Conversation topology shared by renderers. Only branch and turn positions
//! cross the boundary. The host resolves IDs, labels and annotations locally.
//!
//! ```
//! use kepos_core::lineage::{Fork, Tree};
//! use kepos_core::shape::{project, Response};
//! let tree = Tree {
//!     forks: vec![Fork { parent: 0, at: 0, variant: false }],
//!     turns: vec![0, 1, 0],
//!     branch: 0,
//! };
//! let Response::TreeShape { nodes } = project(tree) else { panic!("invalid tree") };
//! assert_eq!(nodes[1], (1, Some(0), 1, 1)); // Fork after the first question.
//! assert_eq!(nodes[2], (0, Some(0), 1, 0)); // Parent continues in lane zero.
//! ```

use crate::lineage::{self, Tree};
use serde::Serialize;
use std::collections::VecDeque;

/// Branch (zero for root), parent turn index, depth and display lane.
/// The first turn has no parent. Both depth and lane start at zero.
pub type Node = (usize, Option<usize>, usize, usize);

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    TreeShape { nodes: Vec<Node> },
    InvalidTree {},
}

/// Project the entire tree regardless of the currently selected branch.
/// Real nodes retain their chronological indices. One leaf per empty fork
/// follows them in registry order. Only real turns can be anchors.
pub fn project(tree: Tree) -> Response {
    if !lineage::valid(&tree) {
        return Response::InvalidTree {};
    }
    let Tree { turns, forks, .. } = tree;
    let mut last = vec![None; forks.len() + 1];
    let mut nodes: Vec<Node> = Vec::with_capacity(turns.len() + forks.len());
    let mut children = vec![VecDeque::new(); turns.len()];
    let mut stack = Vec::new();
    for (index, branch) in turns.into_iter().enumerate() {
        let parent = if let Some(previous) = last[branch].replace(index) {
            // A continuation precedes all forks, including older ones.
            children[previous].push_front((index, false));
            Some(previous)
        } else if branch != 0 {
            let anchor = forks[branch - 1].at;
            children[anchor].push_back((index, true));
            Some(anchor)
        } else {
            stack.push((index, false));
            None
        };
        let depth = parent.map_or(0, |p| nodes[p].2 + 1);
        nodes.push((branch, parent, depth, 0));
    }
    for (index, fork) in forks.iter().enumerate() {
        let branch = index + 1;
        if last[branch].is_none() {
            children[fork.at].push_back((nodes.len(), true));
            nodes.push((branch, Some(fork.at), nodes[fork.at].2 + 1, 0));
        }
    }

    // Visit continuations first, then sibling forks in insertion order.
    // Lane numbers advance globally, never unwinding on a return to a parent.
    let mut lane = 0;
    while let Some((index, fork)) = stack.pop() {
        if fork {
            lane += 1;
        }
        nodes[index].3 = lane;
        if let Some(next) = children.get(index) {
            stack.extend(next.iter().rev().copied());
        }
    }
    Response::TreeShape { nodes }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lineage::Fork;
    use serde_json::json;

    fn fork(parent: usize, at: usize) -> Fork {
        Fork {
            parent,
            at,
            variant: false,
        }
    }

    fn tree(turns: &[usize], forks: Vec<Fork>, branch: usize) -> Tree {
        Tree {
            turns: turns.to_vec(),
            forks,
            branch,
        }
    }

    #[test]
    fn empty_chat_has_no_synthetic_root_and_a_linear_chat_has_one_lane() {
        assert_eq!(
            project(tree(&[], vec![], 0)),
            Response::TreeShape { nodes: vec![] }
        );
        let result = project(tree(&[0, 0, 0], vec![], 0));
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({
                "type":"tree_shape","nodes":[[0,null,0,0],[0,0,1,0],[0,1,2,0]]
            })
        );
    }

    #[test]
    fn interleaved_history_and_unsorted_forks_keep_continuations_in_place() {
        // The first registered branch descends from the second. Its first
        // turn arrives before the parent continues, yet gets its own lane.
        let graph = tree(
            &[0, 0, 2, 0, 3, 2, 1, 2, 1, 0],
            vec![
                fork(2, 5),
                fork(0, 0),
                Fork {
                    variant: true,
                    ..fork(0, 1)
                },
                fork(2, 2),
                fork(0, 0),
                fork(1, 6),
            ],
            6,
        );
        assert_eq!(
            serde_json::to_value(project(graph)).unwrap(),
            json!({
                "type":"tree_shape",
                "nodes":[
                    [0,null,0,0],[0,0,1,0],[2,0,1,2],[0,1,2,0],[3,1,2,1],
                    [2,2,2,2],[1,5,3,3],[2,5,3,2],[1,6,4,3],[0,3,3,0],
                    [4,2,2,5],[5,0,1,6],[6,6,4,4]
                ]
            })
        );
    }

    #[test]
    fn siblings_follow_first_turn_order_then_empty_forks_follow_registry_order() {
        let branches = || (0..5).map(|_| fork(0, 0)).collect();
        let turns = [0, 5, 2, 5, 0];
        let result = project(tree(&turns, branches(), 0));
        assert_eq!(result, project(tree(&turns, branches(), 5)));
        assert_eq!(
            serde_json::to_value(result).unwrap()["nodes"],
            json!([
                [0, null, 0, 0],
                [5, 0, 1, 1],
                [2, 0, 1, 2],
                [5, 1, 2, 1],
                [0, 0, 1, 0],
                [1, 0, 1, 3],
                [3, 0, 1, 4],
                [4, 0, 1, 5]
            ])
        );
    }

    #[test]
    fn invalid_anchors_owners_cycles_and_oversized_trees_are_rejected() {
        for graph in [
            tree(&[], vec![fork(0, 0)], 0),
            tree(&[0], vec![], 1),
            tree(&[0, usize::MAX], vec![], 0),
            tree(&[1, 0], vec![fork(0, 1)], 0),
            tree(&[0, 1], vec![fork(0, 0), fork(1, 0)], 0),
            tree(&[1, 2], vec![fork(2, 1), fork(1, 0)], 2),
            tree(&[0; 201], vec![], 0),
            tree(&[0], (0..4097).map(|_| fork(0, 0)).collect(), 0),
        ] {
            assert_eq!(project(graph), Response::InvalidTree {});
        }
    }

    #[test]
    fn deepest_chain_and_widest_legacy_fanout_remain_bounded() {
        let turns: Vec<_> = (0..200).collect();
        let chain = tree(&turns, (0..200).map(|i| fork(i, i)).collect(), 200);
        let Response::TreeShape { nodes } = project(chain) else {
            panic!("valid chain")
        };
        assert_eq!(nodes[200], (200, Some(199), 200, 200));

        let wide = tree(&[0; 200], (0..4096).map(|_| fork(0, 199)).collect(), 4096);
        let result = project(wide);
        let Response::TreeShape { nodes } = &result else {
            panic!("valid fanout")
        };
        assert_eq!(nodes.len(), 4296);
        assert_eq!(nodes[4295], (4096, Some(199), 200, 4096));
        assert!(serde_json::to_vec(&result).unwrap().len() < 256 * 1024 - 1024);
    }
}
