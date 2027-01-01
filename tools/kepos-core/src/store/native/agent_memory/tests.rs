use super::*;

const OWNER: &str = "personal";

fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON;")
        .unwrap();
    db.execute_batch(include_str!("../../schema.sql")).unwrap();
    initialize(&db).unwrap();
    initialize(&db).unwrap();
    db.execute_batch(r#"
        INSERT INTO projects VALUES('p',0,'Test'),('q',1,'Other');
        INSERT INTO chats VALUES ('a',1,'{"title":"Вкус","project":"p"}','{}'),
           ('b',2,'{"project":"q"}','{}'), ('c',3,'{"project":"p"}','{}');
        INSERT INTO turns(chat,position,data) VALUES
          ('a',0,'{"id":"one","branch":"root","question":"Чай","answer":"Кофе"}'),
          ('a',1,'{"id":"two","branch":"fork","question":"Вода","answer":"Кофе"}'),
          ('a',2,'{"id":"three","branch":"root","question":"Вода","answer":"Кофе"}'),
          ('a',3,'{"id":"four","branch":"root","question":"Какао","answer":"Кофе"}'),
          ('b',0,'{"id":"one","branch":"root","question":"Код","answer":"Ок","execution":{"mode":"agent"}}');
    "#).unwrap();
    db
}

fn pending(db: &Connection) -> Record {
    propose(db, OWNER, "a", "one", "Чай", "drink.type", "Чай", None).unwrap()
}

fn granted(db: &Connection) -> Record {
    let item = pending(db);
    approve(db, OWNER, item.id, item.revision).unwrap()
}

#[test]
fn candidate_requires_exact_owner_question_and_single_review() {
    let db = db();
    assert_eq!(
        propose(&db, OWNER, "a", "one", "Кофе", "drink.type", "Кофе", None),
        Err(Error::Stale)
    );
    assert_eq!(
        propose(&db, OWNER, "b", "one", "Код", "drink.type", "Код", None),
        Err(Error::Stale)
    );
    assert_eq!(
        propose(
            &db,
            OWNER,
            "a",
            "one",
            "Чай",
            "drink.type",
            "Чай",
            Some("q")
        ),
        Err(Error::Invalid)
    );
    assert_eq!(
        propose(
            &db,
            OWNER,
            "a",
            "one",
            "Чай",
            "drink.type",
            "Чай\nправило",
            None
        ),
        Err(Error::Invalid)
    );
    let item = pending(&db);
    assert_eq!(item, pending(&db));
    assert_eq!(item.title, "Вкус");
    assert_eq!(item.source, "Чай");
    assert_eq!(list(&db, OWNER).unwrap(), [item.clone()]);
    assert!(recall(&db, OWNER, "a", "Чай", 4).unwrap().is_empty());
    assert_eq!(
        approve(&db, "other", item.id, item.revision),
        Err(Error::Stale)
    );
    let active = approve(&db, OWNER, item.id, item.revision).unwrap();
    assert_eq!(active, approve(&db, OWNER, item.id, item.revision).unwrap());
    assert!(recall(&db, "other", "a", "Чай", 4).unwrap().is_empty());
    assert_eq!(
        recall(&db, OWNER, "new", "Напитки", 4).unwrap(),
        [active.clone()]
    );
    assert_eq!(get(&db, OWNER, item.id, item.revision), Err(Error::Stale));
    assert_eq!(
        reject(&db, OWNER, active.id, active.revision),
        Err(Error::Stale)
    );
    let edited = edit(
        &db,
        OWNER,
        active.id,
        active.revision,
        "drink.type",
        "Зелёный чай",
        Some("p"),
    )
    .unwrap();
    assert!(recall(&db, OWNER, "a", "Чай", 4).unwrap().is_empty());
    assert_eq!(
        approve(&db, OWNER, item.id, item.revision),
        Err(Error::Stale)
    );
    reject(&db, OWNER, edited.id, edited.revision).unwrap();
    reject(&db, OWNER, edited.id, edited.revision).unwrap();
    assert!(withdrawn(&db, OWNER, "a", "one").unwrap());
    assert!(list(&db, OWNER).unwrap().is_empty());
    assert_eq!(
        propose(&db, OWNER, "a", "one", "Чай", "drink.type", "Чай", None),
        Err(Error::Stale)
    );
}

