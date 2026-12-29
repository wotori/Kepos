//! A single read snapshot for the TUI, including jobs from an earlier owner.
//! Never resume jobs or expose authority, request IDs or private tool logs.
use super::{Error, Host, jobs, now};
use crate::library::view::valid_execution;
use serde_json::{Value, json};

pub(in crate::store::native) fn list(host: &Host) -> Result<Value, Error> {
    let mut db = host.reader.connect(false)?;
    let tx = db.transaction()?;
    host.reader.verify(&tx)?;
    let mut statement = tx.prepare(
        "SELECT json_extract(j.data,'$.state'),json_extract(j.data,'$.updatedAt'),
                json_extract(j.data,'$.request.question'),json_extract(j.data,'$.request.model'),
                json_extract(j.data,'$.request.selection.mode'),r.request IS NOT NULL AND r.turn IS NULL,
                t.chat,t.branch,t.id,json_extract(t.data,'$.execution')
         FROM owner_jobs j
         LEFT JOIN owner_receipts r ON r.request=j.request AND r.branch=j.branch
         LEFT JOIN turns t ON t.chat=r.chat AND t.id=r.turn AND t.branch=r.branch
              AND j.chat=r.chat AND j.turn=r.turn
         WHERE json_extract(j.data,'$.updatedAt')>?
         ORDER BY json_extract(j.data,'$.order'),j.rowid LIMIT 65")?;
    let mut cursor = statement.query([now()? - super::LIFETIME])?;
    let mut rows = Vec::new();
    let mut view = Vec::new();
    while let Some(row) = cursor.next()? {
        let state: String = row.get(0)?;
        let updated_at: u64 = row.get(1)?;
        let question: String = row.get(2)?;
        let model: String = row.get(3)?;
        let mode: String = row.get(4)?;
        if question.encode_utf16().count() > 8000
            || model.encode_utf16().count() > 170
            || !matches!(mode.as_str(), "chat" | "agent")
        {
            return Err(Error::Incompatible);
        }
        let mut item =
            json!({"question":question,"model":model,"mode":mode,"updatedAt":updated_at});
        let mut committed = None;
        if let Some(raw) = row.get::<_, Option<String>>(9)?
            && let Ok(execution) = serde_json::from_str::<Value>(&raw)
            && valid_execution(&execution)
            && execution["mode"] == mode
        {
            committed = Some(serde_json::from_value(execution["outcome"].clone())?);
            for (key, col) in [("id", 6), ("branch", 7), ("turn", 8)] {
                item[key] = Value::String(row.get(col)?);
            }
        }
        rows.push(jobs::Snapshot {
            state: serde_json::from_value(Value::String(state))?,
            updated_at,
            committed,
            pending: row.get(5)?,
        });
        view.push(item);
    }
    host.reader.check()?;
    let entries = jobs::observe(&rows).ok_or(Error::Incompatible)?;
    let jobs = entries
        .into_iter()
        .map(|entry| {
            let mut item = view[entry.index].take();
            item["state"] = json!(entry.state);
            item
        })
        .collect::<Vec<_>>();
    Ok(json!({"jobs":jobs}))
}
