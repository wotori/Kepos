//! Adapt one trusted external GPU to the same window and continuation loop
//! as local Ollama. A failed device call is terminal. There is deliberately
//! no local model fallback for remote requests.
use super::super::relay::Peer;
use super::{Failure, Input, Output, Reason, Thinking, continuation, local_http, window};
use crate::{inference, provider::Provider};
use serde_json::{Value, json};

pub(super) fn infer(
    peer: Peer,
    mut input: Input,
    output: &mut Output,
    emit: &mut dyn FnMut(Value) -> bool,
) -> Result<(), Failure> {
    let device = &peer.device;
    if !device.allows(&input.model) || input.multiple {
        return Err(Failure::Forbidden);
    }
    let selected = input.model.clone();
    let capacity = device
        .context_size
        .min(input.budget.context_tokens.unwrap_or(u64::MAX));
    let schema = input.schema.clone();
    let preview = input.plan.thinking == Thinking::Quiet;
    let threads = input.plan.threads;
    let images = input
        .context
        .messages
        .last_mut()
        .and_then(|m| m.images.take());
    if images.is_some() && !device.attachments {
        return Err(Failure::Forbidden);
    }
    let reserve = images
        .as_ref()
        .map_or(0, |frames| frames.len() as u64 * 1024);
    continuation::run(
        input,
        output,
        emit,
        capacity,
        true,
        |messages| Some(window::estimate(messages) + reserve),
        |mut window, deadline, finalize, part, write| {
            if let Some(images) = &images {
                window.messages.last_mut().ok_or(Failure::Forbidden)?.images = Some(images.clone());
            }
            let inference::Response::InferenceReady {
                limit,
                thinking,
                threads,
                ..
            } = inference::configure(inference::Settings {
                provider: Provider::Ollama,
                capacity,
                limit: window.limit,
                structured: schema.is_some(),
                preview: preview && !finalize,
                supported: true,
                threads,
            })
            .ok_or(local_http::Error::Context)?;
            let mut failed = None;
            let response = peer.provider.call(
                json!({"op":"generate","model":selected,"messages":window.messages,
                "maxTokens":limit,"think":thinking,"threads":threads,"schema":schema}),
                deadline,
                &mut |chunk| {
                    if let Err(e) = part.push(chunk, write) {
                        failed = Some(e);
                        return false;
                    }
                    true
                },
            );
            if let Some(e) = failed {
                return Err(e);
            }
            let result = response?;
            let reason = match result["reason"].as_str() {
                Some("length") => Reason::Length,
                Some("stop") | None if !part.text.trim().is_empty() => Reason::Stop,
                _ => return Err(local_http::Error::Generation.into()),
            };
            part.tokens = result["tokens"].as_u64();
            part.prompt = result["promptTokens"].as_u64();
            part.reason = Some(reason);
            part.complete = true;
            Ok(())
        },
    )
}