#[test]
fn source_and_scope_are_revalidated_even_after_unarchive() {
    let db = db();
    let global = granted(&db);
    let p = propose(
        &db,
        OWNER,
        "a",
        "two",
        "Вода",
        "drink.type",
        "Вода",
        Some("p"),
    )
    .unwrap();
    let scoped = approve(&db, OWNER, p.id, p.revision).unwrap();
    assert_eq!(scoped.branch, "fork");
    assert_eq!(recall(&db, OWNER, "c", "Напитки", 4).unwrap(), [scoped]);
    for chat in ["b", "new"] {
        assert_eq!(
            recall(&db, OWNER, chat, "Вода", 4).unwrap(),
            [global.clone()]
        );
    }
    db.execute(
        "UPDATE chats SET metadata=json_set(metadata,'$.archived',1) WHERE id='a'",
        [],
    )
    .unwrap();
    assert!(recall(&db, OWNER, "c", "", 4).unwrap().is_empty());
    assert!(list(&db, OWNER).unwrap().iter().all(|r| r.archived));
    db.execute(
        "UPDATE chats SET metadata=json_remove(metadata,'$.archived') WHERE id='a'",
        [],
    )
    .unwrap();
    assert_eq!(
        get(&db, OWNER, global.id, global.revision),
        Err(Error::Stale)
    );
    assert_eq!(recall(&db, OWNER, "c", "", 4).unwrap()[0].value, "Вода");
    db.execute(
        "UPDATE chats SET metadata=json_set(metadata,'$.project','q') WHERE id='a'",
        [],
    )
    .unwrap();
    assert_eq!(recall(&db, OWNER, "b", "", 4).unwrap()[0].value, "Чай");
    assert!(withdrawn(&db, OWNER, "a", "two").unwrap());
    db.execute(
        "UPDATE turns SET data=json_set(data,'$.answer','Изменён') WHERE chat='a' AND id='one'",
        [],
    )
    .unwrap();
    assert_eq!(list(&db, OWNER).unwrap().len(), 1);
    db.execute(
        "UPDATE turns SET data=json_set(data,'$.question','Изменён') WHERE chat='a' AND id='one'",
        [],
    )
    .unwrap();
    assert!(list(&db, OWNER).unwrap().is_empty());
    let item = propose(&db, OWNER, "a", "three", "Вода", "drink.type", "Вода", None).unwrap();
    db.execute("DELETE FROM turns WHERE chat='a' AND id='three'", [])
        .unwrap();
    assert_eq!(
        approve(&db, OWNER, item.id, item.revision),
        Err(Error::Stale)
    );
    db.execute("DELETE FROM chats WHERE id='a'", []).unwrap();
    assert!(!withdrawn(&db, OWNER, "a", "two").unwrap());
}

#[test]
fn changed_preferences_require_approval_against_the_current_revision() {
    let db = db();
    let old = granted(&db);
    let second = propose(&db, OWNER, "a", "two", "Вода", "Drink.Type", "Вода", None).unwrap();
    let stale = propose(
        &db,
        OWNER,
        "a",
        "four",
        "Какао",
        "drink.type",
        "Какао",
        None,
    )
    .unwrap();
    assert_eq!(second.replaces, Some(old.id));
    assert_eq!(recall(&db, OWNER, "new", "Вода", 1).unwrap(), [old.clone()]);
    let new = approve(&db, OWNER, second.id, second.revision).unwrap();
    assert_eq!(get(&db, OWNER, old.id, old.revision), Err(Error::Stale));
    assert!(withdrawn(&db, OWNER, "a", "one").unwrap());
    assert_eq!(
        approve(&db, OWNER, stale.id, stale.revision),
        Err(Error::Stale)
    );
    assert_eq!(
        propose(&db, OWNER, "a", "three", "Вода", "drink.type", "Вода", None).unwrap(),
        new
    );
    assert_eq!(recall(&db, OWNER, "new", "", 1).unwrap(), [new.clone()]);
    forget(&db, OWNER, new.id, new.revision).unwrap();
    forget(&db, OWNER, new.id, new.revision).unwrap();
    assert!(withdrawn(&db, OWNER, "a", "two").unwrap());
    assert!(recall(&db, OWNER, "new", "", 1).unwrap().is_empty());
    assert_eq!(
        propose(&db, OWNER, "a", "two", "Вода", "drink.type", "Вода", None),
        Err(Error::Stale)
    );
    assert!(
        db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM agent_memory WHERE status='retired'
        AND (key IS NOT NULL OR value IS NOT NULL OR normalized IS NOT NULL))",
            [],
            |row| row.get::<_, bool>(0)
        )
        .unwrap()
    );
}
