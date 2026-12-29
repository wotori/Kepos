//! Shared owner_jobs representation. A row never contains a live output
//! grant. Earlier owners' agent jobs remain viewable in the terminal.
use super::{Error, Failure, Send, State, now};
use crate::store::journal::{self, Job};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(in crate::store::native) fn uuid_key(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit() && !c.is_ascii_uppercase()
            }
        })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Record {
    pub request_id: String,
    pub id: String,
    pub branch: String,
    pub request: Value,
    pub path: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub state: State,
    pub order: u64,
    pub created_at: i64,
    pub updated_at: i64,
    pub seq: u64,
    pub log: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<Value>,
    #[serde(default)]
    pub native_run: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<String>,
    /// An explicitly named edit must still see the admitted file. Only a
    /// live receipt may supply a target for work chained to an earlier job.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned: Option<Value>,
    #[serde(flatten)]
    extra: serde_json::Map<String, Value>,
}

impl Record {
    pub fn new(
        request: Value,
        group: Option<String>,
        path: Vec<String>,
        epoch: &str,
    ) -> Result<Self, Error> {
        let get = |key: &str| {
            request[key]
                .as_str()
                .map(String::from)
                .ok_or(Error::Invalid)
        };
        let id = get("id")?;
        let branch = get("branch")?;
        let request_id = get("requestId")?;
        if !uuid_key(&request_id)
            || (!id.is_empty() && !uuid_key(&id))
            || group.as_deref().is_some_and(|s| !uuid_key(s))
            || (id.is_empty() && (branch != "root" || !path.is_empty()))
            || (!id.is_empty() && (group.is_some() || request.get("project").is_some()))
            || path.len() > 200
            || path.iter().any(|s| s.is_empty() || s.len() > 512)
        {
            return Err(Error::Invalid);
        }
        let group = group.or_else(|| id.is_empty().then(|| request_id.clone()));
        let stamp = now()?;
        Ok(Self {
            request_id,
            id,
            branch,
            request,
            path,
            group,
            state: State::Queued,
            order: 0,
            created_at: stamp,
            updated_at: stamp,
            seq: 0,
            log: vec![],
            message: None,
            turn: None,
            execution: None,
            native_run: epoch.into(),
            depends_on: None,
            pinned: None,
            extra: Default::default(),
        })
    }
    pub fn same(&self, other: &Self) -> bool {
        self.branch == other.branch
            && if self.id.is_empty() || other.id.is_empty() {
                self.group.is_some() && self.group == other.group
            } else {
                self.id == other.id
            }
    }
    pub fn agent(&self) -> bool {
        self.request["selection"]["mode"] == "agent"
    }

    pub fn operation(&self) -> (crate::queue::Operation, String) {
        use crate::{
            instruction::{Clause, parse},
            queue::Operation,
        };
        let clause = self
            .agent()
            .then(|| self.request["question"].as_str().and_then(parse))
            .flatten();
        let attached = || {
            self.request["selection"]["target"]["name"]
                .as_str()
                .unwrap_or("")
                .to_owned()
        };
        match clause {
            Some(Clause::Create(f)) => (Operation::Create, f.name),
            Some(Clause::Edit(f)) => (
                Operation::Edit,
                if f.name.is_empty() {
                    attached()
                } else {
                    f.name
                },
            ),
            Some(Clause::Run(f)) => (
                Operation::Run,
                if f.name.is_empty() {
                    attached()
                } else {
                    f.name
                },
            ),
            _ => (Operation::Other, String::new()),
        }
    }

