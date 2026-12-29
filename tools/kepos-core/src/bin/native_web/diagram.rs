//! Optional Mermaid runs in a sandboxed document with an opaque origin.
//! Freeze the renderer once on first use. Never join a request path to disk.
use super::{Body, Bytes, answer, assets::read};
use hyper::{
    Response,
    header::{ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_SECURITY_POLICY, HeaderValue},
};
use std::{collections::HashMap, fs, path::Path};

#[derive(Default)]
pub(super) struct Renderer {
    files: HashMap<String, Bytes>,
    entry: String,
    single: bool,
}

fn allowed(name: &str) -> bool {
    name.ends_with(".js")
        && name.len() <= 255
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

impl Renderer {
    pub fn installed() -> Self {
        for root in [
            "/opt/homebrew/lib/node_modules",
            "/usr/local/lib/node_modules",
        ] {
            let path = Path::new(root).join("mermaid/dist/mermaid.min.js");
            if let Ok(bytes) = read(&path) {
                return Self::single(bytes);
            }
        }
        let dir = Path::new(
            "/Applications/Visual Studio Code.app/Contents/Resources/app/extensions/mermaid-markdown-features/webview-out",
        );
        Self::modules(dir).unwrap_or_default()
    }

    fn single(bytes: Bytes) -> Self {
        let entry = "mermaid.min.js".to_string();
        Self {
            files: HashMap::from([(entry.clone(), bytes)]),
            entry,
            single: true,
        }
    }

    fn modules(dir: &Path) -> Option<Self> {
        if !dir.symlink_metadata().ok()?.is_dir() {
            return None;
        }
        let mut files = HashMap::new();
        let mut total = 0;
        let mut entry = None;
        for child in fs::read_dir(dir).ok()?.flatten() {
            let Ok(name) = child.file_name().into_string() else {
                continue;
            };
            if !allowed(&name) || !child.file_type().ok()?.is_file() {
                continue;
            }
            let bytes = read(&child.path()).ok()?;
            total += bytes.len();
            if total > 48 * 1024 * 1024 || files.len() >= 512 {
                return None;
            }
            if name.starts_with("chunk-")
                && bytes.len() < 3000000
                && std::str::from_utf8(&bytes)
                    .is_ok_and(|js| js.contains("mermaid/dist/mermaid.core.mjs:"))
            {
                entry = Some(name.clone())
            }
            files.insert(name, bytes);
        }
        Some(Self {
            entry: entry?,
            files,
            single: false,
        })
    }

    pub fn response(&self, url: &str, origin: &str) -> Option<Response<Body>> {
        if url == "/diagram" {
            let script = if self.single {
                r#"<script src="/mermaid/mermaid.min.js"></script>"#
            } else {
                ""
            };
            let page = format!(
                r#"<!doctype html><meta charset=utf-8><style>body{{margin:0;text-align:center;pointer-events:none}}svg{{height:auto}}</style>{script}<body data-entry="{}"><script src="/diagram.js"></script>"#,
                self.entry
            );
            let mut out = answer(200, "text/html", Body::one(page.into()));
            let policy = format!(
                "default-src 'none'; sandbox allow-scripts; script-src {origin}/mermaid/ {origin}/diagram.js; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors {origin}"
            );
            out.headers_mut().insert(
                CONTENT_SECURITY_POLICY,
                HeaderValue::from_str(&policy).ok()?,
            );
            return Some(out);
        }
        let bytes = self.files.get(url.strip_prefix("/mermaid/")?)?;
        let mut out = answer(200, "text/javascript", Body::one(bytes.clone()));
        out.headers_mut()
            .insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        Some(out)
    }
}
