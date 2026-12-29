//! Owner startup configuration. Freeze a bounded regular file once before
//! accepting work. Clients and model output cannot select a reader pack.
use crate::skills::readers::{MAX_BYTES, ReaderPack};
use regex::Regex;
use rustix::fs::{Mode, OFlags, open};
use std::{
    fs::File,
    io::{self, Read},
    os::unix::fs::MetadataExt,
    path::Path,
    sync::{Arc, LazyLock},
};

#[derive(Clone, Default)]
pub(in crate::store::native) struct EditorConfig {
    pub pack: Arc<ReaderPack>,
    pub ids: Vec<String>,
    pub review: Option<&'static str>,
}
impl EditorConfig {
    pub(in crate::store::native) fn local() -> io::Result<Self> {
        let mut config = match std::env::var_os("KEPOS_EDITOR_PACK").filter(|v| !v.is_empty()) {
            None => Ok(Self::default()),
            Some(path) => Self::load(Path::new(&path))
                .map_err(|_| io::Error::other("Проверьте формат и права KEPOS_EDITOR_PACK.")),
        }?;
        config.review = match std::env::var_os("KEPOS_EDIT_REVIEW")
            .as_deref()
            .map(|s| s.to_str())
        {
            None | Some(Some("")) => None,
            Some(Some("serial")) => Some("serial"),
            Some(Some("parallel")) => Some("parallel"),
            _ => {
                return Err(io::Error::other(
                    "KEPOS_EDIT_REVIEW допускает serial или parallel.",
                ));
            }
        };
        Ok(config)
    }
    pub(in crate::store::native) fn load(path: &Path) -> io::Result<Self> {
        let file = File::from(open(
            path,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )?);
        let meta = file.metadata()?;
        if !meta.is_file()
            || meta.uid() != rustix::process::getuid().as_raw()
            || meta.mode() & 0o022 != 0
            || meta.len() > MAX_BYTES as u64
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut raw = String::new();
        file.take(MAX_BYTES as u64 + 1).read_to_string(&mut raw)?;
        if raw.len() as u64 != meta.len() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let pack = ReaderPack::parse(&raw).map_err(|_| io::ErrorKind::InvalidData)?;
        let ids = pack.catalog()["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v.get("limits").is_some())
            .filter_map(|v| v["id"].as_str().map(String::from))
            .collect();
        Ok(Self {
            review: None,
            pack: Arc::new(pack),
            ids,
        })
    }
}

// One explicit symbol is a starting viewport hint, never a new file target.
pub(super) fn symbol(request: &str) -> Option<String> {
    static SYMBOL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?i)\b(?:метод(?:а|е|у|ом)?|функци[яию]|класс(?:а|е|у|ом)?|method|function|class)\s+[\x60"'«]?([\p{L}_][\p{L}\p{N}_]*)"#).unwrap()
    });
    let mut name = None;
    for hit in SYMBOL.captures_iter(request) {
        let s = hit.get(1)?;
        let rest = &request[s.end()..];
        if rest.starts_with('-')
            || rest
                .strip_prefix('.')
                .is_some_and(|t| t.starts_with(|c: char| c == '_' || c.is_alphabetic()))
            || s.as_str().encode_utf16().count() > 256
            || name.is_some_and(|n| n != s.as_str())
        {
            return None;
        }
        name = Some(s.as_str());
    }
    name.map(String::from)
}
