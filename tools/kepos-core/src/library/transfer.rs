//! Portable trees. Files are untrusted, local conversations are private.
//! Validate the complete graph before allocating local identities. Project
//! outbound fields explicitly, even for nested annotations. No storage or I/O.
use super::{short_title, space, tree};
use serde::Deserialize;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fmt;

pub const MAX_BYTES: usize = 4 * 1024 * 1024;
const BASIC: &str = "kepos.tree/v1";
const SHARED: &str = "kepos.tree/v2";

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Invalid,
    Limit,
    Identity,
}

fn check(ok: bool) -> Result<(), Error> {
    ok.then_some(()).ok_or(Error::Invalid)
}

// A bounded decoder traps duplicate keys and never invokes the special
// RawValue deserializer enabled in SQLite hosts. The only wire numbers
// are nonnegative UTF-16 offsets. Optional fields must be absent, not null.
struct Wire(Value);
impl<'de> Deserialize<'de> for Wire {
    fn deserialize<D: de::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Decoder)
    }
}
struct Decoder;
impl<'de> Visitor<'de> for Decoder {
    type Value = Wire;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a Kepos tree value")
    }
    fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Wire, A::Error> {
        let mut map = serde_json::Map::new();
        while let Some(key) = input.next_key::<String>()? {
            if map.len() >= 9 || key.len() > 10 || map.contains_key(&key) {
                return Err(de::Error::custom("invalid field"));
            }
            map.insert(key, input.next_value::<Wire>()?.0);
        }
        Ok(Wire(Value::Object(map)))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Wire, A::Error> {
        let mut rows = Vec::new();
        while let Some(value) = input.next_element::<Wire>()? {
            if rows.len() >= 200 {
                return Err(de::Error::custom("too many rows"));
            }
            rows.push(value.0);
        }
        Ok(Wire(Value::Array(rows)))
    }
    fn visit_str<E>(self, s: &str) -> Result<Wire, E> {
        Ok(Wire(s.into()))
    }
    fn visit_bool<E>(self, b: bool) -> Result<Wire, E> {
        Ok(Wire(b.into()))
    }
    fn visit_u64<E>(self, n: u64) -> Result<Wire, E> {
        Ok(Wire(n.into()))
    }
    fn visit_f64<E: de::Error>(self, n: f64) -> Result<Wire, E> {
        if n.fract() != 0.0 || !(0.0..=500000.0).contains(&n) {
            return Err(E::custom("invalid offset"));
        }
        self.visit_u64(n as u64)
    }
}