    pub fn payload(&self) -> Result<Value, Failure> {
        let mut data = self.request.clone();
        let fields = data.as_object_mut().ok_or(Error::Invalid)?;
        if fields.get("protocol") != Some(&json!(1))
            || fields.get("requestId") != Some(&json!(self.request_id))
            || fields.get("branch") != Some(&json!(self.branch))
            || fields
                .get("id")
                .is_none_or(|id| id != &self.id && !(id == "" && self.group.is_some()))
            || fields
                .get("model")
                .and_then(Value::as_str)
                .is_none_or(|s| s.encode_utf16().count() > 170)
            || fields.get("project").is_some_and(|v| {
                v.as_str()
                    .is_none_or(|s| s.trim().is_empty() || s.encode_utf16().count() > 128)
            })
            || fields.get("power").is_some_and(|p| !p.is_string())
            || fields
                .get("replyLength")
                .is_some_and(|l| !l.is_string() && !l["mode"].is_string())
            || fields.values().any(Value::is_null)
            || fields.contains_key("replyThinking")
            || fields
                .get("allowMultiple")
                .is_some_and(|value| value != false)
            || fields.contains_key("path")
            || (self.depends_on.is_some()
                && (!self.agent() || fields["selection"].get("target").is_some()))
        {
            return Err(Error::Invalid.into());
        }
        fields.insert("path".into(), json!(self.path));
        if let Some(target) = &self.pinned {
            if self.depends_on.is_some()
                || !self.agent()
                || fields["selection"].get("target").is_some()
            {
                return Err(Error::Invalid.into());
            }
            fields["selection"]["target"] = target.clone();
        }
        fields.insert("id".into(), json!(self.id));
        if !self.id.is_empty() {
            fields.remove("project");
        }
        Ok(data)
    }
    pub fn input(&self) -> Result<Send, Failure> {
        let mut data = self.payload()?;
        if self.agent() {
            return super::generation::project::validate(data);
        }
        let fields = data.as_object_mut().ok_or(Error::Invalid)?;
        if fields.remove("selection") != Some(json!({"mode":"chat"})) {
            return Err(Error::Invalid.into());
        }
        fields.remove("requestId");
        fields.remove("protocol");
        let thinking = fields.remove("thinking").ok_or(Error::Invalid)?;
        fields.insert("replyThinking".into(), thinking);
        let input: Send = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        input.plan()?;
        Ok(input)
    }
    pub fn summary(&self, terminal: bool) -> Value {
        let mut v = json!({"state":self.state,"question":self.request["question"],"model":self.request["model"],
            "mode":self.request["selection"]["mode"],"updatedAt":self.updated_at});
        if !terminal {
            if let Some(id) = &self.depends_on {
                v["dependsOn"] = json!(id);
            }
            if let Some(execution) = &self.execution {
                v["execution"] = execution.clone();
            }
            v["requestId"] = json!(self.request_id);
            v["seq"] = json!(self.seq);
            v["createdAt"] = json!(self.created_at);
            if let Some(message) = &self.message {
                v["message"] = json!(message);
            }
            if let Some(group) = &self.group {
                v["group"] = json!(group);
            }
        }
        let linked = matches!(
            self.state,
            State::Completed | State::NeedsInput | State::Failed
        ) && self.turn.is_some();
        if !terminal || linked {
            v["id"] = json!(self.id);
            v["branch"] = json!(self.branch);
        }
        if linked {
            v["turn"] = json!(self.turn);
        }
        v
    }
    pub fn status(
        &mut self,
        db: &Connection,
        state: State,
        msg: Option<&str>,
        insert: bool,
    ) -> Result<(), Error> {
        self.state = state;
        self.updated_at = now()?;
        self.message = msg.map(str::to_owned);
        self.seq = self.seq.checked_add(1).ok_or(Error::Limit)?;
        self.log
            .push(json!({"type":"status","state":state,"seq":self.seq,"message":msg}));
        self.log.drain(..self.log.len().saturating_sub(16));
        let data = serde_json::to_string(self)?;
        let request = self.request_id.clone();
        let job = if insert {
            Job::Enqueue { request, data }
        } else {
            Job::Update { request, data }
        };
        if journal::apply(db, job)? != 1 {
            return Err(Error::Stale);
        }
        Ok(())
    }
}

pub(super) fn read(db: &Connection) -> Result<Vec<Record>, Error> {
    let mut statement = db.prepare_cached(
        "SELECT j.request,j.data,json_extract(t.data,'$.execution')
         FROM owner_jobs j LEFT JOIN owner_receipts r ON r.request=j.request AND r.chat=j.chat
           AND r.branch=j.branch AND r.turn=j.turn
         LEFT JOIN turns t ON t.chat=r.chat AND t.id=r.turn AND t.branch=r.branch
         WHERE json_extract(j.data,'$.request.selection.mode')='chat'
         OR (json_extract(j.data,'$.request.selection.mode')='agent' AND length(json_extract(j.data,'$.nativeRun'))=36)
         ORDER BY json_extract(j.data,'$.order'),j.rowid LIMIT 65")?;
    let mut cursor = statement.query([])?;
    let mut rows = vec![];
    while let Some(row) = cursor.next()? {
        let data: String = row.get(1)?;
        if data.len() > 512 * 1024 || rows.len() >= crate::jobs::CAPACITY {
            return Err(Error::Limit);
        }
        let mut record: Record = serde_json::from_str(&data).map_err(|_| Error::Incompatible)?;
        if row.get::<_, String>(0)? != record.request_id
            || !uuid_key(&record.request_id)
            || record.seq >= (1u64 << 53) - 65536
            || record.order >= 1u64 << 53
        {
            return Err(Error::Incompatible);
        }
        if let Some(raw) = row.get::<_, Option<String>>(2)?
            && let Ok(execution) = serde_json::from_str::<Value>(&raw)
            && crate::library::view::valid_execution(&execution)
            && execution["mode"] == record.request["selection"]["mode"]
        {
            record.state = serde_json::from_value(execution["outcome"].clone())?;
            record.execution = Some(execution);
        } else if record.turn.is_some() || record.state == State::Completed {
            record.state = State::Unknown;
            record.execution = None;
        }
        rows.push(record);
    }
    Ok(rows)
}
