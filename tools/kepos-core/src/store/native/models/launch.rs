use super::{Error, Failure, Models, catalog, local_http, process, settings::Library};
use crate::local_http::memory::Process;
use std::{
    fs,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) struct ChildServer(Child, Option<(String, String)>);

impl Drop for ChildServer {
    fn drop(&mut self) {
        if matches!(self.0.try_wait(), Ok(None)) {
            if let Some(pid) = rustix::process::Pid::from_raw(self.0.id() as i32) {
                let _ = rustix::process::kill_process(pid, rustix::process::Signal::TERM);
            }
            for _ in 0..40 {
                if !matches!(self.0.try_wait(), Ok(None)) {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

pub(super) struct Launch {
    command: Command,
    expected: Option<(String, String, String)>,
    custom: bool,
}

impl Library {
    pub(super) fn command(&self, id: Option<&str>) -> Result<Launch, Failure> {
        let preset = self
            .preset
            .as_ref()
            .filter(|p| id.is_none() || p.file.as_deref() == id);
        let selected = match id.or_else(|| preset.and_then(|p| p.file.as_deref())) {
            Some(id) => Some(
                self.scan
                    .models
                    .iter()
                    .find(|f| f.id == id)
                    .ok_or(Error::Invalid)?,
            ),
            None => None,
        };
        let mut command = if let Some(preset) = preset {
            if preset.zsh {
                let mut cmd = Command::new("/bin/zsh");
                cmd.arg("-f").arg(&preset.path);
                cmd
            } else {
                Command::new(&preset.path)
            }
        } else {
            let file = selected.ok_or(Error::Invalid)?;
            if !fs::symlink_metadata(&file.path).is_ok_and(|s| s.is_file()) {
                return Err(Error::Invalid.into());
            }
            let lite =
                cfg!(target_os = "linux") && std::env::var("KEPOS_LITE").as_deref() == Ok("1");
            let mut candidates = if cfg!(target_os = "macos") {
                vec![
                    "/opt/homebrew/bin/llama-server".into(),
                    "/usr/local/bin/llama-server".into(),
                ]
            } else {
                vec![
                    self.home.join(".local/bin/llama-server"),
                    "/usr/local/bin/llama-server".into(),
                    "/usr/bin/llama-server".into(),
                ]
            };
            if cfg!(target_os = "linux") {
                let bundled = self
                    .home
                    .join(".local/share/kepos/llama-b13735/llama-server");
                candidates.insert(if lite { 0 } else { candidates.len() }, bundled);
            }
            let binary = candidates
                .iter()
                .find(|p| p.is_file())
                .ok_or(local_http::Error::NotInstalled)?;
            let mut cmd = Command::new(binary);
            cmd.args([
                "--offline",
                "--no-webui",
                "--no-agent",
                "--host",
                "127.0.0.1",
                "--port",
                "8080",
                "--cors-origins",
                "localhost",
                "--parallel",
                "1",
            ]);
            if lite {
                cmd.args([
                    "--ctx-size",
                    "2048",
                    "--threads",
                    "2",
                    "--threads-batch",
                    "2",
                    "--gpu-layers",
                    "0",
                    "--batch-size",
                    "128",
                    "--ubatch-size",
                    "64",
                    "--no-warmup",
                ]);
            } else {
                cmd.args(["--ctx-size", "8192"]);
            }
            let label = file
                .name
                .chars()
                .take(125)
                .map(|c| if c == ',' || c.is_control() { '_' } else { c })
                .collect::<String>();
            cmd.arg("--alias")
                .arg(format!("kepos-{}-{label}", file.id))
                .arg("--model")
                .arg(&file.path);
            cmd
        };
        command
            .env_clear()
            .env(
                "PATH",
                "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            )
            .env("HOME", &self.home)
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok(Launch {
            command,
            custom: preset.is_some(),
            expected: selected.map(|f| (f.id.clone(), f.path.clone(), f.name.clone())),
        })
    }
}

impl Launch {
    fn verify(&self, raw: &str) -> Result<catalog::Model, Failure> {
        let mut model = catalog::llama_descriptor(raw);
        if let Some((id, path, name)) = &self.expected {
            let matched = if self.custom {
                raw == name
                    || raw == path
                    || (!raw.contains('/') && Path::new(path).file_name() == Some(raw.as_ref()))
            } else {
                model.file.as_ref() == Some(id)
            };
            if !matched {
                return Err(local_http::Error::ModelChanged.into());
            }
            model.file = Some(id.clone());
        }
        Ok(model)
    }
}

impl Models {
    /// Two GGUFs may have identical display names. Only associate a custom
    /// preset with the exact server that returned its launch receipt.
    pub(super) fn bind_file(&self, ready: &mut [catalog::Model]) {
        if let Ok(mut guard) = self.0.try_lock()
            && let Some(server) = guard.as_mut()
            && let Some((id, file)) = &server.1
            && let Some(model) = ready.iter_mut().find(|m| &m.id == id && m.file.is_none())
            && matches!(server.0.try_wait(), Ok(None))
            && process::owned(server.0.id()).is_some()
        {
            model.file = Some(file.clone());
        }
    }

    pub(in crate::store::native) fn observations(&self) -> Option<Vec<Process>> {
        let mut rows = process::inspect()?;
        if let Ok(mut guard) = self.0.try_lock()
            && let Some(server) = guard.as_mut()
        {
            if matches!(server.0.try_wait(), Ok(None)) {
                if let Some(live) = process::owned(server.0.id())
                    && let Some(row) = rows
                        .iter_mut()
                        .find(|r| r.listener && r.identity == live.identity)
                {
                    row.trusted = true
                }
            } else {
                guard.take();
            }
        }
        Some(rows)
    }

    pub(super) fn stop_checked(&self, identity: &str) -> Result<(), Failure> {
        let mut guard = self.0.lock().map_err(|_| Failure::Busy)?;
        let server = guard.as_mut().ok_or(Failure::Busy)?;
        if !matches!(server.0.try_wait(), Ok(None))
            || process::owned(server.0.id()).is_none_or(|p| p.identity != identity)
        {
            return Err(Failure::Busy);
        }
        guard.take();
        Ok(())
    }

    pub(super) fn launch(
        &self,
        mut plan: Launch,
        connected: impl Fn() -> bool,
    ) -> Result<catalog::Model, Failure> {
        let mut guard = self.0.lock().map_err(|_| Failure::Busy)?;
        if guard
            .as_mut()
            .is_some_and(|s| !matches!(s.0.try_wait(), Ok(Some(_))))
        {
            return Err(Failure::Busy);
        }
        guard.take();
        if !connected() {
            return Err(Failure::Disconnected);
        }
        let mut child = ChildServer(
            plan.command
                .spawn()
                .map_err(|_| local_http::Error::NotInstalled)?,
            None,
        );
        let deadline = Instant::now() + Duration::from_secs(180);
        while Instant::now() < deadline {
            if !connected() {
                return Err(Failure::Disconnected);
            }
            if !matches!(child.0.try_wait(), Ok(None)) {
                return Err(local_http::Error::NotInstalled.into());
            }
            if let Some(raw) = catalog::active_llama() {
                let model = plan.verify(&raw)?;
                if process::owned(child.0.id()).is_none() || !matches!(child.0.try_wait(), Ok(None))
                {
                    return Err(local_http::Error::ModelChanged.into());
                }
                if !connected() {
                    return Err(Failure::Disconnected);
                }
                child.1 = model.file.clone().map(|file| (model.id.clone(), file));
                *guard = Some(child);
                return Ok(model);
            }
            thread::sleep(Duration::from_millis(350));
        }
        Err(local_http::Error::Interrupted.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::native::tests::fixture;
    use serde_json::json;

    #[test]
    fn checked_owner_preset_retains_adapter_and_never_uses_a_display_name_as_identity() {
        fixture(|host| {
            let dir = &host.reader.directory;
            let path = dir.join("Qwen split-00001-of-00002.gguf");
            let name = path.file_name().unwrap().to_str().unwrap();
            fs::write(&path, b"GGUF").unwrap();
            let scan = catalog::scan(vec![dir.to_str().unwrap().into()]).unwrap();
            let id = scan.models[0].id.clone();
            let library = Library {
                home: dir.clone(),
                scan,
                preset: Some(super::super::settings::Preset {
                    path: dir.join("a b/start.command"),
                    zsh: true,
                    file: Some(id.clone()),
                    lora: true,
                    label: "llama.cpp".into(),
                }),
            };
            let external = catalog::llama_descriptor("Qwen split");
            let list = library.choices(vec![external]);
            assert_eq!(list[1]["load"], id);
            assert_eq!(list[1]["name"], "GGUF · Qwen split + LoRA");
            assert!(list[0].get("file").is_none());
            let command = library.command(Some(&id)).unwrap();
            assert_eq!(command.command.get_program(), "/bin/zsh");
            assert_eq!(command.command.get_args().len(), 2);
            assert_eq!(command.command.get_args().next().unwrap(), "-f");
            assert_eq!(command.verify(name).unwrap().file.as_ref(), Some(&id));
            assert!(command.verify("wrong.gguf").is_err());
            assert!(command.verify(&format!("/other/{name}")).is_err());
            assert!(library.command(Some("other")).is_err());
            assert!(
                host.request(br#"{"route":"/settings","data":{}}"#, |_| true)
                    .is_err()
            );
            let data = json!({"model":"ollama:test","path":[],"question":"x","allowMultiple":true});
            assert_eq!(
                host.request(
                    json!({"route":"/send","data":data}).to_string().as_bytes(),
                    |_| true
                ),
                Err(Error::Invalid.into())
            );
        })
    }

    #[test]
    fn provider_exit_or_disconnect_does_not_leave_an_owned_model() {
        let models = Models::default();
        let failed = || Launch {
            command: Command::new("/usr/bin/false"),
            custom: false,
            expected: None,
        };
        assert!(matches!(
            models.launch(failed(), || false),
            Err(Failure::Disconnected)
        ));
        assert!(models.launch(failed(), || true).is_err());
        assert!(models.0.lock().unwrap().is_none());
        assert!(models.stop_checked("unowned").is_err());
    }
}
