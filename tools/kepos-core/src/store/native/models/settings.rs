//! Desktop configuration lives beside the legacy profile. Only this
//! fixed settings file and the launcher's own preset are read here.
//! Folder names never become commands or executable search paths.
use super::{Error, Failure, Host, uuid};
use crate::local_http::catalog::{self, Scan};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

fn small_file(path: &Path) -> Option<String> {
    let file = File::options()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .ok()?;
    let st = file.metadata().ok()?;
    if !st.is_file()
        || st.uid() != rustix::process::getuid().as_raw()
        || st.mode() & 0o022 != 0
        || st.len() > 65536
    {
        return None;
    }
    let mut s = String::new();
    file.take(65537).read_to_string(&mut s).ok()?;
    (s.len() <= 65536).then_some(s)
}

fn normalize(home: &Path, roots: Vec<String>) -> Result<Vec<String>, Failure> {
    if roots.len() > 16 {
        return Err(Error::Invalid.into());
    }
    let mut out = vec![];
    for raw in roots {
        let path = match raw.strip_prefix("~/") {
            Some(part) => home.join(part.trim_start_matches('/')),
            None => PathBuf::from(raw),
        };
        if !path.is_absolute()
            || path.parent().is_none()
            || path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
        {
            return Err(Error::Invalid.into());
        }
        let clean = path
            .components()
            .collect::<PathBuf>()
            .to_str()
            .ok_or(Error::Invalid)?
            .to_string();
        if clean.chars().any(|c| c.is_control()) || clean.encode_utf16().count() > 1024 {
            return Err(Error::Invalid.into());
        }
        if !out.contains(&clean) {
            out.push(clean)
        }
    }
    Ok(out)
}

fn defaults(home: &Path) -> Vec<String> {
    let mut paths = vec!["~/Documents/models".to_owned()];
    if let Ok(p) = std::env::var("LLAMA_CACHE")
        && Path::new(&p).is_absolute()
        && normalize(home, vec![p.clone()]).is_ok()
    {
        paths.push(p)
    }
    paths.extend([
        "~/Library/Caches/llama.cpp".into(),
        "~/.cache/llama.cpp".into(),
    ]);
    if cfg!(target_os = "linux") {
        paths.push("~/.local/share/kepos/models".into())
    }
    normalize(home, paths).unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    roots: Option<Vec<String>>,
}

pub(super) struct Preset {
    pub path: PathBuf,
    pub zsh: bool,
    pub file: Option<String>,
    pub lora: bool,
    pub label: String,
}

// Display only. A model may consist of symlinked shards deliberately skipped
// by the scanner. Never resolve a path or grant a file ID from script text.
fn preset_label(source: &str) -> Option<String> {
    static MODEL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?:^|\s)(?:-m|--model)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))"#)
            .unwrap()
    });
    let mut args = source
        .lines()
        .flat_map(|line| MODEL.captures_iter(line.split('#').next().unwrap_or_default()));
    let arg = args.next()?;
    if args.next().is_some() {
        return None;
    }
    let path = arg.iter().skip(1).flatten().next()?.as_str();
    let name = Path::new(path).file_name()?.to_str()?;
    if !name.to_ascii_lowercase().ends_with(".gguf")
        || name.len() <= 5
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || " ._+()-".contains(c))
    {
        return None;
    }
    Some(catalog::llama_descriptor(name).name)
}

impl Preset {
    fn read(path: PathBuf, scan: &Scan) -> Option<Self> {
        if !path.is_absolute() {
            return None;
        }
        let source = small_file(&path)?;
        let mut matches = scan.models.iter().filter(|file| {
            let Some(name) = Path::new(&file.path).file_name().and_then(|s| s.to_str()) else {
                return false;
            };
            source.match_indices(name).any(|(i, _)| {
                let delimiter = |c: char| c.is_whitespace() || matches!(c, '/' | '=' | '"' | '\'');
                source[..i].chars().next_back().is_none_or(delimiter)
                    && source[i + name.len()..]
                        .chars()
                        .next()
                        .is_none_or(delimiter)
            })
        });
        let file = matches
            .next()
            .map(|m| m.id.clone())
            .filter(|_| matches.next().is_none());
        Some(Self {
            path,
            zsh: source.starts_with("#!/bin/zsh"),
            file,
            lora: source.contains("--lora"),
            label: preset_label(&source).unwrap_or_else(|| "llama.cpp".into()),
        })
    }
}

pub(super) struct Library {
    pub home: PathBuf,
    pub scan: Scan,
    pub preset: Option<Preset>,
}

