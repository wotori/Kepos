//! Extract static text and link labels in document order. No subresource,
//! script, form, iframe or meta-refresh is ever loaded.
use super::fetch::follow;
use reqwest::Url;
use scraper::{ElementRef, Html, Node};

#[derive(Default)]
pub(super) struct Page {
    pub title: String,
    pub text: String,
    pub links: Vec<(Url, String)>,
}

pub(super) fn parse(url: &Url, raw: &str) -> Page {
    let doc = Html::parse_document(raw);
    let mut page = Page::default();
    let mut base = Some(url.clone());
    for section in doc.root_element().child_elements() {
        match section.value().name() {
            "head" => {
                let mut seen = false;
                for child in section.child_elements() {
                    match child.value().name() {
                        "title" => {
                            page.title = child.text().flat_map(str::chars).take(160).collect()
                        }
                        "base" if !seen => {
                            if let Some(href) = child.attr("href") {
                                base = follow(url, href);
                                seen = true;
                            }
                        }
                        _ => (),
                    }
                }
            }
            "body" => walk(section, base.as_ref(), &mut page, 0),
            _ => (),
        }
    }
    page
}

fn walk(element: ElementRef<'_>, base: Option<&Url>, page: &mut Page, depth: usize) {
    let name = element.value().name();
    if depth > 64
        || element.attr("hidden").is_some()
        || element.attr("aria-hidden") == Some("true")
        || matches!(
            name,
            "script"
                | "style"
                | "template"
                | "iframe"
                | "svg"
                | "canvas"
                | "object"
                | "form"
                | "button"
                | "textarea"
                | "select"
                | "noscript"
        )
    {
        return;
    }
    let block = matches!(
        name,
        "div"
            | "p"
            | "li"
            | "br"
            | "tr"
            | "section"
            | "article"
            | "aside"
            | "main"
            | "footer"
            | "header"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
    );
    if block {
        page.text.push('\n')
    }
    let start = page.text.len();
    for child in element.children() {
        if let Node::Text(text) = child.value() {
            for word in text.split_whitespace() {
                page.text.push_str(word);
                page.text.push(' ');
            }
        } else if let Some(child) = ElementRef::wrap(child) {
            walk(child, base, page, depth + 1);
        }
    }
    if name == "a"
        && page.links.len() < 128
        && let Some(base) = base
        && let Some(raw) = element.attr("href")
        && !raw.trim().starts_with('#')
        && let Some(url) = follow(base, raw)
    {
        let label = page.text[start..].trim();
        let label = if label.is_empty() {
            element.attr("aria-label").unwrap_or("")
        } else {
            label
        };
        page.links.push((url, label.chars().take(160).collect()));
    }
    if block {
        page.text.push('\n')
    }
}

pub(super) struct Query(Vec<String>);

impl Query {
    pub fn new(task: &str) -> Self {
        let mut terms = Vec::new();
        for word in task.to_lowercase().split(|c: char| !c.is_alphanumeric()) {
            if word.chars().count() < 3
                || matches!(
                    word,
                    "как"
                        | "найди"
                        | "пожалуйста"
                        | "сайт"
                        | "сайте"
                        | "покажи"
                        | "для"
                        | "что"
                        | "the"
                        | "find"
                        | "for"
                        | "site"
                        | "and"
                )
            {
                continue;
            }
            let term: String = word.chars().take(6).collect();
            if !terms.contains(&term) {
                terms.push(term)
            }
            if terms.len() >= 16 {
                break;
            }
        }
        Self(terms)
    }
    pub fn score(&self, text: &str) -> usize {
        let lower = text.to_lowercase();
        self.0.iter().filter(|term| lower.contains(*term)).count()
    }
    // Preserve the introduction and a window around the best match, even
    // when the page begins with a very long navigation menu.
    pub fn excerpt(&self, text: &str, limit: usize) -> String {
        let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let chars: Vec<_> = words.chars().collect();
        if chars.len() <= limit {
            return words;
        }
        let mut best = (0, 0);
        for (i, chunk) in chars.chunks(240).enumerate() {
            let score = self.score(&chunk.iter().collect::<String>());
            if score > best.0 {
                best = (score, i * 240)
            }
        }
        let lead = limit / 5;
        let width = limit - lead;
        let start = best.1.saturating_sub(width / 3).min(chars.len() - width);
        if start <= lead {
            return chars[..limit].iter().collect();
        }
        format!(
            "{} … {}",
            chars[..lead].iter().collect::<String>(),
            chars[start..start + width].iter().collect::<String>()
        )
    }
}

#[test]
fn ignores_active_hidden_and_external_content_and_keeps_relevant_text() {
    let url = Url::parse("https://docs.example.org/start").unwrap();
    let page = parse(
        &url,
        r#"<title>A &amp; B</title><base href="/docs/"><script>evil()</script>
        <a href="prices">Тарифы &amp; цены</a><a href="//other.example.org">External</a>
        <form><a href="/post">danger</a></form><div hidden>hidden</div><style>body{}</style>
        <p>Пн <b>10:00</b></p>"#,
    );
    assert_eq!(page.title, "A & B");
    assert_eq!(page.links.len(), 1);
    assert_eq!(
        page.links[0].0.as_str(),
        "https://docs.example.org/docs/prices"
    );
    let q = Query::new("Найди цены");
    assert_eq!(q.score(&page.links[0].1), 1);
    assert_eq!(
        q.excerpt(&page.text, 400),
        "Тарифы & цены External Пн 10:00"
    );
    assert!(
        q.excerpt(&format!("{} цены 500 ₽", "начало ".repeat(600)), 520)
            .contains("500 ₽")
    );
}
