//! Review one ordered set in the same step protocol as a single file.
//! Hosts number distinct drafts per member starting at 1, reusing a number
//! for identical text. A prior member version can be useful with different
//! neighbours. Only a repeated *whole* configuration stops the review.
use super::{Observation, Response, ReviewOutcome, Step, Strategy};

const MEMBERS: usize = 6;
type Versions = [u8; MEMBERS];

pub(super) struct Review {
    count: u8,
    limit: u8,
    repairs: u8,
    versions: Versions,
    rejected: Vec<Versions>,
}

impl Review {
    pub(super) fn new(count: u8, strategy: Strategy, max_repairs: u8) -> Option<Self> {
        if !(2..=MEMBERS).contains(&usize::from(count)) || !(1..=5).contains(&max_repairs) {
            return None;
        }
        Some(Self {
            count,
            limit: if strategy == Strategy::Once {
                0
            } else {
                max_repairs
            },
            repairs: 0,
            versions: [0; MEMBERS],
            rejected: Vec::new(),
        })
    }

    pub(super) fn advance(
        &mut self,
        seq: u8,
        step: Step,
        observation: Observation,
    ) -> Option<Response> {
        use Observation::*;
        let step = match (step, observation) {
            (Step::BindSet, SetBound { count }) if count == self.count => Step::DraftMember {
                index: 0,
                repair: false,
            },
            (
                Step::DraftMember { index, repair },
                MemberReady {
                    index: actual,
                    revision,
                },
            ) if index == actual => {
                let slot = usize::from(index);
                let next = self
                    .rejected
                    .iter()
                    .map(|versions| versions[slot])
                    .max()
                    .unwrap_or(0)
                    + 1;
                if !(1..=next).contains(&revision) {
                    return None;
                }
                self.versions[slot] = revision;
                if repair && self.rejected.contains(&self.versions) {
                    return Some(self.receipt(seq, ReviewOutcome::Repeated));
                }
                if repair || index + 1 == self.count {
                    Step::VerifySet
                } else {
                    Step::DraftMember {
                        index: index + 1,
                        repair: false,
                    }
                }
            }
            (Step::VerifySet, SetFailed { index }) if index < self.count => {
                if self.repairs == self.limit {
                    return Some(self.receipt(seq, ReviewOutcome::Exhausted));
                }
                self.rejected.push(self.versions);
                self.repairs += 1;
                Step::DraftMember {
                    index,
                    repair: true,
                }
            }
            (Step::VerifySet, SetPassed {}) => {
                return Some(self.receipt(seq, ReviewOutcome::Ready));
            }
            _ => return None,
        };
        Some(Response::Propose {
            seq,
            step,
            plan: None,
        })
    }

    fn receipt(&self, seq: u8, outcome: ReviewOutcome) -> Response {
        Response::ReviewReceipt {
            seq,
            count: self.count,
            repairs: self.repairs,
            outcome,
            publish: false,
        }
    }
}
