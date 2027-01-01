//! Evidence that a particular behaviour policy produced a valid, committed
//! model decision. Lives in the owner's journal independently of the library
//! and the companion files. Imported characters cannot assert this provenance.
use super::{Connection, Error, Host, Value, json, now, params};
use kepos_companion::Harness;
use sha2::{Digest, Sha256};

const PER_VERSION: i64 = 16;
const TOTAL: i64 = 1024;

pub(super) enum Kind {
    Talk,
    Field,
}

pub(super) fn initialize(db: &Connection) -> Result<(), Error> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS studio_harness_tests(
            version BLOB NOT NULL CHECK(length(version)=32),
            model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 512),
            turns INTEGER NOT NULL CHECK(turns>0),
            last_at INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('talk','field')),
            PRIMARY KEY(version,model)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS studio_harness_recency ON studio_harness_tests(last_at);",
    )?;
    Ok(())
}

fn version(harness: &Harness) -> Result<[u8; 32], Error> {
    // Same typed field order as SaveHarness, independent of input key order.
    Ok(Sha256::digest(serde_json::to_vec(harness)?).into())
}

fn upsert(db: &Connection, h: &Harness, model: &str, kind: Kind, at: i64) -> Result<(), Error> {
    if model.len() > 512
        || model.chars().any(char::is_control)
        || model.contains("://")
        || model.contains("sk-or-")
        || !(model == "llama"
            || ["llama:", "ollama:", "openrouter:"]
                .iter()
                .any(|s| model.strip_prefix(s).is_some_and(|id| !id.is_empty())))
    {
        return Err(Error::Invalid);
    }
    let kind = match kind {
        Kind::Talk => "talk",
        Kind::Field => "field",
    };
    let hash = version(h)?;
    db.execute(
        "INSERT INTO studio_harness_tests(version,model,turns,last_at,kind)
        VALUES(?,?,1,?,?) ON CONFLICT(version,model) DO UPDATE SET
        turns=min(turns+1,9007199254740991),last_at=excluded.last_at,kind=excluded.kind",
        params![hash, model, at, kind],
    )?;
    db.execute(
        "DELETE FROM studio_harness_tests WHERE rowid IN
         (SELECT rowid FROM studio_harness_tests WHERE version=?
          ORDER BY last_at DESC,rowid DESC LIMIT -1 OFFSET ?)",
        params![hash, PER_VERSION],
    )?;
    db.execute(
        "DELETE FROM studio_harness_tests WHERE rowid IN
         (SELECT rowid FROM studio_harness_tests ORDER BY last_at DESC,rowid DESC LIMIT -1 OFFSET ?)",
        [TOTAL],
    )?;
    Ok(())
}

/// Only call after committing a real model decision in the companion file.
/// The two databases are independent. If the journal is unavailable, returning
/// an error here would invite retrying a turn that already changed the world.
pub(super) fn record(host: &Host, harness: Option<&Harness>, model: &str, kind: Kind) {
    if let Some(h) = harness {
        let _ = host.writer.begin().and_then(|tx| {
            upsert(tx.journal(), h, model, kind, now()?)?;
            tx.finish()
        });
    }
}

pub(super) fn list(db: &Connection, harness: &Harness) -> Result<Vec<Value>, Error> {
    let mut statement = db.prepare_cached(
        "SELECT model,turns,last_at,kind FROM studio_harness_tests WHERE version=?
        ORDER BY last_at DESC,rowid DESC LIMIT ?",
    )?;
    Ok(statement
        .query_map(params![version(harness)?, PER_VERSION], |row| {
            Ok(json!({
                "model":row.get::<_,String>(0)?,
                "turns":row.get::<_,i64>(1)?,
                "lastAt":row.get::<_,i64>(2)?,
                "kind":row.get::<_,String>(3)?,
            }))
        })?
        .collect::<Result<Vec<_>, _>>()?)
}

fn active(host: &Host, policy: &Value) -> Result<Vec<Value>, Error> {
    if policy.is_null() {
        return Ok(vec![]);
    }
    let harness = serde_json::from_value::<Harness>(policy.clone())?;
    let db = host.reader.connect(false)?;
    host.reader.verify(&db)?;
    list(&db, &harness)
}

