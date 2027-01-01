//! Standalone terminal host. Only an explicit message with a selected model
//! starts curl. Neither the library nor a world step opens a socket.
use kepos_companion::{Companion, Config, Error, Prompt, Source, View};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::process::{Command, Stdio};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn ollama(model: &str, prompt: &Prompt) -> Result<(String, Source)> {
    let request = json!({"model":model,"stream":false,"think":false,"format":prompt.schema,
        "messages":[{"role":"system","content":prompt.system},{"role":"user","content":prompt.user}],
        "options":{"num_predict":640}});
    let mut child = Command::new("curl")
        .args([
            "--disable",
            "--noproxy",
            "*",
            "--silent",
            "--show-error",
            "--fail",
            "--max-time",
            "120",
            "--header",
            "Content-Type: application/json",
            "--data-binary",
            "@-",
            "http://127.0.0.1:11434/api/chat",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let sent = child
        .stdin
        .take()
        .ok_or("stdin")?
        .write_all(request.to_string().as_bytes());
    let response = child.wait_with_output()?;
    sent?;
    if !response.status.success() {
        return Err("Проверьте локальную Ollama и имя модели".into());
    }
    let body: Value = serde_json::from_slice(&response.stdout)?;
    let raw = body["message"]["content"].as_str().ok_or(Error::Decision)?;
    let source = match body["model"].as_str() {
        Some(id) => Source::model(&format!("ollama:{id}"))?,
        None => Source::inference(&format!("ollama:{model}"), None, true)?,
    };
    Ok((raw.into(), source))
}

fn step(pet: &Companion, model: Option<&str>, line: &str) -> Result<View> {
    let view = pet.view()?;
    let rev = view.revision;
    let (cmd, arg) = line.split_once(' ').unwrap_or((line, ""));
    let next = match cmd {
        "/step" => pet.tick(rev, &[])?,
        "/name" | "/goal" | "/plasticity" => {
            let mut cfg = view.config;
            match cmd {
                "/name" => cfg.name = arg.into(),
                "/goal" => cfg.goal = arg.into(),
                _ => cfg.plasticity = arg.parse()?,
            }
            pet.tune(rev, cfg)?
        }
        "/approve" => pet.approve(rev, arg.parse()?)?,
        "/forget" => pet.forget(rev, arg.parse()?)?,
        "/memory" => {
            for memory in &view.memories {
                println!(
                    "{} {} · {} · {}",
                    memory.id,
                    if memory.approved { "✓" } else { "?" },
                    memory.text,
                    memory.source.model_id().unwrap_or("—")
                );
            }
            return Ok(view);
        }
        "/show" => return Ok(view),
        _ if cmd.starts_with('/') => return Err("Неизвестная команда".into()),
        _ => {
            let model = model.ok_or("Для разговора укажите имя локальной модели при запуске")?;
            let turn = pet.prepare(rev, line)?;
            let (raw, source) = ollama(model, &turn.prompt)?;
            pet.commit_from(turn, &raw, source)?
        }
    };
    if let Some(e) = next.history.last().filter(|e| e.step == next.revision) {
        if e.kind == "tick" {
            println!("Симуляция · {}", e.message);
        }
        if !e.reply.is_empty() {
            println!("{} › {}", next.config.name, e.reply);
        }
    }
    if next
        .memories
        .first()
        .is_some_and(|m| m.step == next.revision)
    {
        println!("Новая цитата на проверке · /memory");
    }
    Ok(next)
}
fn show(view: &View) {
    println!(
        "{} · #{} · эмпатия {} · решимость {} · любопытство {} · пластичность {}",
        view.config.name,
        view.revision,
        view.traits.empathy,
        view.traits.resolve,
        view.traits.curiosity,
        view.config.plasticity
    );
}

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let path = std::path::PathBuf::from(args.next().ok_or("pet FILE.sqlite [OLLAMA_MODEL]")?);
    let model = args.next();
    let pet = if path.try_exists()? {
        Companion::open(path)?
    } else {
        let id = format!(
            "pet-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos()
        );
        Companion::create(path, &id, Config::new("Ива"))?
    };
    println!(
        "/step   /show   /name Ива   /goal …   /plasticity 50   /memory   /approve ID   /forget ID   /quit"
    );
    if let Some(m) = &model {
        println!("Ollama · {m}");
    } else {
        println!("Симуляция без модели");
    }
    show(&pet.view()?);
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        match line.trim() {
            "/quit" => break,
            "" => continue,
            text => match step(&pet, model.as_deref(), text) {
                Ok(view) => show(&view),
                Err(err) => eprintln!("{err}"),
            },
        }
    }
    Ok(())
}
