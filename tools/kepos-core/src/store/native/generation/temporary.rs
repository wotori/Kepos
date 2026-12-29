//! A temporary request has no chat identity. Only the explicit save command
//! can turn its browser-held text into a new root conversation.
use super::*;
use chat::{Message, Role};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    question: String,
    answer: String,
}

fn validate(question: &str, answer: &str) -> Result<(), Error> {
    if question.trim().is_empty()
        || question.encode_utf16().count() > 8000
        || answer.encode_utf16().count() > 64000
    {
        return Err(Error::Invalid);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
enum Save {
    #[serde(rename = "saveTemporary")]
    Temporary { turns: Vec<Completed> },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Completed {
    question: String,
    answer: String,
    model: String,
    energy: Option<Value>,
}

fn meter(data: Value) -> Result<Value, Error> {
    let mode: Power = serde_json::from_value(data["mode"].clone()).map_err(|_| Error::Invalid)?;
    let seconds = data["seconds"]
        .as_f64()
        .filter(|n| *n >= 0.)
        .ok_or(Error::Invalid)?;
    let samples = data["samples"]
        .as_u64()
        .filter(|n| *n < (1 << 53))
        .ok_or(Error::Invalid)?;
    let mut out = json!({"mode":mode,"seconds":seconds,"samples":samples});
    if matches!(
        data["source"].as_str(),
        Some("battery" | "system" | "package")
    ) {
        out["source"] = data["source"].clone();
    }
    for key in [
        "wh",
        "watts",
        "batteryPct",
        "tokens",
        "cpuPct",
        "tempC",
        "threads",
    ] {
        if data[key].as_f64().is_some_and(|n| n >= 0.) {
            out[key] = data[key].clone();
        }
    }
    Ok(out)
}

impl Host {
    pub(in crate::store::native) fn temporary(
        &self,
        mut data: Value,
        emit: &mut dyn FnMut(Value) -> bool,
        run: impl FnOnce(Input, &mut Output, &mut dyn FnMut(Value) -> bool) -> Result<(), Failure>,
    ) -> Result<Value, Failure> {
        let map = data.as_object_mut().ok_or(Error::Invalid)?;
        if map
            .keys()
            .any(|k| matches!(k.as_str(), "path" | "branch" | "id" | "project"))
        {
            return Err(Error::Invalid.into());
        }
        let turns: Vec<Pair> = serde_json::from_value(map.remove("turns").ok_or(Error::Invalid)?)
            .map_err(|_| Error::Invalid)?;
        if turns.len() > 12 {
            return Err(Error::Invalid.into());
        }
        map.insert("path".into(), json!([]));
        let request: Send = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let plan = request.plan()?;
        let mut messages = Vec::with_capacity(turns.len() * 2 + 1);
        for Pair { question, answer } in turns {
            validate(&question, &answer)?;
            messages.push(Message {
                role: Role::User,
                content: question,
                images: None,
            });
            messages.push(Message {
                role: Role::Assistant,
                content: answer,
                images: None,
            });
        }
        messages.push(Message {
            role: Role::User,
            content: request.question,
            images: None,
        });
        let _slot = self.acquire_slot()?;
        let meter = Meter::start();
        let mut output = Output::default();
        run(
            Input {
                pin: Default::default(),
                multiple: request.allow_multiple,
                budget: request.budget,
                checkpoint: None,
                history: None,
                schema: None,
                model: request.model,
                context: Prepared {
                    messages,
                    memory: None,
                },
                start: 0,
                plan,
                auto_continue: request.auto_continue.unwrap_or(true),
            },
            &mut output,
            &mut |event| meter.report(request.power, emit, event),
        )?;
        if !output.complete {
            return Err(local_http::Error::Interrupted.into());
        }
        Ok(json!({"id":"temporary","energy":output.energy(request.power,meter.finish())}))
    }

    pub(in crate::store::native) fn save_temporary(
        &self,
        raw: &str,
    ) -> Result<Option<Value>, Failure> {
        let Ok(Save::Temporary { turns }) = serde_json::from_str(raw) else {
            return Ok(None);
        };
        if turns.is_empty() {
            return Err(Error::Invalid.into());
        }
        if turns.len() > 200 {
            return Err(Error::Limit.into());
        }
        let mut rows = Vec::with_capacity(turns.len());
        for Completed {
            question,
            answer,
            model,
            energy,
        } in turns
        {
            validate(&question, &answer)?;
            if model.trim().is_empty() || model.encode_utf16().count() > 170 {
                return Err(Error::Invalid.into());
            }
            let mut row = json!({"id":uuid()?,"branch":"root","question":question,"answer":answer,"model":model});
            if let Some(data) = energy {
                row["energy"] = meter(data)?
            }
            rows.push(row);
        }
        let id = uuid()?;
        let updated = now()?;
        let doc = json!({"id":id,"createdAt":updated,"branches":[],"notes":[],"turns":rows});
        self.writer.begin()?.commit(
            Some(Change::Document {
                data: doc.to_string(),
                insert: true,
                updated,
            }),
            None,
        )?;
        Ok(Some(json!({"id":id,"branch":"root"})))
    }
}
