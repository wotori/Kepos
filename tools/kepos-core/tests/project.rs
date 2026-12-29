#![cfg(all(feature = "library", any(target_os = "macos", target_os = "linux")))]
use kepos_core::project::{Context, Review, inspect, route};
use std::{fs, os::unix::fs::symlink, path::Path};
fn fixture(test: impl FnOnce(&Path)) {
    let dir = std::env::temp_dir().join(format!(
        "kepos-project-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    fs::create_dir(&dir).unwrap();
    let project = dir.join("git/demo");
    fs::create_dir_all(project.join("src")).unwrap();
    fs::write(project.join("Cargo.toml"), "[package]\nname=\"demo\"").unwrap();
    fs::write(
        project.join("src/main.rs"),
        "fn main() {}\nlet token=\"redacted\";",
    )
    .unwrap();
    test(&dir);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn context_routing_cannot_grant_a_tool_or_path() {
    fixture(|home| {
        let context = |vote: &str| Context {
            recent: vec!["Изучи проект ~/git/demo".into()],
            attached: false,
            vote: Some(vote.into()),
        };
        let inspect_vote = r#"{"tool":"inspect","focus":"network"}"#;
        for q in [
            "Объясни подробнее",
            "Цитата «~/git/demo»",
            "Что тут? ~/git/demo/..",
            "Посмотри ~/a и ~/git/demo",
            "Пример\n~/git/demo\n~/a",
        ] {
            assert!(
                matches!(route(home, q, None, context(inspect_vote)), Review::Answer),
                "{q}"
            );
        }
        let q = "А где реализованы подключения?\n~/git/demo";
        for raw in [
            r#"{"tool":"inspect","path":"~/git/demo"}"#,
            r#"{"tool":"read_file"}"#,
            r#"{"tool":"create"}"#,
            r#"{"tool":"inspect","focus":"../secret"}"#,
            "not json",
            r#"["inspect"]"#,
        ] {
            assert!(matches!(route(home, q, None, context(raw)), Review::Answer));
        }
        let Review::Choose { prompt, schema, .. } = route(home, q, None, Context::default()) else {
            panic!()
        };
        assert_eq!(
            schema["properties"]["tool"]["enum"],
            serde_json::json!(["answer", "inspect"])
        );
        assert!(!prompt.contains("fn main()"));
        let path = home.join("git/demo/src");
        for i in 0..15 {
            fs::write(path.join(format!("lib_{i}.rs")), "a".repeat(300)).unwrap();
        }
        fs::write(path.join("network.rs"), "fn chosen_module() {}").unwrap();
        let Review::Ready {
            prompt: Some(prompt),
            binding,
            ..
        } = route(home, q, None, context(inspect_vote))
        else {
            panic!()
        };
        assert!(prompt.contains("fn chosen_module"));
        let ctx = Context {
            attached: true,
            ..Context::default()
        };
        let Review::Choose { schema, .. } = route(home, "Что тут происходит?", Some(&binding), ctx)
        else {
            panic!()
        };
        assert_eq!(
            schema["properties"]["tool"]["enum"],
            serde_json::json!(["answer", "inspect", "read_file"])
        );
        assert!(matches!(
            route(
                home,
                "Создай demo.py",
                Some(&binding),
                context(inspect_vote)
            ),
            Review::Other
        ));
    })
}

#[test]
fn overview_uses_current_request_and_revalidates_the_folder() {
    fixture(|home| {
        let question = format!("а теперь видишь проект?\n{}/git/demo", home.display());
        let Review::Ready {
            binding,
            prompt: None,
            text,
            ..
        } = inspect(home, &question, None)
        else {
            panic!()
        };
        assert!(text.contains("src/main.rs"));
        let follow = "просто изучи проект";
        assert!(matches!(
            inspect(home, follow, None),
            Review::Clarify { .. }
        ));
        let Review::Ready {
            prompt: Some(prompt),
            ..
        } = inspect(home, follow, Some(&binding))
        else {
            panic!()
        };
        assert!(prompt.contains("fn main()"));
        assert!(!prompt.contains("redacted"));
        assert!(!prompt.contains(home.to_str().unwrap()));
        fs::rename(home.join("git/demo"), home.join("old")).unwrap();
        fs::create_dir(home.join("git/demo")).unwrap();
        fs::write(home.join("git/demo/Cargo.toml"), "other").unwrap();
        assert!(matches!(
            inspect(home, follow, Some(&binding)),
            Review::Clarify { .. }
        ));
        for text in [
            "Не изучай проект ~/git/demo",
            "Как изучить проект ~/git/demo?",
            "напиши программу ~/git/demo",
            "Изучи проект ~/git/demo\n~/old",
            "ответ: Изучи проект ~/git/demo",
        ] {
            assert!(
                matches!(inspect(home, text, Some(&binding)), Review::Other),
                "{text}"
            );
        }
    })
}

#[test]
fn excludes_links_secrets_build_artifacts_and_unapproved_roots() {
    fixture(|home| {
        let root = home.join("git/demo");
        let outside = home.join("outside.rs");
        fs::write(&outside, "SENSITIVE").unwrap();
        symlink(home.join("git"), home.join("alias")).unwrap();
        symlink(home, root.join("mounted")).unwrap();
        symlink(&outside, root.join("example.rs")).unwrap();
        fs::hard_link(&outside, root.join("lib.rs")).unwrap();
        for folder in [
            "target",
            "node_modules",
            ".hidden",
            "secrets",
            "dist",
            "vendor",
        ] {
            fs::create_dir(root.join(folder)).unwrap();
            fs::write(root.join(folder).join("main.rs"), "SENSITIVE").unwrap();
        }
        for file in [
            ".env",
            "secrets.py",
            "credentials.rs",
            "id_rsa",
            "data.json",
        ] {
            fs::write(root.join(file), "SENSITIVE").unwrap();
        }
        for i in 0..120 {
            fs::write(
                root.join(format!("long{i}.rs")),
                "let value=2;\n".repeat(300),
            )
            .unwrap()
        }
        let Review::Ready {
            prompt: Some(prompt),
            ..
        } = inspect(home, "Изучи проект ~/git/demo", None)
        else {
            panic!()
        };
        assert!(prompt.len() <= 7200);
        for name in [
            "SENSITIVE",
            "mounted",
            ".env",
            "credentials.rs",
            "target/",
            "example.rs",
        ] {
            assert!(!prompt.contains(name), "{name}")
        }
        for path in [
            "~/git",
            "~/git/../git/demo",
            "~/alias/demo",
            "/tmp/demo",
            "~/.ssh",
            "~/git/demo/mounted/git/demo",
            "~/git//demo",
        ] {
            assert!(
                matches!(
                    inspect(home, &format!("Изучи проект {path}"), None),
                    Review::Clarify { .. }
                ),
                "{path}"
            );
        }
    })
}
