//! Desktop-only memory operations. A separate local socket frame keeps this
//! authority out of the ordinary terminal, personal HTTP and relay protocols.
//! A lost response never retries a release or changes the owner mid-command.
use super::{Host, discover, local_profile};
use crate::store::native::Failure;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::time::Duration;

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Memory,
    Release { id: String, key: String },
}

fn dispatch(host: &Host, request: Request) -> Result<Value, Failure> {
    match request {
        Request::Memory => host.desktop_memory(),
        Request::Release { id, key } => {
            let frame = json!({"route":"/release","data":{"id":id,"key":key,"confirm":true}});
            host.control_model(frame.to_string().as_bytes(), || true)
        }
    }
}

pub(super) fn handle(host: &Host, bytes: &[u8]) -> Result<Value, Failure> {
    let request = serde_json::from_slice(bytes).map_err(|_| Failure::Forbidden)?;
    dispatch(host, request)
}

fn clean(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(300).collect()
}
fn size(v: &Value) -> String {
    match v.as_u64().filter(|&n| n > 0) {
        Some(bytes) => format!("{:.1} ГиБ", bytes as f64 / 1073741824.0),
        None => "нет данных".into(),
    }
}
fn state(v: &Value) -> &'static str {
    match v.as_str() {
        Some("online") => "доступен",
        Some("offline") => "выключен",
        _ => "нет данных",
    }
}
fn describe(value: &Value, out: &mut impl Write) -> io::Result<()> {
    writeln!(
        out,
        "Kepos · ОЗУ {} · llama.cpp {} · Ollama {}",
        size(&value["total"]),
        state(&value["llama"]),
        state(&value["ollama"])
    )?;
    if value["processes"] != true {
        writeln!(out, "Список процессов недоступен.")?;
    }
    if value["busy"] == true {
        writeln!(out, "Модель занята. Дождитесь окончания работы.")?;
    }
    let rows = value["rows"].as_array().ok_or(io::ErrorKind::InvalidData)?;
    if rows.is_empty() {
        writeln!(out, "Загруженных моделей не обнаружено.")?;
    }
    for r in rows {
        let text = |key: &str| clean(r[key].as_str().unwrap_or_default());
        write!(
            out,
            "{} · {} · {} ({})",
            text("engine"),
            text("name"),
            size(&r["bytes"]),
            text("basis")
        )?;
        if r["weights"].as_u64().is_some_and(|n| n > 0) {
            write!(out, " · веса {}", size(&r["weights"]))?;
        }
        writeln!(out)?;
        if let Some(reason) = r["reason"].as_str() {
            writeln!(out, "  {}", clean(reason))?;
        } else if value["busy"] != true {
            writeln!(
                out,
                "  make unload MODEL='{}'",
                text("id").replace('\'', "'\\''")
            )?;
        }
    }
    writeln!(
        out,
        "RSS учитывает только часть памяти GPU. Размер весов отличается от расхода ОЗУ."
    )
}

fn operate(
    selection: Option<&str>,
    out: &mut impl Write,
    mut ask: impl FnMut(Request) -> io::Result<Value>,
) -> io::Result<()> {
    let snapshot = ask(Request::Memory)?;
    let Some(selection) = selection else {
        return describe(&snapshot, out);
    };
    let rows = snapshot["rows"]
        .as_array()
        .ok_or(io::ErrorKind::InvalidData)?;
    let mut matched = false;
    let mut refused = false;
    for row in rows {
        let id = row["id"].as_str().ok_or(io::ErrorKind::InvalidData)?;
        if !selection.is_empty() && id != selection {
            continue;
        }
        matched = true;
        let name = clean(row["name"].as_str().unwrap_or(id));
        if snapshot["busy"] == true || !row["reason"].is_null() {
            writeln!(out, "Пропущена · {name}")?;
            refused = true;
            continue;
        }
        let key = row["key"].as_str().ok_or(io::ErrorKind::InvalidData)?;
        let result = ask(Request::Release {
            id: id.into(),
            key: key.into(),
        })?;
        if result["released"] == true {
            writeln!(out, "Выгружена · {name}")?;
        } else {
            refused = true;
            writeln!(out, "Остановка не подтверждена · {name}")?;
        }
    }
    if matched {
        describe(&ask(Request::Memory)?, out)?;
    } else {
        describe(&snapshot, out)?;
        if !selection.is_empty() {
            return Err(io::Error::other("Укажите идентификатор из make memory."));
        }
    }
    if refused {
        return Err(io::Error::other("Часть моделей осталась в памяти."));
    }
    Ok(())
}

