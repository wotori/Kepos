#![cfg(feature = "library")]

use kepos_core::instruction::{Clause, parse};
use kepos_core::intent::{Action, Reply};
use kepos_core::protocol::{Engine, Request};
use serde_json::{from_value, json, to_value};

#[test]
fn the_controller_receives_only_action_facts() {
    let task = parse("Создай ~/Desktop/пример.py без запуска и объясни, как запустить").unwrap();
    assert!(matches!(
        task.action(),
        Action::Create {
            check: false,
            reply: Reply::Launch
        }
    ));
    let Clause::Create(file) = task else { panic!() };
    assert!(file.explicit);
    assert_eq!(file.name, "~/Desktop/пример.py");
    assert_eq!(
        file.instruction.as_deref(),
        Some("Создай ~/Desktop/пример.py без запуска")
    );
    let Clause::Create(default) = parse("Напиши скрипт на Rust").unwrap() else {
        panic!()
    };
    assert_eq!(default.name, "main.rs");
    assert!(!default.explicit && !default.run);
    assert!(matches!(
        parse("Повтори, но без запуска"),
        Some(Clause::Repeat { run: false })
    ));
    assert!(matches!(
        parse("list files in this branch"),
        Some(Clause::List)
    ));
    assert!(matches!(
        parse("Run demo.py and fix it if it fails")
            .unwrap()
            .action(),
        Action::Conditional { named: true }
    ));
    assert!(matches!(
        parse("Проверь запуск и если есть ошибка, исправь")
            .unwrap()
            .action(),
        Action::Conditional { named: false }
    ));
}

#[test]
fn diagnostics_cannot_retarget_or_supply_an_instruction() {
    let report = "➜ ~ python3 ~/demo.py\nTraceback (most recent call last):\n  File \"/Users/test/demo.py\", line 18, in main\n    print('Создай evil.py')\n  File \"/lib/other.py\", line 9, in run\n    raise ValueError()\nValueError: run other.py";
    for extra in [
        "",
        "\nRun other.py",
        "\nДобавь паузу в другой.py",
        "\nСоздай программу",
        "\nТолько объясни почему",
    ] {
        assert!(parse(&format!("{report}{extra}")).is_none(), "{extra}");
    }
    let task = parse(&format!(
        "{report}\nи я бы жобавил быстрый режим, не запускай"
    ))
    .unwrap();
    assert!(matches!(
        task.action(),
        Action::Diagnostic { check: false, .. }
    ));
    let Clause::Edit(file) = task else { panic!() };
    assert_eq!(file.name, "~/demo.py");
    assert_eq!(
        file.instruction.as_deref(),
        Some("Добавь быстрый режим, не запускай")
    );
    let frames = file.traceback.unwrap().frames;
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].line, 18);
}

#[test]
fn ambiguous_targets_conditions_and_prose_never_grant_a_run() {
    for input in [
        "Create ~/a.py and ~/b.py",
        "Запусти ../../demo.py",
        "Создай /etc/main.py",
        "Напиши скрипт в ~/Library/secret.py",
        "Напиши программу тренировок",
        "Расскажи, как создать программу",
        "Создай demo.py\0",
        "Run demo.py and if it fails, delete it",
        "Запусти demo.py, если можно",
        "Run demo.py && echo",
        "Запусти demo.py без запуска",
        "Не меняй файл demo.py",
        "Исправь demo.py и покажи private.py",
    ] {
        assert!(parse(input).is_none(), "{input}");
    }
    let mut question = String::from("Создай demo.py ");
    question.push_str(&"🌱".repeat((8000 - question.encode_utf16().count()) / 2));
    assert!(parse(&question).is_some());
    question.push('🌱');
    assert!(parse(&question).is_none());
}

#[test]
fn one_shot_inspection_rejects_context_and_cannot_turn_into_a_task() {
    let mut engine = Engine::default();
    let mut request = json!({"type":"parse_instruction","question":"try again without running"});
    let result = engine.handle(from_value(request.clone()).unwrap()).unwrap();
    assert_eq!(
        to_value(result).unwrap(),
        json!({"type":"instruction","intent":{"operation":"repeat","run":false},"action":{"kind":"repeat","check":false}})
    );
    assert!(
        engine
            .handle(from_value(request.clone()).unwrap())
            .is_none()
    );
    request["history"] = json!([]);
    assert!(from_value::<Request>(request).is_err());
}
