//! Freeze only the owner build. Neither a URL nor a model can name a file.
use hyper::body::Bytes;
use std::{collections::HashMap, fs, io, path::Path};

#[derive(Clone)]
pub(super) struct Assets {
    page: Bytes,
    files: HashMap<String, (&'static str, Bytes)>,
}

pub(super) fn read(path: &Path) -> io::Result<Bytes> {
    let info = path.symlink_metadata()?;
    if !info.is_file() || info.len() > 16 * 1024 * 1024 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(fs::read(path)?.into())
}

impl Assets {
    /// Never pick the UI from the directory in which a user opens a terminal.
    /// A release carries a private asset tree next to the executable.
    pub fn installed() -> io::Result<Self> {
        Self::load(&Self::dist()?.join("owner"))
    }
    pub fn guest() -> io::Result<Self> {
        Self::load(&Self::dist()?.join("guest"))
    }
    fn dist() -> io::Result<std::path::PathBuf> {
        #[cfg(all(test, feature = "browser-fixtures"))]
        if std::env::var_os("KEPOS_BROWSER_TEST").is_some() {
            return Ok(Path::new(env!("CARGO_MANIFEST_DIR")).join("../qwen-runner/web/dist"));
        }
        let exe = std::env::current_exe()?;
        let bin = exe.parent().ok_or(io::ErrorKind::NotFound)?;
        let bundled = bin.join("libexec/web");
        if bundled.try_exists()? {
            return Ok(bundled.join("dist"));
        }
        let target = bin.parent().ok_or(io::ErrorKind::NotFound)?;
        let core = target.parent().ok_or(io::ErrorKind::NotFound)?;
        if !target.ends_with("target") || !core.ends_with("kepos-core") {
            return Err(io::ErrorKind::NotFound.into());
        }
        Ok(core
            .parent()
            .ok_or(io::ErrorKind::NotFound)?
            .join("qwen-runner/web/dist"))
    }

    pub fn load(dir: &Path) -> io::Result<Self> {
        let guest = dir.ends_with("guest");
        let index = read(&dir.join(if guest { "guest.html" } else { "index.html" }))?;
        let html = std::str::from_utf8(&index).map_err(|_| io::ErrorKind::InvalidData)?;
        if !html.contains("<html ") || !html.contains("/assets/") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let page = Bytes::from(html.replacen("<html ", "<html data-native=\"true\" ", 1));
        let mut files = HashMap::new();
        let assets = dir.join("assets");
        if !assets.symlink_metadata()?.is_dir() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut total = 0;
        for entry in fs::read_dir(assets)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !entry.file_type()?.is_file()
                || !name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            {
                continue;
            }
            let mime = if name.ends_with(".js") {
                "text/javascript"
            } else if name.ends_with(".css") {
                "text/css"
            } else {
                continue;
            };
            let bytes = read(&entry.path())?;
            total += bytes.len();
            if total > 64 * 1024 * 1024 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            files.insert(format!("/assets/{name}"), (mime, bytes));
        }
        let public = dir.join("../../public");
        files.insert(
            "/kepos.svg".into(),
            ("image/svg+xml", read(&public.join("kepos.svg"))?),
        );
        if guest {
            return Ok(Self { page, files });
        }
        // Only a locally built, explicitly installed Space module can be loaded.
        // No path from a scene or URL participates in locating it.
        let module = dir.join("../../build/field");
        let page = if module.symlink_metadata().is_ok_and(|d| d.is_dir())
            && let Ok(bytes) = read(&module.join("field.js"))
            && !bytes.is_empty()
        {
            for avatar in ["astronaut", "jennifer", "david", "kate", "orbit", "kitten"] {
                let name = format!("thumbs/{avatar}.webp");
                if let Ok(bytes) = read(&module.join(&name)) {
                    files.insert(format!("/field/{name}"), ("image/webp", bytes));
                }
            }
            files.insert("/field/field.js".into(), ("text/javascript", bytes));
            Bytes::from(html.replacen(
                "<html ",
                "<html data-native=\"true\" data-field=\"true\" ",
                1,
            ))
        } else {
            page
        };
        files.insert(
            "/diagram.js".into(),
            ("text/javascript", read(&dir.join("../frame/diagram.js"))?),
        );
        let math = [
            "/opt/homebrew/lib/node_modules/katex/dist/katex.min.js",
            "/usr/local/lib/node_modules/katex/dist/katex.min.js",
            "/Applications/ChatGPT Classic.app/Contents/Frameworks/ChatGPT.framework/Versions/A/Resources/OAIMarkdown_OAIMarkdown.bundle/katex/katex.min.js",
        ].iter().find_map(|s|read(Path::new(s)).ok()).unwrap_or_default();
        files.insert("/katex.js".into(), ("text/javascript", math));
        Ok(Self { page, files })
    }
    pub fn personal(&mut self, cloud: bool) {
        let html = std::str::from_utf8(&self.page)
            .expect("validated index")
            .replace(" data-field=\"true\"", "");
        self.files.retain(|name, _| !name.starts_with("/field/"));
        let tag = if cloud {
            "<html data-remote=\"true\" data-cloudflare=\"true\" "
        } else {
            "<html data-remote=\"true\" "
        };
        self.page = Bytes::from(html.replacen("<html ", tag, 1));
    }

    pub fn get(&self, url: &str) -> Option<(&'static str, Bytes)> {
        if url == "/" || url.starts_with("/?chat=") || matches!(url, "/?view=math" | "/?view=guest")
        {
            return Some(("text/html", self.page.clone()));
        }
        self.files.get(url).cloned()
    }
}