fn keys(row: &Value, fields: &[&str]) -> Result<(), Error> {
    check(
        row.as_object()
            .is_some_and(|obj| obj.keys().all(|k| fields.contains(&k.as_str()))),
    )
}
fn list(v: &Value) -> Result<&[Value], Error> {
    v.as_array().map(Vec::as_slice).ok_or(Error::Invalid)
}
fn string(v: &Value) -> Result<&str, Error> {
    v.as_str().ok_or(Error::Invalid)
}
fn text(v: &Value, limit: usize) -> Result<&str, Error> {
    let s = string(v)?;
    check(!s.trim_matches(space).is_empty() && s.encode_utf16().count() <= limit)?;
    Ok(s)
}
fn identifier(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub fn parse(raw: &str) -> Result<Value, Error> {
    if raw.len() > MAX_BYTES {
        return Err(Error::Limit);
    }
    let Wire(doc) = serde_json::from_str(raw).map_err(|_| Error::Invalid)?;
    validate(&doc)?;
    Ok(doc)
}

fn view(v: &Value) -> Result<(), Error> {
    keys(v, &["layout", "structure"])?;
    check(
        matches!(string(&v["layout"])?, "lines" | "crown")
            && matches!(string(&v["structure"])?, "original" | "topics"),
    )
}

fn validate(doc: &Value) -> Result<(), Error> {
    let shared = doc["format"] == SHARED;
    check(shared || doc["format"] == BASIC)?;
    keys(
        doc,
        &["format", "title", "turns", "branches", "topics", "view"],
    )?;
    text(&doc["title"], 100)?;
    let turns = list(&doc["turns"])?;
    let branches = list(&doc["branches"])?;
    check((1..=200).contains(&turns.len()) && branches.len() <= 200)?;
    let mut ids = HashSet::new();
    for t in turns {
        keys(t, &["id", "question", "answer", "branch", "ideas"])?;
        let id = string(&t["id"])?;
        check(identifier(id) && ids.insert(id))?;
        text(&t["question"], 8000)?;
        let answer = string(&t["answer"])?;
        check(answer.encode_utf16().count() <= 500000)?;
        if let Some(ideas) = t.get("ideas") {
            check(shared && list(ideas)?.len() <= 3)?;
            for idea in list(ideas)? {
                keys(idea, &["text", "quote", "start"])?;
                text(&idea["text"], 100)?;
                let quote = text(&idea["quote"], 240)?;
                let start = idea["start"]
                    .as_u64()
                    .filter(|n| *n <= 500000)
                    .ok_or(Error::Invalid)?;
                check(
                    answer
                        .encode_utf16()
                        .skip(start as usize)
                        .take(quote.encode_utf16().count())
                        .eq(quote.encode_utf16()),
                )?;
            }
        }
    }
    if shared {
        view(&doc["view"])?;
        if let Some(topics) = doc.get("topics") {
            let topics = list(topics)?;
            check(turns.len() >= 2 && (1..=12).contains(&topics.len()))?;
            let mut assigned = HashSet::new();
            for topic in topics {
                keys(topic, &["title", "turns"])?;
                text(&topic["title"], 72)?;
                let members = list(&topic["turns"])?;
                check(!members.is_empty())?;
                for m in members {
                    let id = string(m)?;
                    check(ids.contains(id) && assigned.insert(id))?;
                }
            }
        } else {
            check(doc["view"]["structure"] != "topics")?
        }
    } else {
        check(doc.get("view").is_none() && doc.get("topics").is_none())?
    }

    let mut known = HashSet::from(["root"]);
    for b in branches {
        keys(
            b,
            &[
                "id", "parent", "at", "title", "folder", "variant", "side", "start", "quote",
            ],
        )?;
        text(&b["title"], 100)?;
        text(&b["quote"], 2000)?;
        check(
            b["start"].as_u64().is_some_and(|n| n <= 500000)
                && matches!(string(&b["side"])?, "question" | "answer"),
        )?;
        if let Some(v) = b.get("variant") {
            check(*v == true && b["side"] == "answer" && b.get("folder").is_none())?
        }
        check(known.contains(string(&b["parent"])?))?;
        if let Some(folder) = b.get("folder") {
            check(known.contains(string(folder)?))?
        }
        let id = string(&b["id"])?;
        check(identifier(id) && known.insert(id))?;
    }
    // The same chronological anchor rules drive prompts, edits and imports.
    tree::path(doc, "root").map_err(|_| Error::Invalid)?;
    for b in branches {
        if let Some(folder) = b.get("folder") {
            let path = tree::path(doc, string(folder)?).map_err(|_| Error::Invalid)?;
            check(path.iter().any(|&i| turns[i]["id"] == b["at"]))?;
        }
    }
    if doc.to_string().len() > MAX_BYTES {
        return Err(Error::Limit);
    }
    Ok(())
}

/// Allocate these in the trusted host. The file cannot supply local keys.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ids {
    pub id: String,
    pub turns: Vec<String>,
    pub branches: Vec<String>,
}

fn remap(doc: &mut Value, turns: &[String], branches: &[String]) -> Result<(), Error> {
    fn mapping<'a>(rows: &Value, new: &'a [String]) -> Result<HashMap<String, &'a str>, Error> {
        let rows = list(rows)?;
        check(rows.len() == new.len())?;
        let mut map = HashMap::new();
        for (row, to) in rows.iter().zip(new) {
            check(
                map.insert(string(&row["id"])?.to_owned(), to.as_str())
                    .is_none(),
            )?;
        }
        Ok(map)
    }
    fn replace(v: &mut Value, map: &HashMap<String, &str>) -> Result<(), Error> {
        *v = Value::from(*map.get(string(v)?).ok_or(Error::Invalid)?);
        Ok(())
    }
    let questions = mapping(&doc["turns"], turns)?;
    let mut forks = mapping(&doc["branches"], branches)?;
    check(forks.insert("root".to_owned(), "root").is_none())?;
    for t in doc["turns"].as_array_mut().ok_or(Error::Invalid)? {
        replace(&mut t["id"], &questions)?;
        replace(&mut t["branch"], &forks)?;
    }
    for b in doc["branches"].as_array_mut().ok_or(Error::Invalid)? {
        for field in ["id", "parent", "folder"] {
            if let Some(v) = b.get_mut(field) {
                replace(v, &forks)?
            }
        }
        replace(&mut b["at"], &questions)?;
    }
    if let Some(topics) = doc.get_mut("topics") {
        for topic in topics.as_array_mut().ok_or(Error::Invalid)? {
            for id in topic["turns"].as_array_mut().ok_or(Error::Invalid)? {
                replace(id, &questions)?
            }
        }
    }
    Ok(())
}