impl Host {
    pub(super) fn model_library(&self, roots: Option<Vec<String>>) -> Result<Library, Failure> {
        self.reader.check()?;
        let home = std::env::home_dir()
            .filter(|p| p.is_absolute())
            .ok_or(Error::Unavailable)?;
        let dir = &self.reader.directory;
        let config = dir.join("folders.json");
        let save = roots.is_some();
        let roots = match roots {
            Some(roots) => normalize(&home, roots)?,
            None => small_file(&config)
                .and_then(|s| serde_json::from_str(&s).ok())
                .and_then(|r| normalize(&home, r).ok())
                .unwrap_or_else(|| defaults(&home)),
        };
        let scan = catalog::scan(roots).map_err(|_| Error::Invalid)?;
        if save {
            let raw = serde_json::to_vec(&scan.roots).map_err(|_| Error::Invalid)?;
            if raw.len() > 65536 {
                return Err(Error::Limit.into());
            }
            let tmp = dir.join(format!(".{}.tmp", uuid()?));
            let mut file = File::options()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|_| Error::Unavailable)?;
            if file
                .write_all(&raw)
                .and_then(|_| file.sync_all())
                .and_then(|_| fs::rename(&tmp, config))
                .is_err()
            {
                let _ = fs::remove_file(tmp);
                return Err(Error::Unavailable.into());
            }
        }
        let path = std::env::var_os("QWEN_START_COMMAND")
            .map(PathBuf::from)
            .unwrap_or_else(|| dir.parent().unwrap().join("start.command"));
        let preset = Preset::read(path, &scan);
        Ok(Library { home, scan, preset })
    }

    pub(in crate::store::native) fn settings(&self, data: Value) -> Result<Value, Failure> {
        let Settings { roots } = serde_json::from_value(data).map_err(|_| Error::Invalid)?;
        let Library { home, scan, .. } = self.model_library(roots)?;
        let mut result = json!(scan);
        result["defaults"] = json!(defaults(&home));
        result["ollama"] = json!(
            std::env::var_os("OLLAMA_MODELS")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".ollama/models"))
        );
        Ok(result)
    }
}

impl Library {
    pub(super) fn choices(&self, ready: Vec<catalog::Model>) -> Value {
        let configured = self.preset.as_ref().and_then(|p| p.file.as_ref());
        let active = ready.iter().find(|m| m.id.starts_with("llama:"));
        let mut list = ready.iter().map(|m| json!(m)).collect::<Vec<_>>();
        for file in &self.scan.models {
            if active.and_then(|m| m.file.as_ref()) == Some(&file.id) {
                continue;
            }
            let suffix =
                if configured == Some(&file.id) && self.preset.as_ref().is_some_and(|p| p.lora) {
                    " + LoRA"
                } else {
                    ""
                };
            list.push(json!({"id":format!("gguf:{}",file.id),"load":file.id,"name":format!("GGUF · {}{}",file.name,suffix)}));
        }
        if let Some(preset) = &self.preset
            && configured.is_none()
            && active.is_none()
        {
            let suffix = if preset.lora { " + LoRA" } else { "" };
            list.push(json!({"id":"launcher","load":"launcher","name":format!("{}{suffix}", preset.label)}))
        }
        Value::Array(list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::native::tests::fixture;

    #[test]
    fn launcher_names_split_weights_without_following_links_or_starting_the_server() {
        fixture(|host| {
            let dir = &host.reader.directory;
            let file = "Qwen4-35B-IQ4_XS-00001-of-00002.gguf";
            std::os::unix::fs::symlink(dir.join("blob"), dir.join(file)).unwrap();
            let script = dir.join("start.command");
            fs::write(
                &script,
                format!(
                    "#!/bin/zsh\nexec llama-server \\\n -m {file} \\\n --lora Repair-LoRA.gguf\n"
                ),
            )
            .unwrap();
            let scan = catalog::scan(vec![dir.to_str().unwrap().into()]).unwrap();
            assert!(scan.models.is_empty());
            let preset = Preset::read(script, &scan).unwrap();
            assert!(preset.file.is_none());
            let library = Library {
                home: dir.clone(),
                scan,
                preset: Some(preset),
            };
            assert_eq!(
                library.choices(vec![]),
                json!([{
                    "id":"launcher", "load":"launcher", "name":"llama.cpp · Qwen4-35B-IQ4_XS + LoRA"
                }])
            );
            let active = catalog::llama_descriptor(file);
            assert_eq!(library.choices(vec![active]).as_array().unwrap().len(), 1);
        });
    }

    #[test]
    fn launcher_label_only_exposes_an_unambiguous_static_basename() {
        assert_eq!(
            preset_label(r#"exec llama-server --model="$HOME/private/Model A.gguf""#).as_deref(),
            Some("llama.cpp · Model A")
        );
        for source in [
            "# -m old.gguf",
            "-m $MODEL.gguf",
            "-m a.gguf --model b.gguf",
            "--lora adapter.gguf",
        ] {
            assert!(preset_label(source).is_none());
        }
    }
}
