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
use kepos_npc::graph::{self, Cycle};
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::path::PathBuf;
use std::time::Instant;

// The external host must enforce this ceiling before calling its provider.
const CALL_LIMIT: u32 = 4096;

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
        let mut route = graph::npc();
        route.id = format!("{id}-river");
        route.budget.tokens = Some(CALL_LIMIT);
        character.harness = Some(Harness {
            graph: Some(route),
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
        // A fresh copy of the pinned graph is valid for this revision only.
        // This graph has no text branches. With branch.contains use only
        // speech within this actor's perception and memory budget.
        let mut policy = actor.harness.ok_or("missing policy")?;
        let route = policy.graph.take().ok_or("missing graph")?;
        let mut cycle = Cycle::start(&route, "", true)?;
        policy.context = policy.context.min(cycle.context());
        let mut turn = world.prepare_with_mind(
            &actor.id,
            &people,
            false,
            &recent,
            actor.style,
            Some(&policy),
            &actor.mind,
        )?;
        cycle.guide(&mut turn.prompt)?;
        let started = Instant::now();
        let mut raw = String::new();
        if cycle.uses_model() {
            println!(
                "{}",
                json!({"type":"prompt","actor":actor.id,"prompt":turn.prompt})
            );
            std::io::stdout().flush()?;
            let n = stdin.by_ref().take(8194).read_line(&mut raw)?;
            if n == 0 || !raw.ends_with('\n') {
                return Err(
                    "Expected one newline-terminated JSON decision, at most 8192 bytes".into(),
                );
            }
            if raw.trim() == "null" {
                // Explicit opt-out. The built-in online and offline branches
                // share the same preparation node and context.
                cycle = Cycle::start(&route, "", false)?;
            }
        }
        let decision = raw.trim_end_matches(['\r', '\n']);
        let online = cycle.uses_model();
        let event = turn.finish(online.then_some(decision))?;
        // Reserve the entire call ceiling when actual usage is unknown.
        // Validate the route before writing any state or publishing a frame.
        let charge = if online { CALL_LIMIT } else { 0 };
        let (_visits, _wait) = cycle.finish(charge, started.elapsed().as_millis() as u64)?;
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
