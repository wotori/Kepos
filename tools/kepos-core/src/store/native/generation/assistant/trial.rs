//! Rebuild a trial from live sources. Pin the original message window by
//! digest, never copy a transcript into a checkpoint. Only pure, identical
//! steps before the chosen boundary may be skipped. Never replay a grant.
use super::*;
use crate::library::tree;
use sha2::{Digest, Sha256};

pub(super) fn fingerprint(context: &Prepared, path: &[String]) -> Result<Vec<u8>, Error> {
    Ok(Sha256::digest(serde_json::to_vec(&(&context.messages, path))?).to_vec())
}

pub(super) struct Fork {
    context: Prepared,
    start: usize,
    pub(super) records: Vec<profile::Record>,
    pub(super) recalled: bool,
}

fn memory(db: &Connection, chat: &str, event: &Value) -> Result<Vec<profile::Record>, Error> {
    let Some(ids) = event.get("memoryIds") else {
        return Ok(vec![]);
    };
    let ids: Vec<i64> = serde_json::from_value(ids.clone())?;
    let revs: Vec<i64> = serde_json::from_value(event["memoryRevisions"].clone())?;
    if ids.len() != revs.len() {
        return Err(Error::Missing);
    }
    let mut records = vec![];
    for (id, revision) in ids.into_iter().zip(revs) {
        let item = profile::get(db, PERSONAL, id, revision).map_err(|_| Error::Missing)?;
        if item.archived
            || item.status != "approved"
            || (item.project.is_some()
                && !db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM chats WHERE id=? AND project=?)",
                    params![chat, item.project],
                    |r| r.get::<_, bool>(0),
                )?)
        {
            return Err(Error::Missing);
        }
        records.push(item);
    }
    Ok(records)
}

