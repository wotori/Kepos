use super::Binding;
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use serde_json::json;
use std::{
    collections::{BTreeMap, VecDeque},
    fs::File,
    io::{self, Read},
    path::Path,
};

const DIR: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const MARKERS: &[&str] = &[
    "Cargo.toml",
    "package.json",
    "go.mod",
    "pyproject.toml",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Package.swift",
    "CMakeLists.txt",
    "requirements.txt",
    "mix.exs",
    "Gemfile",
    "deno.json",
    "composer.json",
];
const SKIP: &[&str] = &[
    "target",
    "node_modules",
    "vendor",
    "build",
    "builds",
    "dist",
    "out",
    "coverage",
    "cache",
    "__pycache__",
    "venv",
    "tmp",
    "logs",
    "generated",
    "library",
    "appdata",
    "secrets",
    "credentials",
    "private",
    "keys",
];
const MAX_ENTRIES: usize = 8000;
const MAX_DIRS: usize = 600;
const MAX_PROMPT: usize = 7200;

pub(super) fn safe(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 150
        && !name.starts_with(['.', ' '])
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "_- .+@".contains(c))
        && !SKIP.contains(&name.to_lowercase().as_str())
}
pub(super) fn directory(root: &File, path: &str) -> io::Result<File> {
    let mut parent = root.try_clone()?;
    for part in path.split('/') {
        if !safe(part) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        parent = fs::openat(&parent, part, DIR, Mode::empty())?.into();
    }
    Ok(parent)
}
fn kind(dir: &File, name: &str) -> Option<FileType> {
    let stat = fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).ok()?;
    Some(FileType::from_raw_mode(stat.st_mode))
}
fn rank(name: &str, depth: usize) -> Option<usize> {
    let lower = name.to_lowercase();
    let name = lower.as_str();
    if [
        "secret",
        "credential",
        "password",
        "token",
        "keyfile",
        "passwd",
        "private",
        "config.local",
        "auth.json",
    ]
    .iter()
    .any(|needle| name.contains(needle))
    {
        return None;
    }
    let score = if MARKERS.iter().any(|m| name.eq_ignore_ascii_case(m)) {
        0
    } else if matches!(name, "readme.md" | "readme.rst" | "readme") {
        1
    } else if matches!(
        name,
        "main.rs"
            | "lib.rs"
            | "main.go"
            | "main.py"
            | "app.py"
            | "app.tsx"
            | "index.ts"
            | "index.js"
            | "main.ts"
            | "main.tsx"
            | "server.ts"
            | "main.c"
            | "main.cpp"
    ) {
        2
    } else if matches!(
        name.rsplit_once('.')?.1,
        "rs" | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "py"
            | "go"
            | "cpp"
            | "h"
            | "c"
            | "kt"
            | "java"
            | "swift"
            | "rb"
            | "cs"
            | "php"
            | "vue"
            | "svelte"
            | "scala"
            | "ex"
            | "lua"
    ) {
        6
    } else {
        return None;
    };
    Some(score + depth.min(5))
}

#[derive(Default)]
struct Inventory {
    files: Vec<(usize, String)>,
    modules: Vec<String>,
    kinds: BTreeMap<String, usize>,
    partial: bool,
}
impl Inventory {
    fn visit(&mut self, root: &File) -> io::Result<()> {
        let mut queue = VecDeque::from([(String::new(), 0)]);
        let mut entries = 0;
        let mut directories = 1;
        while let Some((prefix, depth)) = queue.pop_front() {
            let folder = if depth == 0 {
                root.try_clone()?
            } else if let Ok(folder) = directory(root, &prefix) {
                folder
            } else {
                self.partial = true;
                continue;
            };
            let mut names = Vec::new();
            for entry in Dir::read_from(&folder)? {
                entries += 1;
                if entries > MAX_ENTRIES {
                    self.partial = true;
                    break;
                }
                let Ok(entry) = entry else {
                    self.partial = true;
                    continue;
                };
                let Ok(name) = entry.file_name().to_str() else {
                    continue;
                };
                if safe(name) {
                    names.push(name.to_owned())
                }
            }
            names.sort();
            for name in names {
                let path = if depth == 0 {
                    name.clone()
                } else {
                    format!("{prefix}/{name}")
                };
                match kind(&folder, &name) {
                    Some(FileType::Directory) if directories < MAX_DIRS && depth < 7 => {
                        if depth == 0 && self.modules.len() < 24 {
                            self.modules.push(name)
                        }
                        directories += 1;
                        queue.push_back((path, depth + 1))
                    }
                    Some(FileType::Directory) => self.partial = true,
                    Some(FileType::RegularFile) => {
                        if let Some(priority) = rank(&name, depth) {
                            let ext = name.rsplit_once('.').map_or("other", |p| p.1);
                            *self.kinds.entry(ext.to_lowercase()).or_default() += 1;
                            self.files.push((priority, path))
                        }
                    }
                    _ => (),
                }
            }
            if entries >= MAX_ENTRIES {
                self.partial = true;
                break;
            }
        }
        self.files.sort();
        Ok(())
    }
}

fn excerpt(root: &File, path: &str) -> Option<String> {
    let (parent, name) = match path.rsplit_once('/') {
        Some((dir, name)) => (directory(root, dir).ok()?, name),
        None => (root.try_clone().ok()?, path),
    };
    if kind(&parent, name) != Some(FileType::RegularFile) {
        return None;
    }
    let file: File = fs::openat(
        &parent,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )
    .ok()?
    .into();
    let info = fs::fstat(&file).ok()?;
    if FileType::from_raw_mode(info.st_mode) != FileType::RegularFile
        || info.st_nlink != 1
        || info.st_uid != rustix::process::getuid().as_raw()
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(8192).read_to_end(&mut bytes).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    Some(redact(&text, 920)).filter(|s| !s.is_empty())
}