pub fn import(raw: &str, ids: Ids, created_at: i64) -> Result<Value, Error> {
    let mut doc = parse(raw)?;
    let mut used = HashSet::from(["root"]);
    if ids.turns.len() != list(&doc["turns"])?.len()
        || ids.branches.len() != list(&doc["branches"])?.len()
        || !ids
            .turns
            .iter()
            .chain(&ids.branches)
            .chain([&ids.id])
            .all(|s| identifier(s) && used.insert(s.as_str()))
    {
        return Err(Error::Identity);
    }
    remap(&mut doc, &ids.turns, &ids.branches)?;
    let obj = doc.as_object_mut().ok_or(Error::Invalid)?;
    obj.remove("format");
    if let Some(v) = obj.remove("view") {
        obj.insert("treeView".into(), v);
    }
    doc["id"] = ids.id.into();
    doc["createdAt"] = created_at.into();
    doc["notes"] = json!([]);
    for t in doc["turns"].as_array_mut().ok_or(Error::Invalid)? {
        t["model"] = "".into()
    }
    for b in doc["branches"].as_array_mut().ok_or(Error::Invalid)? {
        b["titleMode"] = "manual".into()
    }
    Ok(doc)
}

// Copy scalar fields only. An extension hidden inside a malformed field
// must never make it out in place of a string, offset or flag.
fn pick(item: &Value, fields: &[&str]) -> Result<Value, Error> {
    let mut row = json!({});
    for &key in fields {
        if let Some(value) = item.get(key) {
            check(!value.is_object() && !value.is_array())?;
            row[key] = value.clone();
        }
    }
    Ok(row)
}

/// No view requests v1. A v2 share includes idea excerpts and topic groups,
/// without their provenance, classification, or other local extensions.
pub fn export(chat: &Value, selection: Option<&Value>) -> Result<Value, Error> {
    let turns = list(&chat["turns"])?;
    let branches = list(&chat["branches"])?;
    check((1..=200).contains(&turns.len()) && branches.len() <= 200)?;
    let title = match chat["title"].as_str() {
        Some(s) if !s.is_empty() => s.to_owned(),
        _ => short_title(string(&turns[0]["question"])?, "", ""),
    };
    let mut doc = json!({"format":if selection.is_some(){SHARED}else{BASIC},"title":title});
    let mut rows = Vec::new();
    for t in turns {
        let mut row = pick(t, &["id", "branch", "question", "answer"])?;
        if selection.is_some()
            && let Some(ideas) = t["ideas"].as_array()
        {
            row["ideas"] = Value::Array(
                ideas
                    .iter()
                    .map(|idea| pick(idea, &["text", "quote", "start"]))
                    .collect::<Result<_, _>>()?,
            );
        }
        rows.push(row);
    }
    doc["turns"] = Value::Array(rows);
    doc["branches"] = Value::Array(
        branches
            .iter()
            .map(|b| {
                let mut row = pick(
                    b,
                    &["id", "parent", "at", "title", "side", "start", "quote"],
                )?;
                if b["variant"] == true {
                    row["variant"] = true.into();
                }
                if let Some(folder) = b["folder"].as_str().filter(|s| !s.is_empty()) {
                    row["folder"] = folder.into();
                }
                Ok(row)
            })
            .collect::<Result<_, Error>>()?,
    );
    if let Some(selection) = selection {
        view(selection)?;
        doc["view"] = selection.clone();
        if let Some(topics) = chat
            .get("topics")
            .filter(|v| !v.is_null() && !v.as_array().is_some_and(Vec::is_empty))
        {
            doc["topics"] = Value::Array(
                list(topics)?
                    .iter()
                    .map(|t| json!({"title":t["title"],"turns":t["turns"]}))
                    .collect(),
            );
        } else {
            doc["view"]["structure"] = "original".into();
        }
    }
    let ids = |kind: char, count: usize| {
        (1..=count)
            .map(|i| format!("{kind}{i}"))
            .collect::<Vec<_>>()
    };
    remap(&mut doc, &ids('q', turns.len()), &ids('b', branches.len()))?;
    validate(&doc)?;
    Ok(doc)
}
