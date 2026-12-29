//! Determine the user's verb before inferring any file. Display preferences
//! do not expand permissions. A no-run instruction always narrows them.
use super::{Clause, FileTask, compact, conditional, courtesy, files, runnable};
use regex::Regex;
use std::borrow::Cow;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Verb {
    Create,
    Edit,
    Run,
}

fn word_end(rest: &str) -> bool {
    !rx!(r"^\p{L}").is_match(rest)
}

fn action<'a>(text: &'a str, prefix: &str) -> Option<(Verb, &'a str)> {
    // More specific edits take precedence over a generic "make".
    for (verb, re, tail, allowed) in [
        (
            Verb::Edit,
            rx!(
                r#"(?i)(^(?:сдела(?:й(?:те)?|ть)(?:,? пожалуйста)?,? (?:так,? )?чтобы|"#,
                r#"make it so(?: that)?))"#,
            ),
            None,
            true,
        ),
        (
            Verb::Edit,
            rx!(r#"(?i)^сдела(?:й(?:те)?|ть)(?:,? пожалуйста)?,? "#),
            Some(rx!(
                r#"(?i)^(?:игру|змейку|программу|е[ёе]|его) (?:лучше|быстрее|медленнее|"#,
                r#"интереснее|сложнее|проще)(?:$|\P{L})"#,
            )),
            true,
        ),
        (
            Verb::Edit,
            rx!(r#"(?i)^make "#),
            Some(rx!(
                r#"(?i)^(?:it|the game|the snake|the program) (?:better|faster|slower|"#,
                r#"harder|easier)(?-u:\b)"#,
            )),
            true,
        ),
        (
            Verb::Edit,
            rx!(
                r#"(?i)(^(?:добавим|исправим|поменяем|изменим|обновим|доработаем|"#,
                r#"переделаем|улучшим|сделаем,? (?:так,? )?чтобы))"#,
            ),
            None,
            rx!(r#"(?i)давай"#).is_match(prefix),
        ),
        (
            Verb::Edit,
            rx!(
                r#"(?i)(^(?:исправь(?:те)?|исправить|поправь(?:те)?|поправить|почини(?:те|"#,
                r#"ть)?|добав(?:ь(?:те)?|ить)|поменя(?:й(?:те)?|ть)|(?:из|за)мени(?:те|"#,
                r#"ть)?|обнови(?:те|ть)?|доработа(?:й(?:те)?|ть)|передела(?:й(?:те)?|ть)|"#,
                r#"улучши(?:те|ть)?|fix|edit|update|modify|replace|improve|add))"#,
            ),
            None,
            true,
        ),
        (
            Verb::Create,
            rx!(
                r#"(?i)(^(?:созд(?:ай(?:те)?|ать)|сдела(?:й(?:те)?|ть)|напиши(?:те)?|"#,
                r#"написать|сгенерируй(?:те)?|сохрани(?:те|ть)?|запиши(?:те)?|create|"#,
                r#"write|make|build|save))"#,
            ),
            None,
            true,
        ),
        (
            Verb::Run,
            rx!(r#"(?i)(^(?:запусти(?:те|ть)?|проверь(?:те)? запуск|run|test))"#),
            None,
            true,
        ),
    ] {
        let Some(m) = re.find(text) else { continue };
        if let Some(tail) = tail {
            if !tail.is_match(&text[m.end()..]) {
                continue;
            }
        } else if !word_end(&text[m.end()..]) {
            continue;
        }
        if !allowed {
            continue;
        }
        return Some((verb, m.as_str()));
    }
    None
}

fn normalize(input: &str) -> String {
    // Only collapse control keys in a controls phrase, never arbitrary paths.
    let keys =
        rx!(r#"(?i)( (?:управлени(?:е|ем|я)|клавиши|кнопки|keys|controls)(?: на)? )W/A/S/D"#)
            .replace_all(input, |caps: &regex::Captures<'_>| {
                let rest = &input[caps.get(0).unwrap().end()..];
                if rx!(r"^(?:$|[\s,;:!?]|\.(?:\s|$))").is_match(rest) {
                    format!("{}WASD", &caps[1])
                } else {
                    caps[0].to_owned()
                }
            });
    let text = rx!(r#"(?i) W/A/S/D( (?:keys|controls)(?-u:\b))"#).replace_all(&keys, " WASD$1");
    let text = rx!(r#"(?i)^на (питоне|python|javascript|js) (написать|напиши|создать|создай) "#)
        .replace(&text, "$2 на $1 ");
    let text = rx!(r#"(?i),? пожалуйста[,.!?]*$"#).replace(&text, "");
    if let Some(caps) = rx!(
        r#"(?i)^([\p{L}-]+(?: [\p{L}-]+){0,3}) (?:можешь|можете|сможешь|"#,
        r#"сможете) (сделать|написать|создать) в "#,
    )
    .captures(&text)
    {
        let rest = &text[caps.get(0).unwrap().end()..];
        if rest.starts_with(['~', '/'])
            && !rx!(
                r#"(?i)^(?:как|зачем|когда|где|что|почему|если|кто|какой|сколько|разве|"#,
                r#"правда|ты ли)(?:$|\P{L})"#,
            )
            .is_match(&caps[1])
        {
            return format!("{} {} в {rest}", &caps[2], &caps[1]);
        }
    }
    text.into_owned()
}

fn remove_words<'a>(re: &Regex, text: &'a str) -> Cow<'a, str> {
    re.replace_all(text, |caps: &regex::Captures<'_>| {
        let m = caps.get(0).unwrap();
        if word_end(&text[m.end()..]) {
            ""
        } else {
            &text[m.range()]
        }
    })
}

fn discussion(text: &str) -> bool {
    rx!(
        r#"(?i)(?:^|[^\p{L}])(?:только (?:текст|пример|код|ответ)|(?:в|"#,
        r#"для) чат[ае]?|покаж(?:и|ите)|показать|выведи|пришли|расскажи|объясни|"#,
        r#"объяснить|подскажи|предложи|посоветуй|что такое|как (?:мне |"#,
        r#"можно )?(?:создать|написать|сделать|добавить|доработать|улучшить|"#,
        r#"запустить|работает)|show|display|explain|how to|code only|in chat|"#,
        r#"suggest)(?:$|\P{L})"#,
    )
    .is_match(text)
        || rx!(
            r#"(?i)(?:^|[^\p{L}])(?:пример(?:а|ы)?|демонстраци[юи]|examples?|"#,
            r#"demonstration|advice)"#,
        )
        .find_iter(text)
        .any(|m| {
            let rest = &text[m.end()..];
            word_end(rest) && rest.strip_prefix('.').is_none_or(word_end)
        })
}

fn declined(text: &str, function: bool) -> bool {
    // Only a standalone function input contract is exempt from the veto.
    let text = if function {
        rx!(r#"(?i)([.!] )не (?:из)?меняй(?:те)? (?:исходный|входной) (?:список|массив)"#)
            .replace_all(text, |caps: &regex::Captures<'_>| {
                let rest = &text[caps.get(0).unwrap().end()..];
                if rx!(r"^(?:[.!](?: |$)|$)").is_match(rest) {
                    caps[1].to_owned()
                } else {
                    caps[0].to_owned()
                }
            })
    } else {
        Cow::Borrowed(text)
    };
    let text =
        rx!(r"(?i)(^|\P{L})не (работает|запускается|компилируется)").replace_all(&text, "$1 $2");
    rx!(
        r#"(?i)(?:^|[^\p{L}])(?:не|нет|без (?:записи|создания|сохранения|файла|"#,
        r#"изменени[яй]|правок)|not|don['’]t|without (?:saving|editing|changing|"#,
        r#"writing))(?:$|\P{L})"#,
    )
    .is_match(&text)
}

pub(super) fn parse(question: &str) -> Option<Clause> {
    if rx!(r#"\x60{3}|&&|\|"#).is_match(question) {
        return None;
    }
    let input = compact(question);
    let (prefix, body) = courtesy(&input);
    let request = normalize(body);
    let display = remove_words(
        rx!(
            r#"(?i)(?:не (?:показывай(?:те)?|выводи(?:те)?|"#,
            r#"выводя) (?:мне )?код(?: в чат[еа]?)?|код (?:в чат )?не (?:показывай|"#,
            r#"выводи)|без вывода кода(?: в чат[еа]?)?|без кода в чате|(?:do not|"#,
            r#"don't) show (?:the )?code)"#,
        ),
        &request,
    );
    let text = remove_words(
        rx!(
            r#"(?i)(?:не запускай(?:те)?|не (?:(?:надо|нужно) )?запускать|без запуска|"#,
            r#"без выполнения|(?:do not|don't) run|without running)"#,
        ),
        &display,
    );
    if discussion(&text) {
        return None;
    }
    let (operation, verb) = action(&text, prefix)?;
    let supplied = files::target(&request)?;
    if conditional::guarded(&request, verb, supplied) {
        return None;
    }
    let function=operation==Verb::Create && runnable(supplied) && rx!(
r#"(?i)(?:^| )функци[юя] [a-z_][a-zA-Z0-9_]*\( *[a-z_][a-zA-Z0-9_]*(?: *, *[a-z_][a-zA-Z0-9_]*)* *\)"#,
).is_match(&text);
    if declined(&text, function) {
        return None;
    }
    let rest = rx!(r#"(?i)^[,\s]+(?:пожалуйста[,\s]+)?"#).replace(&text[verb.len()..], "");
    let rest = rest.trim();
    let name = if supplied.is_empty() && operation == Verb::Create {
        files::inferred(rest)?
    } else {
        supplied
    };
    let run = display == text && (name.is_empty() || runnable(name));
    let file = FileTask::new(name, !supplied.is_empty(), run);
    match operation {
        Verb::Edit => rx!(r#"[\p{L}\p{N}]"#)
            .is_match(rest)
            .then_some(Clause::Edit(file)),
        Verb::Create => Some(Clause::Create(file)),
        Verb::Run => {
            let subject = rest.replacen(supplied, "", 1);
            let subject = rx!(r#"[\x60'«»",.!?]"#).replace_all(&subject, "");
            let subject = rx!(r#"(?i)(?:^| )и проверь(?: запуск)?$"#).replace(subject.trim(), "");
            (run && rx!(
                r#"(?i)^(?:(?:этот|эту|текущий|текущую|мою|the|this|current) )?(?:его|её|"#,
                r#"ее|это|файл|скрипт|игру|код|программу|приложение|it|file|script|"#,
                r#"program|code)?$"#,
            )
            .is_match(&subject))
            .then_some(Clause::Run(file))
        }
    }
}
