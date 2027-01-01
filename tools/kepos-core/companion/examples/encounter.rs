//! Two companions with the same goal but different policies in a shared world.
//! cargo run -p kepos-companion --example encounter -- NEW_DIRECTORY
//!
//! JSON Lines for a trusted host. For every "prompt" send prompt.system,
//! prompt.user and prompt.schema to your model, then write its raw decision
//! object on stdin. Write null instead to explicitly choose offline rules.
//! Only "event" lines are public. Invalid decisions stop before advancing.
use kepos_companion::{
    Avatar, Character, Companion, Config, Harness, Initiative, Style,
    world::{Line, Person, World},
};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = PathBuf::from(std::env::args().nth(1).ok_or("encounter NEW_DIRECTORY")?);
    let mut directory = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&dir)?;
    let mut cast: Vec<Companion> = vec![];
    let mut actors = vec![json!({"id":"human","avatar":"astronaut","x":0,"z":35,"yaw":0})];
    for (id, name, avatar, initiative, instruction, x) in [
        (
            "ivy",
            "Ива",
            Avatar::Kitten,
            Initiative::Ask,
            "Спроси собеседника об одной детали переправы, которой ещё не знаешь.",
            -1,
        ),
        (
            "ash",
            "Ясень",
            Avatar::Orbit,
            Initiative::Act,
            "Ответь на вопрос собеседника и предложи конкретное совместное действие.",
            1,
        ),
    ] {
        let mut character = Character::new(Config::new(name));
        character.config.role = "Путешественник у ручья".into();
        character.config.goal = "Перейти ручей вместе с собеседником, не намочив ноги".into();
        character.style = Style::Concise;
        character.avatar = avatar;
        character.harness = Some(Harness {
            name: format!("Переправа · {name}"),
            instruction: instruction.into(),
            initiative,
            context: 3,
        });
        let db = character.instantiate(dir.join(format!("{id}.sqlite")), id, name, false)?;
        actors.push(json!({"id":id,"avatar":avatar,"x":x,"z":0,"yaw":0}));
        cast.push(db);
    }
    let mut world: World = serde_json::from_value(json!({
        "format":"kepos.world/1", "radius":20, "actors":actors,
        "title":"Ручей шириной три метра. Через воду ведут плоские камни. Рядом лежит шест."
    }))?;
    let mut recent = Vec::new();
    let mut stdin = std::io::stdin().lock();
    for db in cast.iter().cycle().take(4) {
        let actor = db.view()?;
        let mut people = Vec::new();
        for other in &cast {
            let v = other.view()?;
            people.push(Person {
                id: v.id,
                config: v.config,
                traits: v.traits,
            });
        }
        let turn = world.prepare_with_behavior(
            &actor.id,
            &people,
            false,
            &recent,
            actor.style,
            actor.harness.as_ref(),
        )?;
        println!(
            "{}",
            json!({"type":"prompt","actor":actor.id,"prompt":turn.prompt})
        );
        std::io::stdout().flush()?;
        let mut raw = String::new();
        let n = stdin.by_ref().take(8194).read_line(&mut raw)?;
        if n == 0 || !raw.ends_with('\n') {
            return Err("Expected one newline-terminated JSON decision, at most 8192 bytes".into());
        }
        let decision = raw.trim_end_matches(['\r', '\n']);
        let event = turn.finish((decision != "null").then_some(decision))?;
        let next = db.apply_world(actor.revision, &event)?;
        let public: Value =
            json!({"type":"event","actor":actor.id,"revision":next.revision,"event":event});
        println!("{public}");
        recent.push(Line {
            actor: actor.id,
            text: event.reply,
        });
        world = event.world;
    }
    Ok(())
}
