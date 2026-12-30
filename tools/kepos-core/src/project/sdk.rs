//! Bound TypeScript SDK inputs. A model cannot choose the project, entry
//! point, dependency tree or destination. Only the entry excerpt goes to it.
use super::{Binding, routing, scan};
use regex::Regex;
use rustix::fs::{self, Dir, FileType, Mode, OFlags};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    sync::LazyLock,
};

static TEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
    r"(?i)^(?:(?:а|ты|можешь|можно|давай|пожалуйста|please|can you|could you)[, ]+)*",
    r"(?:(?:добавь|добавить|напиши|написать|создай|создать|сделай|сгенерируй) (?:[\p{L}-]+ ){0,4}тест(?:ы)?\b",
    r"|тест(?:ы)? (?:[\p{L}-]+ ){0,4}(?:добавь|добавить|написать|напиши|создай|создать|сделай)\b",
    r"|(?:add|write|create|generate) (?:[\w-]+ ){0,4}tests?\b)"
)).unwrap()
});
static RUN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)\b(?:запусти(?:ть)?|прогони|прогнать|протестируй|проверь|проверить|компилир\p{L}*|проходит|run|compile|check|verify)\b"
).unwrap()
});
static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:не|без|только|не надо|no|not|never|without|only|don't)\b").unwrap()
});

pub(crate) fn requested(question: &str) -> bool {
    let q = question.trim();
    if q.split_whitespace().next() == Some("/test") {
        return true;
    }
    let line = q.lines().next().unwrap_or("");
    !q.contains(['\u{60}', '>', '<', '"', '«', '»'])
        && !NEGATIVE.is_match(q)
        && TEST.is_match(line)
        && RUN.is_match(q)
}

