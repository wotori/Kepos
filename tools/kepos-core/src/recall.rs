//! Extractive recall of older questions. Request-local word IDs are
//! meaningful only within this probe. Only chronological positions leave
//! the selector. The host retains the complete questions and checks fit.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

const MAX_CANDIDATES: usize = 200;
const MAX_TERMS: usize = 24;
const MAX_BUDGET: u16 = 256;
const MAX_QUESTIONS: usize = 4;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Probe {
    pub budget: u16,
    pub query: Vec<u16>,
    pub candidates: Vec<Candidate>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    pub cost: u16,
    pub terms: Vec<u16>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Selection {
    Recalled { indices: Vec<usize> },
    InvalidRecall {},
}

fn valid(terms: &[u16]) -> bool {
    terms.len() <= MAX_TERMS
        && terms
            .iter()
            .enumerate()
            .all(|(i, &id)| id != 0 && !terms[..i].contains(&id))
}

pub fn select(probe: Probe) -> Selection {
    let Probe {
        mut budget,
        query,
        candidates,
    } = probe;
    if budget > MAX_BUDGET
        || !valid(&query)
        || candidates.len() > MAX_CANDIDATES
        || candidates
            .iter()
            .any(|c| !(1..=MAX_BUDGET).contains(&c.cost) || !valid(&c.terms))
    {
        return Selection::InvalidRecall {};
    }

    // Fixed-point inverse frequency makes a rare match more informative.
    // A score is bounded by 24 × 65,536, independent of the word IDs.
    let weights: Vec<_> = query
        .into_iter()
        .map(|id| {
            let frequency = candidates.iter().filter(|c| c.terms.contains(&id)).count();
            (id, 65_536 / (1 + frequency))
        })
        .collect();

    let mut indices = Vec::with_capacity(MAX_QUESTIONS);
    let mut covered = BTreeSet::new();
    while indices.len() < MAX_QUESTIONS && budget > 0 {
        let best = candidates
            .iter()
            .enumerate()
            .filter(|(i, c)| {
                c.cost <= budget && !indices.contains(i)
                    // Empty metadata cannot establish that two questions repeat.
                    && (c.terms.is_empty() || c.terms.iter().any(|id| !covered.contains(id)))
            })
            .max_by_key(|(i, c)| {
                let (mut novel, mut total) = (0, 0);
                for &(id, weight) in &weights {
                    if c.terms.contains(&id) {
                        total += weight;
                        if !covered.contains(&id) {
                            novel += weight;
                        }
                    }
                }
                // First cover missing query terms. Then prefer the original
                // anchor, other overlapping questions, and finally recency.
                (novel, *i == 0, total, *i)
            });
        let Some((index, question)) = best else { break };
        indices.push(index);
        budget -= question.cost;
        covered.extend(question.terms.iter().copied());
    }
    indices.sort_unstable();
    Selection::Recalled { indices }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn recall(budget: u16, query: &[u16], rows: &[(u16, &[u16])]) -> Selection {
        let candidates = rows
            .iter()
            .map(|&(cost, terms)| Candidate {
                cost,
                terms: terms.to_vec(),
            })
            .collect();
        select(Probe {
            budget,
            query: query.to_vec(),
            candidates,
        })
    }

    #[test]
    fn rare_matches_beat_the_anchor_and_the_newest_common_match() {
        let rows: &[(u16, &[u16])] = &[(10, &[1]), (10, &[2]), (10, &[1, 3]), (10, &[1, 4])];
        assert_eq!(
            recall(10, &[1, 2], rows),
            Selection::Recalled { indices: vec![1] }
        );
    }

    #[test]
    fn adds_uncovered_query_words_before_repeating_similar_questions() {
        let rows: &[(u16, &[u16])] = &[(7, &[1, 2, 4]), (7, &[1, 2, 5]), (7, &[3, 6])];
        assert_eq!(
            recall(14, &[3, 1, 2], rows),
            Selection::Recalled {
                indices: vec![0, 2]
            }
        );
        assert_eq!(recall(14, &[2, 3, 1], rows), recall(14, &[1, 2, 3], rows));
    }

    #[test]
    fn suppresses_duplicate_and_fully_covered_nonempty_term_sets() {
        let result = recall(
            256,
            &[1],
            &[(8, &[1, 2]), (8, &[2, 1]), (8, &[1]), (8, &[3]), (8, &[4])],
        );
        assert_eq!(
            result,
            Selection::Recalled {
                indices: vec![0, 3, 4]
            }
        );
    }

    #[test]
    fn fallback_preserves_anchor_and_recent_questions_in_chronological_order() {
        let empty = (1, &[][..]);
        let result = recall(256, &[], &[empty; 200]);
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({
                "type":"recalled", "indices":[0,197,198,199]
            })
        );
        assert_eq!(
            recall(2, &[1], &[(1, &[2]), (1, &[3]), (1, &[4])]),
            Selection::Recalled {
                indices: vec![0, 2]
            }
        );
    }

    #[test]
    fn fits_only_whole_questions_and_accepts_exact_boundaries() {
        let none = Selection::Recalled { indices: vec![] };
        assert_eq!(recall(0, &[1], &[(1, &[1])]), none);
        assert_eq!(recall(256, &[], &[]), none);
        let query = (1..=24).collect::<Vec<_>>();
        let rows: &[(u16, &[u16])] = &[(256, &query), (2, &[u16::MAX]), (4, &[4]), (4, &[4])];
        assert_eq!(
            recall(256, &query, rows),
            Selection::Recalled { indices: vec![0] }
        );
        assert_eq!(
            recall(6, &query, rows),
            Selection::Recalled {
                indices: vec![1, 3]
            }
        );
        assert_eq!(
            recall(3, &query, rows),
            Selection::Recalled { indices: vec![1] }
        );
        assert_eq!(recall(1, &query, rows), none);
    }

    #[test]
    fn rejects_invalid_metadata_even_if_the_question_would_not_be_selected() {
        for invalid in [vec![0], vec![1, 1], (1..=25).collect()] {
            assert_eq!(recall(256, &invalid, &[]), Selection::InvalidRecall {});
            assert_eq!(
                recall(0, &[], &[(1, &invalid)]),
                Selection::InvalidRecall {}
            );
        }
        for cost in [0, 257] {
            assert_eq!(recall(1, &[], &[(cost, &[])]), Selection::InvalidRecall {});
        }
        assert_eq!(recall(257, &[], &[]), Selection::InvalidRecall {});
        assert_eq!(
            recall(1, &[], &[(1, &[][..]); 201]),
            Selection::InvalidRecall {}
        );
        let mut wire = json!({"budget":5,"query":[1],"candidates":[{"cost":4,"terms":[1]}]});
        assert!(serde_json::from_value::<Probe>(wire.clone()).is_ok());
        wire["candidates"][0]["question"] = json!("private");
        assert!(serde_json::from_value::<Probe>(wire).is_err());
    }
}
