//! Desktop model controls. The web transport accepts stable catalog IDs,
//! never executable names, arbitrary arguments, process IDs or endpoints.
mod launch;
mod process;
mod settings;

use super::{Error, Failure, Host, uuid};
use crate::local_http::{
    self, catalog,
    memory::{Decision, Engine, Manager, Purpose, Refusal, Release, Status},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

#[derive(Clone, Default)]
pub(super) struct Models(Arc<Mutex<Option<launch::ChildServer>>>, Arc<AtomicBool>);

impl Models {
    pub(super) fn stop(&self) {
        self.1.store(true, Ordering::Release);
        if let Ok(mut child) = self.0.lock() {
            child.take();
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "route", content = "data", deny_unknown_fields)]
enum Request {
    #[serde(rename = "/release")]
    Release {
        id: String,
        key: String,
        confirm: bool,
    },
    #[serde(rename = "/load")]
    Load {
        id: String,
        #[serde(default, rename = "allowMultiple")]
        multiple: bool,
    },
    #[serde(rename = "/start")]
    Start {
        #[serde(default, rename = "allowMultiple")]
        multiple: bool,
    },
}

impl Host {
    pub(super) fn model_choices(&self, mut ready: Vec<catalog::Model>) -> Value {
        self.models.bind_file(&mut ready);
        match self.model_library(None) {
            Ok(library) => library.choices(ready),
            Err(_) => json!(ready),
        }
    }

    pub(super) fn model_memory(&self) -> Result<Value, Failure> {
        if self.terminal {
            let state = Manager::local()?.snapshot(None);
            return Ok(
                json!({"rows":state.rows.iter().map(|r|json!({"id":r.id})).collect::<Vec<_>>()}),
            );
        }
        self.desktop_memory()
    }

    pub(super) fn desktop_memory(&self) -> Result<Value, Failure> {
        self.models
            .memory(|| self.reader.model_busy.load(Ordering::Acquire))
    }
}

impl Models {
    pub(super) fn memory(&self, busy: impl FnOnce() -> bool) -> Result<Value, Failure> {
        let observations = self.observations();
        let state = Manager::local()?.snapshot(observations.as_deref());
        let mut result = json!(&state);
        result["total"] = json!(process::total());
        // A read-only probe must never compete for the inference slot.
        result["busy"] = json!(busy());
        for (i, row) in state.rows.iter().enumerate() {
            let (engine, basis) = match row.engine {
                Engine::Ollama => ("Ollama", "Ollama"),
                Engine::Llama => ("llama.cpp · 8080", "RSS"),
                Engine::Starting => ("llama.cpp · запуск", "RSS"),
                Engine::Other => ("llama.cpp", "RSS"),
            };
            let item = &mut result["rows"][i];
            if let Some(model_id) = &row.catalog_id {
                item["modelId"] = json!(model_id);
            }
            item["engine"] = json!(engine);
            item["basis"] = json!(basis);
            if let Some(reason) = row.reason {
                item["reason"] = json!(match reason {
                    Refusal::Busy => "Модель занята. Дождитесь окончания работы.",
                    _ =>
                        "Не удалось подтвердить безопасную остановку. Используйте окно запуска модели.",
                });
            }
        }
        Ok(result)
    }
}

impl Host {
    pub(super) fn control_model(
        &self,
        frame: &[u8],
        connected: impl Fn() -> bool,
    ) -> Result<Value, Failure> {
        let request: Request = serde_json::from_slice(frame).map_err(|_| Error::Invalid)?;
        let _slot = self.acquire_slot()?;
        let manager = Manager::local()?;
        let (id, multiple) = match request {
            Request::Release {
                id,
                key,
                confirm: true,
            } => {
                let observed = self.models.observations();
                if !connected() {
                    return Err(Failure::Disconnected);
                }
                match manager
                    .release(&id, &key, observed.as_deref())
                    .map_err(|_| Failure::Busy)?
                {
                    Release::Released => (),
                    Release::StopLlama { identity } => {
                        self.models.stop_checked(&identity)?;
                    }
                }
                return Ok(json!({"released":true}));
            }
            Request::Load { id, multiple } => (Some(id), multiple),
            Request::Start { multiple } => (None, multiple),
            _ => return Err(Error::Invalid.into()),
        };
        let library = self.model_library(None)?;
        let command = library.command(id.as_deref())?;
        let state = manager.snapshot(process::inspect().as_deref());
        if state.llama != Status::Offline
            || state.ollama == Status::Unknown
            || state.admit("llama", Purpose::Load, multiple) != Decision::Allow
        {
            return Err(Failure::AnotherModel);
        }
        let model = self.models.launch(command, || {
            !self.models.1.load(Ordering::Acquire) && connected()
        })?;
        Ok(json!({"model":model}))
    }
}
