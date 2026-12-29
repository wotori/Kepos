#![cfg(all(feature = "library", any(target_os = "macos", target_os = "linux")))]
use kepos_core::project::{Review, inspect};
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
