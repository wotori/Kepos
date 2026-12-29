//! Narrow capability for one invitation. No owner requests, writable host,
//! tools, file paths, telemetry, stored prompts or history reach the guest.
use super::super::models::Models;
use super::*;
use std::sync::Arc;

pub struct GuestModel {
    model: String,
    pin: Pin,
    slot: Box<dyn Fn() -> Result<ModelSlot, Failure> + std::marker::Send + Sync>,
    selected: Box<dyn Fn() -> Result<(), Failure> + std::marker::Send + Sync>,
}

fn ready(models: &Models, model: &str) -> Result<Option<String>, Failure> {
    let processes = models.observations();
    let state = Manager::local()?.snapshot(processes.as_deref());
    if model.starts_with("ollama:") {
        if state.ollama == Status::Online
            && (state.rows.iter().any(|r| r.id == model)
                || (state.rows.is_empty() && state.processes && state.llama == Status::Offline))
        {
            return Ok(None);
        }
    } else if model == "llama" || model.starts_with("llama:") {
        return state
            .rows
            .iter()
            .find(|r| r.id == "llama")
            .map(|r| Some(r.key.clone()))
            .ok_or(Failure::AnotherModel);
    }
    Err(Failure::AnotherModel)
}

impl GuestModel {
    pub(in crate::store::native) fn bind(host: &Host, model: String) -> Result<Self, Failure> {
        let _slot = host.try_slot()?;
        let initial = ready(&host.models, &model)?;
        let session = Session::open_selected(&model, false)?;
        let identity = session.identity();
        let pin = Arc::new(std::sync::OnceLock::from((
            identity.model.clone(),
            identity.digest.clone(),
        )));
        let profile = host.reader.clone();
        let models = host.models.clone();
        let id = model.clone();
        Ok(Self {
            model,
            pin: Pin::Local(pin),
            slot: Box::new(move || try_slot(&profile)),
            selected: Box::new(move || {
                if ready(&models, &id)? == initial {
                    Ok(())
                } else {
                    Err(Failure::AnotherModel)
                }
            }),
        })
    }
    pub fn label(&self) -> String {
        self.model
            .strip_prefix("ollama:")
            .map_or("llama.cpp".into(), |name| format!("Ollama · {name}"))
    }
    pub fn ceiling(&self) -> u64 {
        if self.model.starts_with("ollama:") {
            2048
        } else {
            3000
        }
    }

    pub fn answer(
        &self,
        turns: &[Value],
        question: &str,
        length: Value,
        mut text: impl FnMut(&str) -> bool,
    ) -> Result<String, Failure> {
        let question = question.trim();
        if question.is_empty() || question.encode_utf16().count() > 4000 {
            return Err(Error::Invalid.into());
        }
        let (mut input, _) = temporary::prepare(
            json!({"model":self.model,"turns":turns,"question":question,"replyLength":length,
            "budget":{"maxTokens":self.ceiling(),"maxSeconds":180}}),
        )?;
        input.pin = self.pin.clone();
        let _slot = (self.slot)()?;
        (self.selected)()?;
        let mut output = Output::default();
        infer(input, &mut output, &mut |event| {
            text(event["text"].as_str().unwrap_or_default())
        })?;
        if !output.complete || output.text.trim().is_empty() {
            return Err(Failure::EmptyBudget);
        }
        Ok(output.text)
    }
}
