//! Extend a saved, incomplete text reply at the tip of its own branch.
//! Each click admits one more bounded call. The original turn remains
//! readable until text, usage, search postings and receipt commit together.
use super::telemetry;
use super::{
    Error, Failure, Host, Input, LengthChoice, Output, Power, Query, Selection, Send, Snapshot,
    memory, now,
};
use crate::store::{compact, journal, native::requests::Identity, prompt};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Resume {
    #[serde(default)]
    budget: super::Budget,
    id: String,
    branch: String,
    path: Vec<String>,
    answer: String,
    reply_length: Option<LengthChoice>,
    power: Power,
}

fn accumulate(mut energy: Value, output: Output, measured: Value) -> Result<Value, Error> {
    let mut usage = output.usage.ok_or(Error::Invalid)?;
    let mut calls = energy["generation"]["calls"].take();
    let prior = calls.as_array_mut().ok_or(Error::Invalid)?;
    let capacity = usage["capacity"].clone();
    for call in &mut *prior {
        if !call.is_object() {
            return Err(Error::Incompatible);
        }
        if call.get("capacity").is_none() {
            call["capacity"] = energy["generation"]["capacity"].clone();
        }
    }
    let more = usage["calls"].as_array_mut().ok_or(Error::Invalid)?;
    for call in &mut *more {
        call["capacity"] = capacity.clone();
    }
    prior.append(more);
    usage["calls"] = calls;
    telemetry::accumulate(&mut energy, &measured);
    energy["generation"] = usage;
    if let Some((a, b)) = energy["tokens"].as_u64().zip(output.tokens) {
        energy["tokens"] = json!(a.saturating_add(b));
    } else {
        energy
            .as_object_mut()
            .ok_or(Error::Invalid)?
            .remove("tokens");
    }
    Ok(energy)
}

impl Host {
    pub(in crate::store::native) fn continue_answer(
        &self,
        mut data: Value,
        emit: &mut dyn FnMut(Value) -> bool,
        run: impl FnOnce(Input, &mut Output, &mut dyn FnMut(Value) -> bool) -> Result<(), Failure>,
    ) -> Result<Value, Failure> {
        let identity = Identity::new("/continue", &data)?;
        if let Some(saved) = identity.replay(self, &mut |_| true)? {
            return Ok(saved);
        }
        data.as_object_mut()
            .ok_or(Error::Invalid)?
            .remove("requestId");
        let Resume {
            budget,
            id,
            branch,
            path,
            answer,
            reply_length,
            power,
        } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let turn = path.last().ok_or(Error::Invalid)?;
        let units = answer.encode_utf16().count();
        if answer.trim().is_empty() || units >= 63900 || path.len() > 200 {
            return Err(Error::Invalid.into());
        }
        let _slot = self.acquire_slot()?;
        let original: String = {
            let db = self.reader.connect(false)?;
            self.reader.verify(&db)?;
            db.query_row(
                "SELECT data FROM turns WHERE chat=? AND branch=? AND id=?",
                (&id, &branch, turn),
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Error::Stale)?
        };
        let row: Value = serde_json::from_str(&original).map_err(|_| Error::Incompatible)?;
        let generation = &row["energy"]["generation"];
        if row["answer"] != answer
            || !matches!(
                generation["stop"].as_str(),
                Some("calls" | "budget" | "manual" | "context" | "time" | "interrupted" | "repeat")
            )
            || row.get("execution").is_some_and(|e| e["mode"] != "chat")
            || generation["calls"].as_array().is_none_or(|v| v.is_empty())
        {
            return Err(Error::Stale.into());
        }
        let question = row["question"]
            .as_str()
            .ok_or(Error::Incompatible)?
            .to_owned();
        let model = row["model"].as_str().ok_or(Error::Incompatible)?.to_owned();
        let plan = Send {
            #[cfg(feature = "web-host")]
            assistant: false,
            prepared_meter: None,
            file: None,
            budget,
            id: id.clone(),
            branch: branch.clone(),
            path: path.clone(),
            question: question.clone(),
            model: model.clone(),
            reply_length,
            power,
            project: None,
            identity: None,
            reply_thinking: false,
            auto_continue: Some(false),
            allow_multiple: false,
        }
        .plan()?;
        let Snapshot::Composed {
            mut prepared,
            selection: Selection::Selected { start, .. },
            ..
        } = self.reader.snapshot(Query::Compose {
            id: id.clone(),
            branch: branch.clone(),
            question: question.clone(),
            recall: false,
            expected: Some(path.clone()),
        })?
        else {
            return Err(Error::Stale.into());
        };
        // Keep the original question with any fork quote. Remove the full
        // assistant answer and the placeholder user message before fitting.
        if prepared.messages.len() < 3 {
            return Err(Error::Stale.into());
        }
        prepared.messages.pop();
        if prepared.messages.pop().is_none_or(|m| m.content != answer) {
            return Err(Error::Stale.into());
        }
        identity.claim(self, &id, &branch)?;
        let mut output = Output {
            text: answer,
            units,
            ..Output::default()
        };
        let meter = telemetry::Meter::start();
        run(
            Input {
                pin: self.pin(),
                multiple: false,
                budget,
                checkpoint: None,
                history: Some(memory::Source {
                    reader: self.reader.clone(),
                    id: id.clone(),
                    branch: branch.clone(),
                    path: path.clone(),
                    question,
                }),
                schema: None,
                model,
                context: *prepared,
                start,
                plan,
                auto_continue: false,
            },
            &mut output,
            &mut |event| meter.report(power, emit, event),
        )?;
        if !output.complete || output.units <= units {
            return Err(crate::local_http::Error::Generation.into());
        }
        let text = std::mem::take(&mut output.text);
        let mut energy = accumulate(row["energy"].clone(), output, meter.finish())?;
        energy["mode"] = json!(power);
        let pending = self.writer.begin()?;
        let db = pending.journal();
        if !prompt::matches_path(db,&id,&branch,&path)? || db.execute(
            "UPDATE turns SET data=json_set(json_remove(data,'$.ideas'),'$.answer',?1,'$.energy',json(?2))
             WHERE chat=?3 AND branch=?4 AND id=?5 AND data=?6",
            params![text,energy.to_string(),id,branch,turn,original])? != 1
        { return Err(Error::Stale.into()) }
        let summary = compact::refresh(db, &id)?;
        db.execute(
            "UPDATE chats SET updated=?,summary=? WHERE id=?",
            params![now()?, summary, id],
        )?;
        let receipt = identity.confirm(db, &id, &branch, turn)?;
        journal::apply(db, receipt)?;
        pending.finish()?;
        Ok(json!({"id":id,"branch":branch,"turn":turn,"energy":energy}))
    }
}
