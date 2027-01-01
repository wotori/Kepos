//! Three agents on a ring. Advance from a frozen frame so a later agent
//! cannot read the previous agent's new state during the same round.
use kepos_companion::{Companion, Config, Drive};
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let dir = PathBuf::from(std::env::args().nth(1).ok_or("garden NEW_DIRECTORY")?);
    std::fs::create_dir(&dir)?;
    let mut pets = vec![];
    for (id, name, drive) in [
        ("ivy", "Ива", Drive::Learn),
        ("ash", "Ясень", Drive::Lead),
        ("elm", "Вяз", Drive::Bond),
    ] {
        let mut cfg = Config::new(name);
        cfg.drive = drive;
        if drive == Drive::Lead {
            cfg.base.resolve = 92;
            cfg.base.empathy = 22;
        }
        pets.push(Companion::create(
            dir.join(format!("{id}.sqlite")),
            id,
            cfg,
        )?);
    }
    println!("Симуляция · без модели · эмпатия / решимость / любопытство");
    for i in 1..=12 {
        let frame = pets
            .iter()
            .map(Companion::view)
            .collect::<Result<Vec<_>, _>>()?;
        for (index, pet) in pets.iter().enumerate() {
            let other = &frame[(index + 1) % frame.len()];
            let v = pet.tick(frame[index].revision, &[other.traits])?;
            let event = v.history.last().unwrap();
            println!(
                "{i:02} · {:5} {:3}/{:3}/{:3}   {} · {}",
                v.config.name,
                v.traits.empathy,
                v.traits.resolve,
                v.traits.curiosity,
                event.message,
                event.reply
            );
        }
    }
    Ok(())
}
