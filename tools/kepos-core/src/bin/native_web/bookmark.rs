//! Treat pasted links as coordinates. Neither the old address nor any
//! session fragment is ever passed to the opener or a second launcher.
use reqwest::Url;
use std::collections::BTreeMap;

pub const INVALID: &str = "Нужна ссылка Kepos на беседу без ключа входа.";

pub fn path(input: &str) -> Option<String> {
    if input.is_empty() {
        return Some("/".into());
    }
    if input.len() > 4096 || input.chars().any(|c| c.is_control() || c == '\\') {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.fragment().is_some()
    {
        return None;
    }
    let mut fields = BTreeMap::new();
    for (field, value) in url.query_pairs() {
        if !matches!(field.as_ref(), "chat" | "branch" | "turn" | "side")
            || fields.insert(field, value).is_some()
        {
            return None;
        }
    }
    let id = fields.get("chat")?;
    let key = |s: &str| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    };
    let branch = fields.get("branch").map(|s| s.as_ref()).unwrap_or("root");
    if id.len() != 36
        || !id
            .bytes()
            .all(|c| c == b'-' || c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
        || !key(branch)
    {
        return None;
    }
    let mut result = format!("/?chat={id}&branch={branch}");
    if let Some(turn) = fields.get("turn") {
        let side = fields.get("side").map(|s| s.as_ref()).unwrap_or("question");
        if !key(turn) || !matches!(side, "question" | "answer") {
            return None;
        }
        result.push_str(&format!("&turn={turn}&side={side}"))
    } else if fields.contains_key("side") {
        return None;
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_validated_coordinates_may_cross_launches() {
        let id = "11111111-2222-4333-8444-555555555555";
        let url = format!("https://old.invalid:8792/?chat={id}");
        assert_eq!(path("").unwrap(), "/");
        assert_eq!(path(&url).unwrap(), format!("/?chat={id}&branch=root"));
        assert_eq!(
            path(&format!("{url}&side=answer&turn=t2&branch=a_1")).unwrap(),
            format!("/?chat={id}&branch=a_1&turn=t2&side=answer")
        );
        for tail in [
            "#secret",
            "&branch=a&branch=b",
            "&side=answer",
            "&turn=%23",
            "&branch=",
            "&x=3",
            "&turn=abc&side=bad",
            "\nopen ",
        ] {
            assert!(path(&format!("{url}{tail}")).is_none());
        }
        for bad in [
            "file:///tmp/x",
            "javascript:alert(1)",
            "https://me:secret@example.net/",
            "https://example.net/path",
        ] {
            assert!(path(&format!("{bad}?chat={id}")).is_none())
        }
    }
}