pub(crate) fn target(home: &Path, q: &str, prior: Option<&Binding>) -> Option<Binding> {
    let q = q.trim().trim_end_matches('\\').trim();
    let q = q.strip_prefix("/test").unwrap_or(q).trim();
    if let Some(path) = routing::supplied(home, q) {
        return scan::verified(home, path, None).ok().map(|(_, b)| b);
    }
    if q.contains(['/', '~']) {
        return None;
    }
    prior.cloned()
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Stamp {
    pub binding: Binding,
    pub target: String,
    tests: String,
    modules: String,
    digest: Vec<u8>,
}
pub(crate) struct Snapshot {
    pub stamp: Stamp,
    pub entry: String,
    pub excerpt: String,
    pub deps: PathBuf,
    pub files: BTreeMap<String, Vec<u8>>,
}
const BAD: io::ErrorKind = io::ErrorKind::InvalidData;
fn identity(dir: &File) -> io::Result<String> {
    let st = fs::fstat(dir)?;
    if st.st_uid != rustix::process::getuid().as_raw() || st.st_mode & 0o022 != 0 {
        return Err(BAD.into());
    }
    Ok(format!("{}:{}", st.st_dev, st.st_ino))
}

fn source(dir: &File, name: &str) -> io::Result<Vec<u8>> {
    let fd = File::from(fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
    )?);
    let st = fs::fstat(&fd)?;
    if FileType::from_raw_mode(st.st_mode) != FileType::RegularFile
        || st.st_nlink != 1
        || st.st_uid != rustix::process::getuid().as_raw()
    {
        return Err(BAD.into());
    }
    let mut bytes = vec![];
    fd.take(256 * 1024 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > 256 * 1024 || bytes.contains(&0) {
        return Err(BAD.into());
    }
    Ok(bytes)
}

impl Snapshot {
    pub fn load(home: &Path, binding: &Binding) -> io::Result<Self> {
        let (root, binding) = scan::verified(home, &binding.root, Some(binding))?;
        identity(&root)?;
        let tests = scan::directory(&root, "tests")?;
        let deps = home.join(&binding.root).join("node_modules");
        if deps.symlink_metadata()?.file_type().is_symlink() || deps.canonicalize()? != deps {
            return Err(BAD.into());
        }
        // node_modules is deliberately excluded from project discovery.
        let modules = identity(&File::from(fs::openat(
            &root,
            "node_modules",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?))?;
        let test_id = identity(&tests)?;
        let mut files = BTreeMap::new();
        let (folder, dir) = ["sdk", "src"]
            .into_iter()
            .find_map(|name| {
                let dir = scan::directory(&root, name).ok()?;
                fs::statat(&dir, "index.ts", fs::AtFlags::SYMLINK_NOFOLLOW).ok()?;
                Some((name, dir))
            })
            .ok_or(BAD)?;
        let entry = format!("{folder}/index.ts");
        let index = source(&dir, "index.ts")?;
        let excerpt = scan::redact(std::str::from_utf8(&index).map_err(|_| BAD)?, 3600);
        files.insert(entry.clone(), index);
        // Only include lightweight data used by the SDK, never .env, wallet
        // material, package hooks, compiler plugins or files from the app.
        if let Ok(idl) = scan::directory(&dir, "idl") {
            for (i, item) in Dir::read_from(&idl)?.enumerate() {
                if i >= 64 {
                    return Err(BAD.into());
                }
                let item = item?;
                let name = item.file_name().to_str().map_err(|_| BAD)?;
                if scan::safe(name)
                    && name.ends_with(".json")
                    && excerpt.contains(&format!("./idl/{name}"))
                {
                    files.insert(format!("{folder}/idl/{name}"), source(&idl, name)?);
                }
            }
        }
        let mut hash = Sha256::new();
        for (path, bytes) in &files {
            hash.update(path);
            hash.update(Sha256::digest(bytes));
        }
        let leaf = (1..=64)
            .map(|i| {
                if i == 1 {
                    "kepos-sdk.test.ts".to_string()
                } else {
                    format!("kepos-sdk-{i}.test.ts")
                }
            })
            .find(|name| {
                matches!(
                    fs::statat(&tests, name.as_str(), fs::AtFlags::SYMLINK_NOFOLLOW),
                    Err(rustix::io::Errno::NOENT)
                )
            })
            .ok_or(BAD)?;
        let target = format!("~/{}/tests/{leaf}", binding.root);
        let stamp = Stamp {
            binding,
            target,
            tests: test_id,
            modules,
            digest: hash.finalize().to_vec(),
        };
        Ok(Self {
            stamp,
            entry,
            excerpt,
            deps,
            files,
        })
    }
}
impl Stamp {
    pub fn matches(&self, home: &Path) -> bool {
        Snapshot::load(home, &self.binding).is_ok_and(|s| s.stamp == *self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_requires_an_explicit_test_request() {
        for q in [
            "а ты можешь тест какой-то новый добавить? и проверить что он компилирется и проходит?",
            "Добавь тест для округления и проверь его",
            "Write a new test and run it",
            "/test\n~/git/demo",
        ] {
            assert!(requested(q), "{q}");
        }
        for q in [
            "Тест проходит?",
            "Добавь тест без запуска",
            "Напиши тест, но не запускай",
            "Расскажи как проверить тест",
            "> Напиши тест и проверь его",
            "/testing",
        ] {
            assert!(!requested(q), "{q}");
        }
    }

    #[cfg(feature = "web-host")]
    #[test]
    fn changes_and_links_invalidate_the_proposed_test() {
        use std::{fs, os::unix::fs::symlink};
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let root = home.join("git/demo");
        for folder in ["tests", "node_modules", "sdk"] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        fs::write(root.join("package.json"), "{}").unwrap();
        let entry = root.join("sdk/index.ts");
        let original = "export function double(n:number){return 2*n}";
        fs::write(&entry, original).unwrap();
        let grant = target(&home, "/test double ~/git/demo", None).unwrap();
        assert_eq!(target(&home, "/test", Some(&grant)).as_ref(), Some(&grant));
        assert!(target(&home, "/test ~/wrong/path", Some(&grant)).is_none());
        assert!(target(&home, "/test /etc", Some(&grant)).is_none());
        let stamp = Snapshot::load(&home, &grant).unwrap().stamp;
        assert!(stamp.matches(&home));
        fs::write(&entry, "changed").unwrap();
        assert!(!stamp.matches(&home));
        fs::write(&entry, original).unwrap();
        fs::write(root.join("tests/kepos-sdk.test.ts"), "occupied").unwrap();
        assert!(!stamp.matches(&home));
        let next = Snapshot::load(&home, &grant).unwrap().stamp;
        assert!(next.target.ends_with("/kepos-sdk-2.test.ts"));
        fs::rename(root.join("tests"), root.join("old")).unwrap();
        symlink("old", root.join("tests")).unwrap();
        assert!(!next.matches(&home));
    }
}