pub fn run(action: &str) -> io::Result<()> {
    let mut out = io::stdout().lock();
    let model = std::env::var("MODEL").unwrap_or_default();
    let selection = match action {
        "models" | "models-json" => {
            let ready =
                crate::local_http::catalog::discover().map_err(|_| io::ErrorKind::NotConnected)?;
            if action == "models-json" {
                return writeln!(out, "{}", serde_json::to_string(&ready)?);
            }
            if ready.is_empty() {
                writeln!(
                    out,
                    "Серверы не предоставили моделей. Откройте Kepos → Настройки."
                )?;
            }
            for item in ready {
                writeln!(out, "{}", clean(&item.name))?;
            }
            return Ok(());
        }
        "memory" => None,
        "unload" if !model.is_empty() => Some(model.as_str()),
        "unload-all" => Some(""),
        _ => return Err(io::Error::other("Укажите MODEL из make memory.")),
    };
    if let Some(peer) = discover(&local_profile()?)? {
        peer.set_read_timeout(Some(Duration::from_secs(30)))?;
        peer.set_write_timeout(Some(Duration::from_secs(3)))?;
        let mut peer = BufReader::new(peer);
        return operate(selection, &mut out, |request| {
            writeln!(
                peer.get_mut(),
                "models {}",
                serde_json::to_string(&request)?
            )?;
            let mut line = Vec::new();
            (&mut peer)
                .take(2 * 1024 * 1024)
                .read_until(b'\n', &mut line)?;
            if line.last() != Some(&b'\n') {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            let mut v: Value = serde_json::from_slice(&line)?;
            Ok(v["body"].take())
        });
    }
    if selection.is_none() {
        let memory = super::super::models::Models::default()
            .memory(|| false)
            .map_err(|_| io::Error::other("Не удалось получить состояние моделей."))?;
        return describe(&memory, &mut out);
    }
    let _lease = Host::acquire().map_err(|_| io::Error::other("Профиль занят или недоступен."))?;
    let host = Host::local().map_err(|_| io::Error::other("Не удалось открыть профиль."))?;
    operate(selection, &mut out, |request| {
        Ok(dispatch(&host, request).unwrap_or_else(|e| json!({"status":e.status()})))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_release_selected_fresh_models() {
        let mut sends = 0;
        let mut out = Vec::new();
        let err = operate(Some(""), &mut out, |req| {
            Ok(match req {
                Request::Memory => {
                    json!({"rows":[{"id":"a","name":"a\u{1b}","key":"a1"},{"id":"b","key":"b1","reason":"busy"}]})
                }
                Request::Release { id, key } => {
                    assert_eq!((id.as_str(), key.as_str()), ("a", "a1"));
                    sends += 1;
                    json!({"released":true})
                }
            })
        });
        assert!(err.is_err());
        assert_eq!(sends, 1);
        assert!(!out.contains(&27));
        assert!(serde_json::from_str::<Request>(r#"{"action":"load","id":"a"}"#).is_err());
        assert!(
            serde_json::from_str::<Request>(r#"{"action":"release","id":"a","key":"b","pid":14}"#)
                .is_err()
        );
    }
    #[test]
    fn no_retries_or_unintended_releases() {
        let mut sends = 0;
        for selection in [None, Some("other"), Some("a")] {
            let result = operate(selection, &mut Vec::new(), |req| match req {
                Request::Memory => Ok(json!({"rows":[{"id":"a","key":"stamped"}]})),
                Request::Release { .. } => {
                    sends += 1;
                    Err(io::ErrorKind::BrokenPipe.into())
                }
            });
            assert_eq!(result.is_ok(), selection.is_none());
        }
        assert_eq!(sends, 1);
    }
}
