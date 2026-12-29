//! Use the same library as an embedded client with no Node host or provider.
#![cfg(all(feature = "sqlite", any(target_os = "linux", target_os = "macos")))]
use kepos_core::lineage::Selection;
use kepos_core::store::writer::{Job, Writer};
use kepos_core::store::{Error, Identity, Query, Reader, Snapshot, bootstrap::Bootstrap};
use serde_json::json;
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};

#[test]
fn prompt_selects_recent_pairs_and_only_the_needed_quotes() {
    let dir = std::env::temp_dir().join(format!("kepos-prompt-test-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
    let file = dir.join("kepos.sqlite");
    let meta = fs::File::create_new(&file).unwrap().metadata().unwrap();
    let identity = || Identity {
        dev: meta.dev().to_string(),
        ino: meta.ino().to_string(),
    };
    let id = "e".repeat(36);
    let mut turns = vec![
        json!({"id":"first","branch":"root","question":"理论","answer":"hidden-first"}),
        json!({"id":"old","branch":"root","question":"hidden-agent","execution":{"mode":"agent"},"answer":"hidden-answer"}),
        json!({"id":"long","branch":"root","question":"🌿".repeat(121),"answer":"hidden-long"}),
        json!({"id":"other","branch":"root","question":"hidden-other","answer":"hidden-other"}),
    ];
    for i in 0..12 {
        let mut turn = json!({"id":format!("x{i}"),"branch":"child","question":format!("Вопрос {i}"),"answer":format!("答案 {i}"),"energy":{"value":"hidden-energy"},"model":"hidden-model"});
        if i == 0 {
            turn["execution"] = json!({"mode":"agent","details":"hidden-file"});
        }
        turns.push(turn);
    }
    let chat = json!({"id":id,"turns":turns,"title":"hidden-title","notes":[{"id":"n","at":"first","text":"hidden-note"}],
    "branches":[
       {"id":"child","parent":"root","at":"long","title":"hidden-branch","quote":"原文"},
       {"id":"compare","parent":"child","at":"x11","title":"hidden-compare","quote":"hidden-quote","variant":true},
       {"id":"empty","parent":"root","at":"first","title":"hidden-empty","quote":"追问"}
    ]});
    fs::write(dir.join(format!("{id}.json")), chat.to_string()).unwrap();
    Bootstrap::open(&dir, identity())
        .unwrap()
        .initialize()
        .unwrap();
    let reader = Reader::open(&dir, identity()).unwrap();
    let ask = |branch: &str, recall: bool| {
        reader.snapshot(Query::Prompt {
            id: id.clone(),
            branch: branch.into(),
            recall,
        })
    };
    let Snapshot::Prompt {
        chat,
        selection,
        branch,
    } = ask("compare", true).unwrap()
    else {
        panic!()
    };
    assert_eq!(branch, "compare");
    let Selection::Selected {
        path,
        start,
        quotes,
    } = selection
    else {
        panic!()
    };
    assert_eq!(start, 3);
    assert_eq!(path, (0..3).chain(4..16).collect::<Vec<_>>());
    assert_eq!(quotes.len(), 13);
    assert!(quotes[0] && !quotes[1..].contains(&true));
    assert_eq!(chat["turns"][0]["question"], "理论");
    assert_eq!(chat["turns"][2].get("question"), None);
    assert_eq!(chat["turns"][4]["execution"], json!({"mode":"agent"}));
    assert_eq!(chat["turns"][15]["answer"], "答案 11");
    assert_eq!(chat["branches"][0]["quote"], "原文");
    assert_eq!(chat["branches"][2].get("quote"), None);
    assert!(!chat.to_string().contains("hidden-"));
    let guarded = |expected| {
        reader.snapshot(Query::GuardedPrompt {
            id: id.clone(),
            branch: "compare".into(),
            recall: true,
            expected,
        })
    };
    let mut visible: Vec<_> = path
        .iter()
        .map(|&i| chat["turns"][i]["id"].as_str().unwrap().to_owned())
        .collect();
    assert!(matches!(
        guarded(visible.clone()),
        Ok(Snapshot::Prompt { .. })
    ));
    assert!(matches!(
        guarded(visible[start..].to_vec()),
        Err(Error::Branch)
    ));
    let compose = |expected| {
        reader.snapshot(Query::Compose {
            id: id.clone(),
            branch: "compare".into(),
            recall: true,
            question: "继续".into(),
            expected,
        })
    };
    assert!(matches!(
        compose(Some(visible[start..].to_vec())),
        Err(Error::Branch)
    ));
    let result = compose(Some(visible.clone())).unwrap();
    assert!(!serde_json::to_string(&result).unwrap().contains("hidden-"));
    let Snapshot::Composed {
        chat: outline,
        prepared,
        ..
    } = result
    else {
        panic!()
    };
    assert!(outline["turns"][0].get("question").is_none());
    assert!(outline["turns"][4].get("answer").is_none());
    assert_eq!(prepared.messages.len(), 25);
    assert_eq!(
        prepared.messages[0].content,
        "Цитата из беседы для уточнения: «原文»\n\nВопрос 0"
    );
    assert_eq!(prepared.messages.last().unwrap().content, "继续");
    assert_eq!(prepared.memory.unwrap().select(4, 200), ["理论"]);
    visible.swap(0, 1);
    assert!(matches!(guarded(visible.clone()), Err(Error::Branch)));
    visible.swap(0, 1);
    visible[0] = "other".into();
    assert!(matches!(guarded(visible), Err(Error::Branch)));
    let Snapshot::Prompt { chat, .. } = ask("child", false).unwrap() else {
        panic!()
    };
    assert_eq!(chat["turns"][0].get("question"), None);
    let Snapshot::Prompt {
        chat, selection, ..
    } = ask("empty", false).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        selection,
        Selection::Selected {
            path: vec![0],
            start: 0,
            quotes: vec![false, true]
        }
    );
    assert_eq!(chat["branches"][2]["quote"], "追问");
    assert_eq!(chat["turns"][0]["answer"], "hidden-first");
    assert_eq!(chat["turns"][4].get("answer"), None);
    assert!(matches!(ask("missing", false), Err(Error::Branch)));
    let writer = Writer::open(&dir, identity()).unwrap();
    let expected = vec!["first".to_owned()];
    assert!(writer.matches_path(&id, "empty", &expected).unwrap());
    assert!(!writer.matches_path(&id, "missing", &expected).unwrap());
    assert!(!writer.matches_path(&id, "root", &expected).unwrap());
    assert!(writer.matches_path("", "root", &[]).unwrap());
    assert!(!writer.matches_path("", "root", &expected).unwrap());
    let enqueue =
        |path: Vec<String>| {
            writer.job(Job::Enqueue{
        request:"job".into(),
        data:json!({"requestId":"job","id":id,"branch":"empty","state":"queued","path":path,
            "request":{"requestId":"job","id":id,"branch":"empty"}}).to_string()
    }).unwrap()
        };
    assert_eq!(enqueue(vec!["other".into()]), 0);
    assert_eq!(enqueue(expected.clone()), 1);
    assert_eq!(enqueue(expected), 0);
    drop(writer);
    drop(reader);
    fs::remove_dir_all(dir).unwrap();
}
