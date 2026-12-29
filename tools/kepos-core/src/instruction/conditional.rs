//! Only a complete, recognized probe may request a conditional repair.
//! Conditions on permission are different from conditions inside a feature.
use super::{Clause, FileTask, files, runnable};
use crate::workflow::Condition;
use regex::Regex;

pub(super) fn marker(text: &str) -> Option<regex::Match<'_>> {
    rx!(
        r#"(?i)(?:^|[^\p{L}\p{N}_./-])(?:если|if|unless|when|при условии|в случае|"#,
        r#"только при|при (?:сбое|ошибке))"#,
    )
    .find_iter(text)
    .find(|m| !rx!(r"^(?:[\p{L}\p{N}_/-]|\.[\p{L}\p{N}])").is_match(&text[m.end()..]))
}
pub(super) fn verb(input: &str) -> Option<&str> {
    let m = rx!(
        r#"(?i)^(?:(?:проверь(?:те)?|проверить)(?: запуск)?|запусти(?:те|ть)?|run|"#,
        r#"test|check)"#,
    )
    .find(input)?;
    input[m.end()..]
        .starts_with([' ', ','])
        .then_some(m.as_str())
}

struct Rules {
    join: &'static Regex,
    file: &'static Regex,
    attached: &'static Regex,
    before: &'static Regex,
    after: &'static Regex,
    failure: &'static Regex,
    repair: &'static Regex,
    errors: &'static Regex,
    recheck: &'static Regex,
}
fn russian() -> Rules {
    Rules {
        join: rx!(r#"(?i),? (?:и|а),? |, "#),
        file: rx!(r#"(?i)^(?:файла?|скрипта?|программ[уы]) "#),
        attached: rx!(
            r#"(?i)^(?:его|е[её]|это|(?:(?:этот|эту|текущий|текущую|этого|этой|"#,
            r#"текущего|текущей) )?(?:файла?|скрипта?|программ[ыу]|игр[ыу]|кода?))$"#,
        ),
        before: rx!(r#"(?i)^если (.+?)(?:, | [—–-] )(?:то )?(.+)$"#),
        after: rx!(r#"(?i)^(.+?),? (?:(?:только|лишь) )?если (.+)$"#),
        failure: rx!(
            r#"(?i)^(?:(?:(?:он|она|оно|программа|скрипт|файл|игра) )?(?:падает|"#,
            r#"упад[её]т|не (?:работает|запускается|запустится|заработает))|(?:есть|"#,
            r#"будет|возникнет|появится) ошибка|(?:есть|будут|возникнут|"#,
            r#"появятся) ошибки|запуск завершится с ошибкой)$"#,
        ),
        repair: rx!(
            r#"(?i)^(?:исправь(?:те)?|исправить|почини(?:те|ть)?|"#,
            r#"поправь(?:те)?)(?: (?:его|е[её]|их|ошибк[уи]))?$"#,
        ),
        errors: rx!(
            r#"(?i) ошибк(?:и,? (?:(?:только|лишь) )?если они есть|у,? (?:(?:только|"#,
            r#"лишь) )?если она есть)$"#,
        ),
        recheck: rx!(
            r#"(?i),? и (?:проверь(?:те)?(?: запуск)?|запусти(?:те)?)(?: ещ[её] раз|"#,
            r#" снова| повторно)?$"#,
        ),
    }
}
fn english() -> Rules {
    Rules {
        join: rx!(r#"(?i),? and,? |, "#),
        file: rx!(r#"(?i)^(?:the )?(?:file|script|program) "#),
        attached: rx!(
            r#"(?i)^(?:it|(?:(?:the|this|current) )?(?:file|script|program|game|code))$"#
        ),
        before: rx!(r#"(?i)^if (.+?)(?:, | [—–-] )(?:then )?(.+)$"#),
        after: rx!(r#"(?i)^(.+?),? (?:only )?if (.+)$"#),
        failure: rx!(
            r#"(?i)^(?:(?:it|the (?:program|script|game)) (?:fails|crashes|"#,
            r#"(?:does not|doesn['’]t) (?:run|start|work))|there (?:is an error|"#,
            r#"are errors))$"#,
        ),
        repair: rx!(r#"(?i)^fix(?: it| (?:the )?errors?)?$"#),
        errors: rx!(r#"(?i) errors,? (?:only )?if any$"#),
        recheck: rx!(r#"(?i),? and (?:retest|(?:run|test|check)(?: it)? again)$"#),
    }
}

pub(super) fn parse(input: &str, probe: &str) -> Option<Clause> {
    let rules = if probe.starts_with(|c: char| c.is_ascii_alphabetic()) {
        english()
    } else {
        russian()
    };
    let rest = rx!(r#"(?i)^,? (?:пожалуйста|please),? "#).replace(input.strip_prefix(probe)?, " ");
    let join = rules.join.find(&rest)?;
    let subject = rest[..join.start()].trim();
    let name = files::target(input)?;
    if !name.is_empty() {
        let file = rules.file.replace(subject, "");
        let quoted = [('"', '"'), ('\'', '\''), ('«', '»'), ('\x60', '\x60')]
            .into_iter()
            .any(|(l, r)| file.strip_prefix(l).and_then(|s| s.strip_suffix(r)) == Some(name));
        if !runnable(name) || (file != name && !quoted) {
            return None;
        }
    } else if subject.is_empty() {
        if !rx!(r#"(?i)(?: запуск$|^запусти|^run$)"#).is_match(probe) {
            return None;
        }
    } else if !rules.attached.is_match(subject) {
        return None;
    }
    let tail = rules.recheck.replace(&rest[join.end()..], "");
    if let Some(before) = rules.before.captures(&tail) {
        if !rules.failure.is_match(&before[1]) || !rules.repair.is_match(&before[2]) {
            return None;
        }
    } else {
        let after = rules.after.captures(&tail)?;
        if !rules.repair.is_match(&after[1])
            || !(rules.failure.is_match(&after[2]) || rules.errors.is_match(&tail))
        {
            return None;
        }
    }
    let mut file = FileTask::new(name, !name.is_empty(), true);
    file.condition = Some(Condition::OnFailure);
    Some(Clause::Edit(file))
}

pub(super) fn guarded(request: &str, verb: &str, name: &str) -> bool {
    let Some(m) = marker(request) else {
        return false;
    };
    if rx!(
        r#"(?i)(?:^|[ ,;:])(?:исправь(?:те)?|исправить|исправим|почини(?:те|ть)?|"#,
        r#"поправь(?:те)?|поправить|запусти(?:те|ть)?|запускай(?:те)?|запускать|"#,
        r#"проверь(?:те)? запуск|fix|repair|run|launch|test)(?:$|[ ,;:!?.])"#,
    )
    .is_match(request)
    {
        return true;
    }
    let first = &request[..m.start()];
    if rx!(r#"(?i)(?:^| )(?:чтобы|so that),?$"#).is_match(first) {
        return false;
    }
    let predicate = rx!(r#"[.!?]+$"#).replace(request[m.end()..].trim(), "");
    if russian().failure.is_match(&predicate)
        || english().failure.is_match(&predicate)
        || rx!(
            r#"(?i)^(?:(?:это )?(?:можно|нужно|возможно|безопасно|разрешено)|possible|"#,
            r#"safe|needed|necessary)$"#,
        )
        .is_match(&predicate)
    {
        return true;
    }
    let head = first
        .strip_prefix(verb)
        .unwrap_or(first)
        .replacen(name, "", 1);
    let head = rx!(r#"[,'"\x60«»]"#).replace_all(&head, "");
    let head = rx!(r#"(?i)(?:^| )(?:только|лишь|only)$"#).replace(&head, "");
    let head = head.trim();
    head.is_empty() || russian().attached.is_match(head) || english().attached.is_match(head)
}
