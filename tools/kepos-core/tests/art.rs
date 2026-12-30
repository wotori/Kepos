use kepos_core::art::{DURATION_SECS, card};
use std::collections::BTreeSet;
use std::process::Command;

fn run(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_kepos-core"))
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn cli_and_embedded_program_have_the_same_contract() {
    for index in [0, 1, 2, 3, 4, 5, 23, u32::MAX] {
        let reply = run(&["art", "42", &index.to_string()]);
        assert!(reply.status.success() && reply.stderr.is_empty());
        assert_eq!(reply.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
        let wire: serde_json::Value = serde_json::from_slice(&reply.stdout).unwrap();
        assert_eq!(wire, serde_json::to_value(card(42, index)).unwrap());
        assert_eq!(wire["durationSecs"], 20);
        assert_eq!(wire["accent"], index % 6);
    }
    for args in [
        &["art"][..],
        &["art", "1"],
        &["art", "-1", "0"],
        &["art", "1", "4294967296"],
        &["art", "1", "1", "extra"],
        &["art", "1", "file.txt"],
    ] {
        let reply = run(args);
        assert!(!reply.status.success() && reply.stdout.is_empty());
    }
}

#[test]
fn each_rotation_covers_six_topics_and_all_static_cards_precede_repeats() {
    for seed in [0, 1, 42, 99, u32::MAX] {
        let mut titles: [BTreeSet<String>; 6] = Default::default();
        let sizes = [9, 3, 3, 20, 8];
        let mut poets = BTreeSet::new();
        let mut last = String::new();
        for rotation in 0..=sizes[3] {
            let mut topics = BTreeSet::new();
            for offset in 0..6 {
                let index = 6 * rotation + offset;
                let entry = card(seed, index);
                assert_eq!(entry, card(seed, index));
                assert_eq!(entry.duration_secs, DURATION_SECS);
                assert!(topics.insert(entry.topic));
                let fresh = titles[usize::from(entry.accent)].insert(entry.title);
                if let Some(size) = sizes.get(usize::from(entry.accent)) {
                    assert_eq!(fresh, rotation < *size);
                }
                if entry.accent == 3 {
                    assert!((2..=4).contains(&entry.body.lines().count()));
                    let author = entry.source.split(" · ").next().unwrap();
                    assert_ne!(author, last);
                    last = author.to_owned();
                    poets.insert(last.clone());
                }
            }
        }
        assert_eq!(poets.len(), 17);
        assert!(poets.contains("И. В. Гёте"));
        assert_eq!(
            titles[..5].iter().map(BTreeSet::len).collect::<Vec<_>>(),
            sizes.map(|n| n as usize)
        );
    }
}

#[test]
fn readings_keep_translator_and_prose_credits() {
    let faust = card(42, 9);
    assert!(faust.source.contains("Холодковского"));
    assert!(faust.body.contains("древо жизни"));
    for (index, author) in [
        (10, "Чехов"),
        (22, "Достоевский"),
        (34, "Тургенев"),
        (46, "Гоголь"),
    ] {
        assert!(card(42, index).source.contains(author));
    }
}

#[test]
fn all_readings_have_an_early_edition_and_credited_source() {
    let catalogue = include_str!("../ART.md")
        .split_once("### Литературные источники")
        .unwrap()
        .1
        .split("\n##")
        .next()
        .unwrap();
    let mut readings = BTreeSet::new();
    for round in 0..20 {
        for offset in [3, 4] {
            let entry = card(42, round * 6 + offset);
            if offset == 3 || entry.source.contains("проз") {
                readings.insert((entry.title, entry.source));
            }
        }
    }
    for line in catalogue.lines().filter(|line| line.starts_with("| [")) {
        let fields: Vec<_> = line.trim_matches('|').trim().split(" | ").collect();
        let (title, url) = fields[0]
            .strip_prefix('[')
            .unwrap()
            .split_once("](")
            .unwrap();
        assert!(url.starts_with("https://"));
        assert!(
            readings.remove(&(title.to_owned(), fields[1].to_owned())),
            "{title}"
        );
        assert!(
            (1..1917).contains(&fields[2].parse::<u16>().unwrap()),
            "{title}"
        );
        assert!(
            (1..1926).contains(&fields[3].parse::<u16>().unwrap()),
            "{title}"
        );
    }
    assert!(readings.is_empty(), "Missing sources: {readings:?}");
}

#[test]
fn fields_fit_the_terminal_and_the_bundled_gpu_atlas() {
    for index in 0..600 {
        let entry = card(42, index);
        for field in [entry.title, entry.topic, entry.body, entry.source] {
            assert!(!field.is_empty() && field.chars().count() <= 175);
            for c in field.chars() {
                assert!(
                    matches!(c, ' '..='~' | '\u{400}'..='\u{45f}' | '\n' | '—' | '–' | '…' | '·')
                );
            }
        }
    }
}

#[test]
fn the_printed_solutions_really_solve_the_printed_problems() {
    let mut cases = BTreeSet::new();
    for index in (5..6000).step_by(6) {
        let entry = card(42, index);
        let numbers = entry
            .body
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .map(|s| s.parse::<u64>().unwrap())
            .collect::<Vec<_>>();
        cases.insert(entry.body);
        match *numbers.as_slice() {
            [2, sum, product, 0, x, y] => {
                for n in [x, y] {
                    assert_eq!(n * n + product, sum * n)
                }
                assert_ne!(x, y);
            }
            [a, 2, b, 2, 2, c] => assert_eq!(a * a + b * b, c * c),
            [2, power, x] => assert_eq!(1u64 << x, power),
            [sum, difference, x, y] => assert_eq!((x + y, y - x), (sum, difference)),
            _ => panic!("unrecognized equation"),
        }
    }
    assert!(cases.len() > 200);
}
