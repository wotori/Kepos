//! Syntactic targets only. A suspicious token must never fall back to a
//! generated filename. The owning workspace must verify paths independently.

pub(crate) fn supported_leaf(leaf: &str) -> bool {
    rx!(
        r#"(?i)^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,89}\.(?:html?|css|js|mjs|jsx|tsx?|"#,
        r#"py|json|md|txt|csv|sql|rs|go|java|cpp|c|h|swift|kt|rb|sh|yaml|yml|xml|"#,
        r#"toml)$"#,
    )
    .is_match(leaf)
}

pub(super) fn target(text: &str) -> Option<&str> {
    if rx!(r#"(?i)(?:^|\s)["'«\x60][^"'«»\x60\s]+\s[^"'«»\x60]*\.[a-z]+["'»\x60]"#).is_match(text)
    {
        return None;
    }
    let mut name = "";
    for word in rx!(r#"[\s,;:!?'"«»()\x60]+"#).split(text) {
        let part = word.strip_suffix('.').unwrap_or(word);
        if !rx!(r#"[~/\\]|\.[\p{L}\p{N}_]"#).is_match(part) {
            continue;
        }
        if !name.is_empty() || part.encode_utf16().count() > 512 || rx!(r#"[\\$]"#).is_match(part) {
            return None;
        }
        let local =
            rx!(r#"^(?:~/|/(?:Users|home)/[\p{L}\p{N}_][\p{L}\p{N}_.-]*/)"#).replace(part, "");
        if local == part && part.contains('/') {
            return None;
        }
        let mut pieces = local.split('/');
        if !supported_leaf(pieces.next_back()?) {
            return None;
        }
        for (i, folder) in pieces.enumerate() {
            if i >= 12
                || !rx!(r#"^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,80}$"#).is_match(folder)
                || (i == 0 && rx!(r#"(?i)^(?:library|appdata)$"#).is_match(folder))
            {
                return None;
            }
        }
        name = part;
    }
    Some(name)
}

// Only reached when target() saw no explicit path. A programming request
// can use a default file in the chat's own directory.
pub(super) fn inferred(rest: &str) -> Option<&'static str> {
    let question = format!("Напиши {rest}");
    let q = &question;
    if rx!(
        r#"(?i)(?:^|[^\p{L}])(?:не\s+(?:созда|дела|сохран|запи|пиши)|"#,
        r#"как\s+(?:(?:мне|можно)\s+)?(?:созда|сохран|записа|написа)|how (?:do i|"#,
        r#"to)|do not|don't)"#,
    )
    .is_match(q)
        || rx!(
            r#"(?i)[/\\~\x60]|\.[a-zA-Z0-9_]{1,6}(?-u:\b)|(?:без|не)\s+(?:созда|"#,
            r#"сохран|запис|файл)|только (?:текст|код)|не\s+напиши|"#,
            r#"программ[уы]\s+(?:трениров|обучен|питан|курс|передач|мероприят|"#,
            r#"концерт)|(?-u:\b)(?:just show|without saving)(?-u:\b)"#,
        )
        .is_match(q)
    {
        return None;
    }
    let programming_task = rx!(
        r#"(?i)(?:^|[^\p{L}])(?:напиши(?:те)?|создай(?:те)?|сделай(?:те)?|"#,
        r#"написать|создать|write|"#,
        r#"create)\s+(?:[\p{L}\p{N}+#-]+\s+){0,6}(?:программу|скрипт|утилиту|"#,
        r#"мини-?игру|игру|веб-?страницу|сайт|приложение|script|program|game|app|"#,
        r#"website)(?:$|\P{L})"#,
    )
    .is_match(q);
    let named_game = rx!(
        r#"(?i)^(?:напиши(?:те)?|создай(?:те)?|сделай(?:те)?|написать|создать|"#,
        r#"write|create)\s+(?:(?:на (?:питоне|пайтоне|python)|python|терминальную|"#,
        r#"консольную|простую|мне|в терминале|terminal|console|"#,
        r#"simple)\s+){0,4}(?:мини[ -]?)?(?:змейку|snake)(?:$|\P{L})"#,
    )
    .is_match(q)
        && rx!(r#"(?i)(?:^| )(?:питоне|пайтоне|python)(?:$|\P{L})"#).is_match(q);
    if !(programming_task || named_game) {
        return None;
    }
    for (pattern, name) in [
        (rx!(r#"(?i)(?-u:\b)python(?-u:\b)|питон|пайтон"#), "main.py"),
        (
            rx!(r#"(?i)(?-u:\b)html5?(?-u:\b)|веб-?страницу|сайт|(?-u:\b)website(?-u:\b)"#),
            "index.html",
        ),
        (
            rx!(r#"(?i)(?-u:\b)(?:javascript|js|node)(?-u:\b)"#),
            "main.js",
        ),
        (rx!(r#"(?i)(?-u:\b)(?:typescript|ts)(?-u:\b)"#), "main.ts"),
        (rx!(r#"(?i)(?-u:\b)(?:bash|sh|shell)(?-u:\b)"#), "script.sh"),
        (rx!(r#"(?i)(?-u:\b)rust(?-u:\b)"#), "main.rs"),
        (rx!(r#"(?i)(?-u:\b)(?:go|golang)(?-u:\b)"#), "main.go"),
        (rx!(r#"(?i)(?-u:\b)c\+\+|(?-u:\b)cpp(?-u:\b)"#), "main.cpp"),
    ] {
        if pattern.is_match(q) {
            return Some(name);
        }
    }
    (!rx!(
        r#"(?i)(?-u:\b)(?:java|php|kotlin|ruby|swift|lua|scala|perl|c#)(?-u:\b)|"#,
        r#"на си(?:$|\P{L})"#,
    )
    .is_match(q))
    .then_some("main.py")
}
