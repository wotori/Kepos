//! Plan incremental reflection using positions alone. The host resolves titles,
//! labels and turn IDs, and checks for stale data before publishing a partition.
//! Only model ordinals (question numbers and hints) are one-based.

use crate::lineage::{self, Tree};
use serde::{Deserialize, Serialize};

const MAX_TURNS: usize = 200;
const MAX_TOPICS: usize = 12;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Reflect {
        tree: Tree,
        topics: Vec<Vec<usize>>,
    },
    Partition {
        total: usize,
        topics: Vec<Vec<usize>>,
        groups: Vec<Group>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub existing: Option<usize>,
    /// Ordinals in the pending list, independent of the full turn positions.
    pub numbers: Vec<usize>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Response {
    Reflected {
        pending: Vec<usize>,
        hints: Vec<Option<usize>>,
        limit: usize,
    },
    Partitioned {
        buckets: Vec<Bucket>,
    },
    InvalidReflection {},
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Bucket {
    pub saved: Option<usize>,
    pub group: Option<usize>,
    pub turns: Vec<usize>,
}

pub fn decide(event: Request) -> Response {
    match event {
        Request::Reflect { tree, topics } => reflect(tree, &topics),
        Request::Partition {
            total,
            topics,
            groups,
        } => partition(total, topics, groups),
    }
    .unwrap_or(Response::InvalidReflection {})
}

/// Invert the saved partition. A turn belongs to at most one saved topic.
fn membership(total: usize, topics: &[Vec<usize>]) -> Option<Vec<Option<usize>>> {
    if !(2..=MAX_TURNS).contains(&total) || topics.len() > MAX_TOPICS {
        return None;
    }
    let mut known = vec![None; total];
    for (topic, turns) in topics.iter().enumerate() {
        if turns.is_empty() {
            return None;
        }
        for &turn in turns {
            if known.get_mut(turn)?.replace(topic + 1).is_some() {
                return None;
            }
        }
    }
    Some(known)
}

fn reflect(tree: Tree, topics: &[Vec<usize>]) -> Option<Response> {
    if !lineage::valid(&tree) {
        return None;
    }
    let mut known = membership(tree.turns.len(), topics)?;
    // The first question on a fork follows its anchor. Later questions
    // inherit from the same branch, including hints on pending questions.
    let mut previous = vec![None];
    previous.extend(tree.forks.iter().map(|fork| Some(fork.at)));
    let mut pending = Vec::new();
    let mut hints = Vec::new();
    for (turn, branch) in tree.turns.into_iter().enumerate() {
        let anchor = previous[branch].replace(turn);
        if known[turn].is_none() {
            let hint = anchor.and_then(|index| known[index]);
            pending.push(turn);
            hints.push(hint);
            known[turn] = hint;
        }
    }
    let limit = 8000_usize.checked_div(pending.len()).unwrap_or(0).min(400);
    Some(Response::Reflected {
        pending,
        hints,
        limit,
    })
}

fn partition(total: usize, topics: Vec<Vec<usize>>, groups: Vec<Group>) -> Option<Response> {
    if !(1..=MAX_TOPICS).contains(&groups.len()) {
        return None;
    }
    let known = membership(total, &topics)?;
    let mut pending: Vec<_> = known
        .iter()
        .enumerate()
        .filter(|(_, topic)| topic.is_none())
        .map(|(turn, _)| Some(turn))
        .collect();
    let saved = topics.len();
    let mut targeted = vec![false; saved];
    let mut buckets: Vec<_> = topics
        .into_iter()
        .enumerate()
        .map(|(index, turns)| Bucket {
            saved: Some(index),
            group: None,
            turns,
        })
        .collect();

    for (index, group) in groups.into_iter().enumerate() {
        if group.numbers.is_empty() {
            return None;
        }
        let bucket = if let Some(target) = group.existing {
            if *targeted.get(target)? {
                return None;
            }
            targeted[target] = true;
            &mut buckets[target]
        } else {
            if buckets.len() == MAX_TOPICS {
                return None;
            }
            buckets.push(Bucket {
                saved: None,
                group: Some(index),
                turns: Vec::new(),
            });
            buckets.last_mut()?
        };
        // Taking each ordinal exactly once rejects both duplicates and gaps.
        for number in group.numbers {
            let turn = pending.get_mut(number.checked_sub(1)?)?.take()?;
            bucket.turns.push(turn);
        }
        bucket.turns.sort_unstable();
    }
    if pending.iter().any(Option::is_some) {
        return None;
    }
    // Untouched saved topics retain their original ordering and membership.
    buckets[saved..].sort_unstable_by_key(|bucket| bucket.turns[0]);
    Some(Response::Partitioned { buckets })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lineage::Fork;
    use serde_json::json;

    fn root(total: usize) -> Tree {
        Tree {
            turns: vec![0; total],
            forks: vec![],
            branch: 0,
        }
    }

    fn group(existing: Option<usize>, numbers: &[usize]) -> Group {
        Group {
            existing,
            numbers: numbers.to_vec(),
        }
    }

    fn plan(total: usize, topics: Vec<Vec<usize>>, groups: Vec<Group>) -> Response {
        decide(Request::Partition {
            total,
            topics,
            groups,
        })
    }

    #[test]
    fn hints_follow_the_anchor_and_each_branch_independently() {
        let tree = Tree {
            forks: vec![
                Fork {
                    parent: 2,
                    at: 2,
                    variant: false,
                },
                Fork {
                    parent: 0,
                    at: 0,
                    variant: false,
                },
                Fork {
                    parent: 0,
                    at: 1,
                    variant: true,
                },
            ],
            turns: vec![0, 0, 2, 0, 3, 2, 1, 2, 1, 0, 3],
            branch: 1,
        };
        let response = decide(Request::Reflect {
            tree,
            topics: vec![vec![1], vec![0], vec![5]],
        });
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "type":"reflected", "pending":[2,3,4,6,7,8,9,10],
                "hints":[2,1,1,2,3,2,1,1], "limit":400
            })
        );
    }

    #[test]
    fn per_question_limit_uses_only_unassigned_turns() {
        for (n, limit) in [(0, 0), (1, 400), (20, 400), (21, 380), (199, 40), (200, 40)] {
            let topics = if n == 200 {
                vec![]
            } else {
                vec![(n..200).collect()]
            };
            assert_eq!(
                decide(Request::Reflect {
                    tree: root(200),
                    topics
                }),
                Response::Reflected {
                    pending: (0..n).collect(),
                    hints: vec![None; n],
                    limit
                }
            );
        }
    }

    #[test]
    fn merge_sorts_changed_members_and_keeps_original_group_indices() {
        let response = plan(
            10,
            vec![vec![8, 1], vec![9, 0]],
            vec![
                group(None, &[6, 3]),
                group(Some(1), &[4, 2]),
                group(None, &[5, 1]),
            ],
        );
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "type":"partitioned","buckets":[
                    {"saved":0,"group":null,"turns":[8,1]},
                    {"saved":1,"group":null,"turns":[0,3,5,9]},
                    {"saved":null,"group":2,"turns":[2,6]},
                    {"saved":null,"group":0,"turns":[4,7]}
                ]
            })
        );
        assert_eq!(
            plan(2, vec![], vec![group(None, &[2, 1])]),
            Response::Partitioned {
                buckets: vec![Bucket {
                    saved: None,
                    group: Some(0),
                    turns: vec![0, 1]
                }]
            }
        );
    }

    #[test]
    fn rejects_invalid_topology_and_saved_memberships_before_planning() {
        let mut tree = root(2);
        tree.turns[1] = 1;
        assert_eq!(
            decide(Request::Reflect {
                tree,
                topics: vec![]
            }),
            Response::InvalidReflection {}
        );
        for (total, topics) in [
            (0, vec![]),
            (1, vec![]),
            (201, vec![]),
            (2, vec![vec![]]),
            (3, vec![vec![0, 0]]),
            (3, vec![vec![1], vec![1]]),
            (2, vec![vec![2]]),
            (14, (0..13).map(|i| vec![i]).collect()),
        ] {
            assert_eq!(
                decide(Request::Reflect {
                    tree: root(total),
                    topics: topics.clone()
                }),
                Response::InvalidReflection {}
            );
            assert_eq!(
                plan(total, topics, vec![group(None, &[1])]),
                Response::InvalidReflection {}
            );
        }
    }

    #[test]
    fn every_pending_ordinal_must_occur_once_and_targets_must_be_unique() {
        for groups in [
            vec![],
            vec![group(None, &[])],
            vec![group(None, &[1])],
            vec![group(None, &[1, 2, 2])],
            vec![group(None, &[1]), group(None, &[1, 2])],
            vec![group(None, &[0, 2])],
            vec![group(None, &[1, 3])],
            vec![group(None, &[1, usize::MAX])],
            vec![group(Some(1), &[1, 2])],
            vec![group(Some(0), &[2]), group(Some(0), &[1])],
            // A just-created bucket can never be targeted as a saved topic.
            vec![group(None, &[1]), group(Some(1), &[2])],
        ] {
            assert_eq!(
                plan(3, vec![vec![1]], groups),
                Response::InvalidReflection {}
            );
        }
    }

    #[test]
    fn topic_capacity_counts_new_buckets_but_allows_merges() {
        let full = || (0..12).map(|i| vec![i]).collect();
        assert_eq!(
            plan(13, full(), vec![group(None, &[1])]),
            Response::InvalidReflection {}
        );
        assert!(matches!(
            plan(13, full(), vec![group(Some(11), &[1])]),
            Response::Partitioned { .. }
        ));
        let groups = (1..=13).map(|n| group(None, &[n])).collect();
        assert_eq!(plan(13, vec![], groups), Response::InvalidReflection {});
    }

    #[test]
    fn wire_rejects_names_and_invalid_ordinals() {
        let mut wire = json!({"type":"partition","total":2,"topics":[],"groups":[{"existing":null,"numbers":[1,2]}]});
        assert!(serde_json::from_value::<Request>(wire.clone()).is_ok());
        wire["groups"][0]["title"] = json!("private");
        assert!(serde_json::from_value::<Request>(wire).is_err());
        let invalid = json!({"type":"partition","total":2,"topics":[],"groups":[{"existing":0,"numbers":[-1,2]}]});
        assert!(serde_json::from_value::<Request>(invalid).is_err());
        let extra = json!({"type":"reflect","tree":{"forks":[],"branch":0,"turns":[0,0]},"topics":[],"id":"private"});
        assert!(serde_json::from_value::<Request>(extra).is_err());
    }
}