fn restore(
    host: &Host,
    parent: &str,
    question: &str,
    from: Option<u32>,
    graph: &Graph,
    cursor: &mut Cursor,
) -> Result<Fork, Error> {
    let db = read(host)?;
    let db = db.unchecked_transaction()?;
    let (id, turn, original, _) = source(&db, parent)?;
    if original.trim() != question.trim() {
        return Err(Error::Missing);
    }
    let (branch, revision, expected) = db
        .query_row(
            "SELECT branch,revision,fingerprint FROM studio_runs WHERE id=? AND status!='running'",
            [parent],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, u32>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or(Error::Missing)?;
    let previous = studio::version(&db, revision)?;
    let mut chat = crate::store::records::load(&db, &id)?;
    let turns = chat["turns"].as_array_mut().ok_or(Error::Missing)?;
    let position = turns
        .iter()
        .position(|v| v["id"] == turn)
        .ok_or(Error::Missing)?;
    turns.truncate(position);
    let earlier = turns.iter().map(|t| t["id"].clone()).collect::<Vec<_>>();
    chat["branches"]
        .as_array_mut()
        .ok_or(Error::Missing)?
        .retain(|b| earlier.contains(&b["at"]));
    let selection = tree::selection(&chat, &branch).map_err(|_| Error::Missing)?;
    let Selection::Selected { path, start, .. } = &selection else {
        return Err(Error::Missing);
    };
    let keys = path
        .iter()
        .map(|&i| chat["turns"][i]["id"].as_str().unwrap_or_default().into())
        .collect::<Vec<_>>();
    let context = conversation::compile(&chat, &branch, &original, false, &selection)
        .map_err(|_| Error::Missing)?;
    if fingerprint(&context, &keys)? != expected {
        return Err(Error::Missing);
    }
    let mut fork = Fork {
        context,
        start: *start,
        records: vec![],
        recalled: false,
    };
    let mut stmt = db.prepare("SELECT seq,data FROM studio_events WHERE run=? ORDER BY seq")?;
    let mut rows = stmt.query([parent])?;
    let mut reached = from.is_none();
    while let Some(row) = rows.next()? {
        let seq: u32 = row.get(0)?;
        let event: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let node = previous
            .node(event["nodeId"].as_str().ok_or(Error::Stale)?)
            .ok_or(Error::Stale)?;
        if from == Some(seq) {
            let next = cursor.current(graph).map_err(node_error)?;
            if event["type"] != "started"
                || node.id != next.id
                || node.kind != next.kind
                || event["visit"] != cursor.visit
            {
                return Err(Error::Stale);
            }
            reached = true;
        }
        if node.kind == "chat.reply" {
            return if reached { Ok(fork) } else { Err(Error::Stale) };
        }
        if event["type"] != "finished" {
            continue;
        }
        if node.kind == "memory.read" && (!reached || !fork.recalled) {
            fork.records = memory(&db, &id, &event)?;
            fork.recalled = !reached;
        }
        if !reached {
            if cursor.current(graph).map_err(node_error)? != node {
                return Err(Error::Stale);
            }
            cursor
                .advance(graph, event["outcome"].as_str().ok_or(Error::Stale)?)
                .map_err(|_| Error::Stale)?;
        }
    }
    Err(Error::Missing)
}

pub(in crate::store::native) fn trial(
    host: &Host,
    graph: Graph,
    question: String,
    model: String,
    parent: Option<String>,
    from_seq: Option<u32>,
    connected: &dyn Fn() -> bool,
) -> Result<Value, Failure> {
    let plan = serde_json::from_value::<Send>(json!({"question":question,"model":model,"path":[]}))
        .map_err(|_| Error::Invalid)?
        .plan()?;
    if parent.is_none() && from_seq.is_some() {
        return Err(Error::Invalid.into());
    }
    let mut cursor = graph.start().map_err(node_error)?;
    let snapshot = parent
        .as_deref()
        .map(|id| restore(host, id, &question, from_seq, &graph, &mut cursor))
        .transpose()?;
    let _slot = host.acquire_slot()?;
    let trace = Trace::start(
        host,
        "trial",
        graph.revision,
        &model,
        None,
        None,
        Some((&graph, parent.as_deref(), from_seq)),
    )?;
    let mut exec = Execution {
        graph,
        cursor,
        trace,
        pin: host.pin(),
        refs: vec![],
    };
    let mut input = Input {
        budget: Budget::default(),
        model: model.clone(),
        plan,
        context: Prepared {
            messages: vec![Message {
                role: Role::User,
                content: question.clone(),
                images: None,
            }],
            memory: None,
        },
        pin: exec.pin.clone(),
        history: None,
        multiple: false,
        checkpoint: None,
        auto_continue: false,
        start: 0,
        schema: None,
    };
    if let Some(saved) = &snapshot {
        input.context = saved.context.clone();
        input.start = saved.start;
    }
    exec.prepare(host, &mut input, "", &question, snapshot.as_ref())?;
    let mut output = Output::default();
    {
        let active = watch(&exec.trace);
        infer_for(input, &mut output, &mut |_| true, Purpose::Use, &|| {
            connected() && active()
        })?;
    }
    let mut result =
        json!({"runId":exec.trace.id,"reply":output.text,"elapsedMs":exec.trace.elapsed()});
    if let Some(tokens) = output.tokens {
        result["tokens"] = json!(tokens);
    }
    exec.charge("delivered", output.tokens)?;
    exec.trace.finish_node(
        host,
        "delivered",
        Some(&exec.cursor.node_id),
        output.tokens,
        &[],
    )?;
    // Run pure control flow after the answer. Stop at the first stateful
    // boundary. A trial never requests approval or writes a candidate.
    while !exec.at_end()? {
        let node = exec.cursor.current(&exec.graph).map_err(node_error)?;
        exec.trace.start_node(host, &node.id, exec.cursor.visit)?;
        let Some(port) = exec
            .cursor
            .automatic(&exec.graph, &question)
            .map_err(node_error)?
        else {
            exec.trace.finish_node(host, "sandbox", None, None, &[])?;
            break;
        };
        exec.charge(port, None)?;
        exec.trace
            .finish_node(host, port, Some(&exec.cursor.node_id), None, &[])?;
    }
    exec.trace.complete(host)?;
    Ok(result)
}
