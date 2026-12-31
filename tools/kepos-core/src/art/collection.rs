//! One round revisits the library, explores one chosen topic and goes off-list.
//! The client advances on display, so a failed prefetch never shifts the schedule.
use super::live::{Request, subject};

pub(crate) const SURPRISE: &str = "За горизонтом";

pub(crate) enum Slot {
    Library { round: u32 },
    New(String),
    Unexpected,
}

pub(crate) fn plan(req: &Request, topics: &[String]) -> Option<Slot> {
    if req.follow.is_some()
        || req.discovery.is_some()
        || req.dialogue.is_some()
        || req.topic.is_some()
        || topics.is_empty()
        || topics.len() > 8
        || req.recent.len() > 16
        || req.recent.iter().any(|s| !super::live::plain(s, 175))
    {
        return None;
    }
    let mut keys = std::collections::BTreeSet::new();
    for topic in topics {
        if subject(topic).as_ref() != Some(topic)
            || topic.to_lowercase() == SURPRISE.to_lowercase()
            || !keys.insert(topic.to_lowercase())
        {
            return None;
        }
    }
    let round = req.index / 3;
    Some(match req.index % 3 {
        0 => Slot::Library { round },
        1 => Slot::New(
            topics[((req.seed as u64 + round as u64) % topics.len() as u64) as usize].clone(),
        ),
        _ => Slot::Unexpected,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn chosen_topics_rotate_and_every_round_goes_off_list() {
        let topics = ["Свет".to_owned(), "Музыка".to_owned()];
        let mut req: Request =
            serde_json::from_value(json!({"index":0,"seed":3,"model":"","recent":[]})).unwrap();
        assert!(plan(&req, &[]).is_none());
        assert!(plan(&req, &["Свет".into(), "свет".into()]).is_none());
        let mut names = vec![];
        for i in 0..6 {
            req.index = i;
            match plan(&req, &topics).unwrap() {
                Slot::Library { round } => assert_eq!(i, 3 * round),
                Slot::New(name) => names.push(name),
                Slot::Unexpected => assert_eq!(i % 3, 2),
            }
        }
        assert_eq!(names, ["Музыка", "Свет"]);
    }
}
