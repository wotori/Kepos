//! Read-only evidence for pre-attribution field turns. Checkpoints rebase
//! episode numbers, so only their original actor revision can identify a step.
//! A missing/deleted experiment never prevents opening the companion.
use super::Host;
use kepos_companion::{Channel, Source, View};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

type Evidence = BTreeMap<u64, (Source, Value)>;

fn origin(event: &Value) -> Option<Source> {
    if event["modelRequested"] == true {
        return None;
    }
    let model = event["model"].as_str()?;
    match (event["modelUsed"].as_bool()?, model) {
        (false, "rules") => Some(Source::Rules),
        // A bare llama or a routed API name only identified a requested
        // endpoint in the old journal. Do not infer the resolved weights.
        (true, id) if id.starts_with("ollama:") => Source::model(id).ok(),
        (true, id) => {
            let (key, name) = id.strip_prefix("llama:")?.split_once(':')?;
            if key.len() != 24
                || !key.bytes().all(|c| c.is_ascii_hexdigit())
                || name.is_empty()
                || name.contains('/')
            {
                return None;
            }
            Source::model(id).ok()
        }
        _ => None,
    }
}

fn lookup(host: &Host, view: &View, steps: &[u64]) -> Result<Evidence, crate::store::Error> {
    let db = host.reader.connect(false)?;
    host.reader.verify(&db)?;
    // One query for the whole bounded view. Seek by (run, actor, seq) and
    // (run, seq). A concurrent edit can advance the actor between committing
    // the turn and appending its frame. Accept exactly one revision advance
    // and one matching speaker frame across all runs. Never join by name.
    let mut q = db.prepare(
        "SELECT p.revision, json_object(
            'model',f.event->>'$.model', 'modelUsed',f.event->'$.modelUsed',
            'modelRequested',f.event->'$.modelRequested',
            'action',f.event->>'$.action', 'target',f.event->>'$.target',
            'mood',f.event->>'$.mood', 'trust',f.event->>'$.trust')
         FROM studio_life s
         CROSS JOIN studio_life_people p ON p.run=s.id AND p.actor=?1
         CROSS JOIN studio_life_frames f ON f.run=p.run AND f.seq=p.seq
         WHERE p.revision IN (SELECT value FROM json_each(?2))
           AND f.event->>'$.actor'=p.actor
         GROUP BY p.revision
         HAVING count(*)=1 AND p.revision=1+(
            SELECT prev.revision FROM studio_life_people prev
            WHERE prev.run=p.run AND prev.actor=p.actor AND prev.seq<p.seq
            ORDER BY prev.seq DESC LIMIT 1)",
    )?;
    let mut rows = q.query(rusqlite::params![view.id, serde_json::to_string(steps)?])?;
    let mut found = Evidence::new();
    while let Some(row) = rows.next()? {
        let step = row.get(0)?;
        let event: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        if let Some(source) = origin(&event) {
            found.insert(step, (source, event));
        }
    }
    Ok(found)
}