pub(super) fn redact(text: &str, limit: usize) -> String {
    let mut out = String::new();
    for line in text.lines().take(100) {
        let lower = line.to_lowercase();
        if [
            "private key",
            "api_key",
            "api-key",
            "apikey",
            "access_key",
            "password",
            "passwd",
            "secret",
            "token",
            "bearer ",
            "authorization",
            "sk-",
            "ghp_",
            "://",
        ]
        .iter()
        .any(|s| lower.contains(s))
        {
            continue;
        }
        if line.len() > 320 || line.trim().is_empty() {
            continue;
        }
        if out.len() + line.len() > limit {
            break;
        }
        out.push_str(line);
        out.push('\n')
    }
    out
}

pub(super) fn read(
    home: &Path,
    path: &str,
    expected: Option<&Binding>,
    quick: bool,
    focus: &str,
) -> io::Result<(Binding, String, Option<String>)> {
    let (root, binding) = verified(home, path, expected)?;
    overview(root, binding, quick, focus)
}

pub(super) fn verified(
    home: &Path,
    path: &str,
    expected: Option<&Binding>,
) -> io::Result<(File, Binding)> {
    let denied = io::ErrorKind::PermissionDenied;
    if !home.is_absolute() || path.len() > 700 || path.split('/').count() > 18 {
        return Err(denied.into());
    }
    let home: File = fs::open(home, DIR, Mode::empty())?.into();
    let root = directory(&home, path)?;
    let st = fs::fstat(&root)?;
    let binding = Binding {
        root: path.to_owned(),
        identity: format!("{}:{}", st.st_dev, st.st_ino),
    };
    if expected.is_some_and(|b| b != &binding)
        || st.st_uid != rustix::process::getuid().as_raw()
        || !(kind(&root, ".git") == Some(FileType::Directory)
            || MARKERS
                .iter()
                .any(|name| kind(&root, name) == Some(FileType::RegularFile)))
    {
        return Err(denied.into());
    }
    Ok((root, binding))
}

fn overview(
    root: File,
    binding: Binding,
    quick: bool,
    focus: &str,
) -> io::Result<(Binding, String, Option<String>)> {
    let path = &binding.root;
    let denied = io::ErrorKind::PermissionDenied;
    let mut inventory = Inventory::default();
    inventory.visit(&root)?;
    let name = path.rsplit('/').next().ok_or(denied)?;
    let files = &inventory.files;
    let listing = files
        .iter()
        .take(5)
        .map(|(_, s)| format!("‘{s}’"))
        .collect::<Vec<_>>()
        .join(", ");
    let text = format!(
        "**{}** · только чтение · файлов в обзоре{} {}\n\n{}",
        name,
        if inventory.partial {
            " (частично)"
        } else {
            ""
        },
        files.len(),
        listing
    );
    if quick || files.is_empty() {
        return Ok((
            binding,
            format!("{text}\n\nМожно написать «Изучи проект», чтобы разобрать структуру и код."),
            None,
        ));
    }
    let mut paths = Vec::new();
    let mut width = 0;
    for (_, path) in files.iter().take(48) {
        width += path.len() + 4;
        if width > 1450 {
            break;
        }
        paths.push(path)
    }
    let modules = inventory
        .modules
        .iter()
        .filter(|s| s.len() <= 40)
        .take(16)
        .collect::<Vec<_>>();
    let mut data = json!({
        "project": name,
        "inventory": {
            "modules":modules,
            "types":inventory.kinds,
            "partial":inventory.partial,
            "sample":paths
        },
        "excerpts":{}
    });
    // Reserve room for entry points even when a workspace has many manifests.
    let mut candidates = files.iter().collect::<Vec<_>>();
    // Keywords only reorder this authorized inventory. They are never paths.
    let terms = focus
        .split_whitespace()
        .map(str::to_lowercase)
        .collect::<Vec<_>>();
    candidates.sort_by_key(|(score, path)| {
        let leaf = path.rsplit('/').next().unwrap();
        let priority = match (path.contains('/'), leaf) {
            (false, _) if *score < 2 => *score,
            (
                _,
                "main.rs" | "main.py" | "main.go" | "main.ts" | "main.tsx" | "index.js"
                | "index.ts" | "app.py",
            ) => 2,
            (_, "lib.rs" | "App.tsx" | "app.tsx" | "main.cpp") => 3,
            _ => score + 4,
        };
        let primary = matches!(
            path.split('/').next(),
            Some("client" | "server" | "app" | "src" | "backend" | "frontend")
        );
        let lower = path.to_lowercase();
        let matches = terms.iter().filter(|term| lower.contains(*term)).count();
        (
            std::cmp::Reverse(matches),
            priority,
            !primary,
            path.matches('/').count(),
        )
    });
    for (_, path) in candidates.into_iter().take(14) {
        if let Some(sample) = excerpt(&root, path) {
            data["excerpts"][path] = sample.into();
            if data.to_string().len() > MAX_PROMPT {
                data["excerpts"].as_object_mut().unwrap().remove(path);
                break;
            }
        }
    }
    Ok((binding, text, Some(data.to_string())))
}
