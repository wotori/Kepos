//! Inspect GGUF headers relative to open directory handles. Only configured
//! roots can start a walk. Nested symlinks, pipes and devices are skipped.
use super::{Error, gguf_stem, key, shard};
use rustix::fd::OwnedFd;
use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, open, openat, statat};
use serde::Serialize;
use std::fs::File;
use std::io::Read;
use std::path::{Component, Path};

#[derive(Serialize, Debug)]
pub struct FileModel {
    pub id: String,
    pub path: String,
    pub name: String,
}

#[derive(Serialize, Debug)]
pub struct Scan {
    pub roots: Vec<String>,
    pub missing: Vec<String>,
    pub models: Vec<FileModel>,
    pub limited: bool,
}

fn candidate(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(stem) = lower.strip_suffix(".gguf") else {
        return false;
    };
    if ["mmproj", "lora", "adapter", "vocab", "projector"]
        .iter()
        .any(|s| lower.contains(s))
    {
        return false;
    }
    shard(stem).is_none_or(|(_, part)| part.trim_start_matches('0') == "1")
}

const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOFOLLOW);
struct Walker {
    remaining: usize,
    models: Vec<FileModel>,
}

impl Walker {
    fn full(&self) -> bool {
        self.remaining == 0 || self.models.len() >= 150
    }
    fn walk(&mut self, fd: OwnedFd, path: &Path, depth: u8) -> rustix::io::Result<()> {
        let entries = Dir::read_from(&fd)?;
        for entry in entries {
            if self.full() {
                break;
            }
            let entry = entry?;
            let component = entry.file_name();
            if matches!(component.to_bytes(), b"." | b"..") {
                continue;
            }
            self.remaining -= 1;
            let Ok(name) = component.to_str() else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let Ok(stat) = statat(&fd, component, AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            match FileType::from_raw_mode(stat.st_mode) {
                FileType::Directory if depth < 5 => {
                    if let Ok(child) =
                        openat(&fd, component, FLAGS | OFlags::DIRECTORY, Mode::empty())
                    {
                        let _ = self.walk(child, &path.join(name), depth + 1);
                    }
                }
                FileType::RegularFile if candidate(name) => {
                    let Ok(handle) = openat(&fd, component, FLAGS, Mode::empty()) else {
                        continue;
                    };
                    let mut file = File::from(handle);
                    let mut magic = [0; 4];
                    if !file.metadata().is_ok_and(|s| s.is_file())
                        || file.read_exact(&mut magic).is_err()
                        || &magic != b"GGUF"
                    {
                        continue;
                    }
                    let path = path.join(name);
                    let Some(path) = path.to_str() else { continue };
                    let id = key(path);
                    if !self.models.iter().any(|m| m.id == id) {
                        self.models.push(FileModel {
                            id,
                            path: path.to_owned(),
                            name: gguf_stem(name).to_owned(),
                        });
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// Pass only folders approved in the owner's settings, never model output.
/// No path or launch capability is included in the terminal ready list.
pub fn scan(roots: Vec<String>) -> Result<Scan, Error> {
    if roots.len() > 16
        || roots.iter().any(|root| {
            let p = Path::new(root);
            !p.is_absolute()
                || p.parent().is_none()
                || p.components().any(|c| c == Component::ParentDir)
                || root.encode_utf16().count() > 1024
                || root.chars().any(|c| c < ' ')
        })
    {
        return Err(Error::Invalid);
    }
    let mut walker = Walker {
        remaining: 6000,
        models: vec![],
    };
    let mut missing = vec![];
    for root in &roots {
        if walker.full() {
            break;
        }
        let path = Path::new(root);
        // A user-selected root may itself point to a mounted volume.
        // Preserve the configured spelling for stable IDs. Never follow
        // a child symlink or scan a root alias for the filesystem root.
        let Some(resolved) = path.canonicalize().ok().filter(|p| p.parent().is_some()) else {
            missing.push(root.clone());
            continue;
        };
        if open(resolved, FLAGS | OFlags::DIRECTORY, Mode::empty())
            .and_then(|fd| walker.walk(fd, path, 0))
            .is_err()
        {
            missing.push(root.clone())
        }
    }
    Ok(Scan {
        roots,
        missing,
        limited: walker.full(),
        models: walker.models,
    })
}