pub(super) fn attach(host: &Host, response: &mut Value) {
    if response["companion"].is_object() {
        response["tested"] =
            Value::Array(active(host, &response["companion"]["harness"]).unwrap_or_default());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::native::tests::fixture;

    fn sample() -> Harness {
        Harness::parse(json!({"initiative":"act","context":3,
            "instruction":"Придумай одно предложение","name":"Инициатива"}))
        .unwrap()
    }

    #[test]
    fn exact_version_and_model_only_with_bounded_retention() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let h = sample();
        let model = "ollama:sample";
        upsert(&db, &h, model, Kind::Talk, 100).unwrap();
        upsert(&db, &h, model, Kind::Field, 200).unwrap();
        upsert(&db, &h, "openrouter:x/y", Kind::Talk, 300).unwrap();
        assert_eq!(
            list(&db, &h).unwrap(),
            vec![
                json!({"model":"openrouter:x/y","turns":1,"lastAt":300,"kind":"talk"}),
                json!({"model":model,"turns":2,"lastAt":200,"kind":"field"}),
            ]
        );
        let mut other = h.clone();
        other.context = 4;
        assert!(list(&db, &other).unwrap().is_empty());
        for rejected in [
            "",
            "random",
            "openrouter:a/sk-or-private",
            "ollama:x\nsecret",
        ] {
            assert!(upsert(&db, &h, rejected, Kind::Talk, 400).is_err());
        }
        let tx = db.unchecked_transaction().unwrap();
        for n in 0..=TOTAL {
            other.name = format!("Sample {}", n / PER_VERSION);
            upsert(&tx, &other, &format!("ollama:m{n}"), Kind::Talk, 500 + n).unwrap();
        }
        let count: i64 = tx
            .query_row("SELECT count(*) FROM studio_harness_tests", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, TOTAL);
        assert!(list(&tx, &h).unwrap().is_empty());
        for n in 0..=PER_VERSION {
            upsert(&tx, &h, &format!("ollama:n{n}"), Kind::Talk, 2000 + n).unwrap();
        }
        let recent = list(&tx, &h).unwrap();
        assert_eq!(recent.len(), PER_VERSION as usize);
        assert_eq!(recent.last().unwrap()["model"], "ollama:n1");
    }

    #[test]
    fn local_evidence_precedes_library_save_and_never_comes_from_offline_or_debug_turns() {
        fixture(|base| {
            let mut host = Host::attach(base.profile()).unwrap();
            host.terminal = false;
            host.projects = Some(Default::default());
            let companion = |command: Value| {
                host.studio_request(json!({"action":"companion","command":command}), &|| true)
                    .unwrap()
            };
            let id = companion(json!({"op":"create","name":"Ива"}))["companion"]["id"].clone();
            let h = sample();
            let equipped = companion(json!({"op":"harness","id":id,"revision":0,"harness":h}));
            assert_eq!(equipped["tested"], json!([]));
            let field = |debug, revision, model: Value| {
                companion(json!({
                "op":"field","request":{"selected":id, "debug":debug,"step":{"revision":revision,"model":model,"recent":[]},
                    "world":{"format":"kepos.world/1","title":"Поле","radius":5,"actors":[
                        {"id":"human","avatar":"orbit","x":0,"z":2,"yaw":0},
                        {"id":id,"avatar":"astronaut","x":0,"z":0,"yaw":0}]}}}))
            };
            let debug = field(true, 1, Value::Null);
            assert_eq!(debug["companion"]["revision"], 1);
            let offline = field(false, 1, Value::Null);
            assert_eq!(offline["companion"]["revision"], 2);
            assert_eq!(offline["tested"], json!([]));
            assert_eq!(
                field(false, 2, json!("openrouter:demo/test"))["issue"],
                "credential"
            );
            let fail = companion(json!({"op":"talk","id":id,"revision":2,
                "model":"openrouter:demo/test","message":"Тест","external":{"token":"short"}}));
            assert_eq!(fail["issue"], "credential");
            let open = || companion(json!({"op":"open","id":id}));
            assert_eq!(open()["tested"], json!([]));
            record(&host, Some(&h), "ollama:sample", Kind::Talk);
            let status = open();
            assert_eq!(status["tested"][0]["turns"], 1);
            assert!(status["tested"][0]["lastAt"].as_i64().unwrap() > 0);
            let saved = host
                .studio_request(json!({"action":"saveHarness","harness":h}), &|| true)
                .unwrap();
            assert_eq!(saved["harnesses"][0]["tested"], status["tested"]);
            let template =
                companion(json!({"op":"template","id":id,"revision":2,"experience":false}));
            assert!(template.get("tested").is_none());
            assert!(template["character"].get("tested").is_none());
            let tx = host.writer.begin().unwrap();
            tx.journal()
                .execute_batch("DROP TABLE studio_harness_tests")
                .unwrap();
            tx.finish().unwrap();
            record(&host, Some(&h), "ollama:sample", Kind::Field);
            let after = open();
            assert_eq!(after["companion"]["revision"], 2);
            assert_eq!(after["tested"], json!([]));
        });
    }
}