pub(super) fn recover(host: &Host, view: &mut View) {
    let entries = view
        .history
        .iter()
        .filter(|e| e.kind == "tick" && e.source == Source::Unknown);
    let episodes = view
        .mind
        .episodes
        .iter()
        .filter(|e| e.channel == Channel::Field && e.source == Source::Unknown);
    let steps: Vec<_> = entries
        .map(|e| e.step)
        .chain(episodes.map(|e| e.step))
        .collect();
    if steps.is_empty() {
        return;
    }
    let Ok(found) = lookup(host, view, &steps) else {
        return;
    };
    for entry in &mut view.history {
        if entry.kind == "tick"
            && entry.source == Source::Unknown
            && let Some((source, frame)) = found.get(&entry.step)
            && frame["action"] == entry.action
        {
            entry.source = source.clone();
        }
    }
    // A bond has no step. Only a continuous suffix of known targets can
    // establish its last update. A gap blocks older bond attributions.
    let mut peers = BTreeSet::new();
    let mut contiguous = true;
    for episode in view
        .mind
        .episodes
        .iter_mut()
        .rev()
        .filter(|e| e.channel == Channel::Field)
    {
        let Some((source, frame)) = found.get(&episode.step).filter(|(_, frame)| {
            frame["action"] == json!(episode.action) && frame["mood"] == episode.mood
        }) else {
            contiguous = false;
            continue;
        };
        if episode.source == Source::Unknown {
            episode.source = source.clone();
        }
        if contiguous
            && let Some(peer) = frame["target"].as_str()
            && peers.insert(peer)
            && let Some(bond) = view.mind.bonds.iter_mut().find(|b| b.peer == peer)
            && bond.source == Source::Unknown
            && frame["trust"] == bond.trust
        {
            bond.source = source.clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::native::tests::fixture;
    use kepos_companion::{Companion, Config};

    #[test]
    fn only_a_unique_adjacent_revision_of_the_speaker_can_explain_a_legacy_step() {
        fixture(|host| {
            let tx = host.writer.begin().unwrap();
            tx.journal().execute_batch(r#"
                INSERT INTO studio_life VALUES ('a','{}',0),('b','{}',0);
                INSERT INTO studio_life_people VALUES
                    ('a','ivy',1,1,'{}'),('a','ivy',3,2,'{}'),('a','ivy',5,4,'{}'),
                    ('a','ivy',6,5,'{}'),('a','ivy',7,6,'{}'),('a','ivy',8,7,'{}'),
                    ('b','ivy',1,4,'{}'),('b','ivy',2,5,'{}');
                INSERT INTO studio_life_frames VALUES
                    ('a',3,'{"actor":"ivy","modelUsed":true,"model":"ollama:a","action":"ask","target":"ash","mood":1,"trust":52}'),
                    ('a',5,'{"actor":"ivy","modelUsed":false,"model":"rules","action":"ask"}'),
                    ('a',6,'{"actor":"ivy","modelUsed":true,"model":"ollama:a","action":"ask"}'),
                    ('a',7,'{"actor":"ash","modelUsed":true,"model":"ollama:a","action":"ask"}'),
                    ('a',8,'{"actor":"ivy","modelUsed":false,"model":"rules","action":"ask","target":"ash","mood":3,"trust":52}'),
                    ('b',2,'{"actor":"ivy","modelUsed":true,"model":"ollama:b","action":"ask"}');
            "#).unwrap();
            tx.finish().unwrap();
            let temp = tempfile::tempdir().unwrap();
            let db =
                Companion::create(temp.path().join("test"), "ivy", Config::new("Ива")).unwrap();
            let mut view = db.view().unwrap();
            view.revision = 7;
            for step in [2, 4, 5, 6, 7] {
                view.history.push(serde_json::from_value(json!({
                    "step":step,"kind":"tick","action":"ask","before":view.traits,"after":view.traits,
                    "message":"","reply":""
                })).unwrap());
            }
            for (step, mood) in [(2, 1), (7, 3)] {
                view.mind.episodes.push(serde_json::from_value(json!({
                    "step":step,"channel":"field","action":"ask","signal":null,"mood":mood,"lesson":"","focus":""
                })).unwrap());
            }
            view.mind.bonds.push(
                serde_json::from_value(json!({
                    "peer":"ash","name":"Ясень","trust":52,"tension":0,"encounters":2
                }))
                .unwrap(),
            );
            let mut gap = view.clone();
            gap.mind.episodes.last_mut().unwrap().step = 6;
            recover(host, &mut gap);
            assert_eq!(gap.mind.bonds[0].source, Source::Unknown);

            recover(host, &mut view);
            assert_eq!(view.history[0].source.model_id(), Some("ollama:a"));
            assert_eq!(view.mind.episodes[0].source, view.history[0].source);
            assert!(
                view.history[1..4]
                    .iter()
                    .all(|e| e.source == Source::Unknown)
            );
            assert_eq!(view.history[4].source, Source::Rules);
            assert_eq!(view.mind.bonds[0].source, Source::Rules);
            assert_eq!(view.mind.episodes[1].source, Source::Rules);
            view.history[0].source = Source::Owner;
            recover(host, &mut view);
            assert_eq!(view.history[0].source, Source::Owner);
        });
    }

    #[test]
    fn legacy_journal_never_guesses_an_alias_or_attributes_a_rules_turn_to_a_model() {
        let model = |id| origin(&json!({"modelUsed":true,"model":id}));
        for id in ["llama", "llama:alias", "openrouter:a/b", "rules", "ollama:"] {
            assert!(model(id).is_none());
        }
        let llama = "llama:0123456789abcdef01234567:test";
        assert_eq!(model(llama).unwrap().model_id(), Some(llama));
        assert!(origin(&json!({"modelUsed":false,"model":"ollama:a"})).is_none());
    }
}
