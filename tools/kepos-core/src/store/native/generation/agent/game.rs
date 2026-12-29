//! Interactive smoke tests are limited to new Python terminal game drafts.
//! The relay alone writes offsets. Never expose captured frames to the model.
use super::check;
use crate::screen::{self, Observation};
use regex::Regex;
use std::{path::Path, sync::LazyLock};

pub(in crate::store::native) fn available() -> bool {
    cfg!(target_os = "macos")
        && Path::new("/usr/bin/sandbox-exec").is_file()
        && Path::new("/bin/ps").is_file()
        && check::python_runtime().is_some()
}

pub(super) fn terminal(name: &str, request: &str) -> bool {
    static EXCLUDE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)tkinter|pygame|графическ|\bGUI\b").unwrap());
    static TERMINAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)терминал|консол|клавиш|\b(?:terminal|console|keyboard|curses)\b").unwrap()
    });
    static GAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)игр[ауыеой]|играть|\bgame\b").unwrap());
    static SNAKE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)змейк[аиеуой]|\bsnake\b").unwrap());
    if !name.to_ascii_lowercase().ends_with(".py") {
        return false;
    }
    let task = request.replace(name, "");
    !EXCLUDE.is_match(&task)
        && (SNAKE.is_match(&task) || TERMINAL.is_match(&task) && GAME.is_match(&task))
}

pub(super) fn method(error: &str) -> Option<&str> {
    static ARITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^TypeError: (?:\w+\.)*(\w+)\(\) takes 0 positional arguments but 1 was given$")
            .unwrap()
    });
    Some(ARITY.captures(error)?.get(1)?.as_str())
}

pub(super) fn compare(data: &[u8], offsets: &[u8]) -> Result<(), &'static str> {
    const MISSING: &str = "Игра завершилась до проверки клавиш D и Q. Ждите ввода в игровом цикле.";
    const INVALID: &str =
        "Не удалось прочитать кадры игры. Используйте компактное поле и обычные символы curses.";
    let (a, b) = std::str::from_utf8(offsets)
        .ok()
        .and_then(|s| s.strip_suffix('\n'))
        .and_then(|s| s.split_once(' '))
        .ok_or(MISSING)?;
    let first = a.parse::<usize>().map_err(|_| INVALID)?;
    let end = b.parse::<usize>().map_err(|_| INVALID)?;
    if first == 0 || end < first || end > data.len() || end > 32768 {
        return Err(INVALID);
    }
    let sample = screen::Sample {
        before: std::str::from_utf8(&data[..first])
            .map_err(|_| INVALID)?
            .into(),
        after: std::str::from_utf8(&data[first..end])
            .map_err(|_| INVALID)?
            .into(),
    };
    match screen::compare(sample) {
        Observation::Changed {} => Ok(()),
        Observation::Unchanged {} => {
            Err("После D поле не изменилось. Проверьте ввод, движение и refresh().")
        }
        Observation::NoFrame {} => {
            Err("Нужен видимый кадр до и после D. Вызовите refresh() после отрисовки.")
        }
        Observation::Unsupported {} => Err(INVALID),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_terminal_game_and_authenticated_frame_pair_qualify() {
        assert!(!terminal("snake.py", "Создай файл snake.py"));
        assert!(!terminal("demo.py", "Создай змейку на pygame"));
        assert!(terminal("demo.py", "Создай игру в терминале на Python"));
        assert!(compare(b"ab\rxy", b"2 5\n").is_ok());
        assert!(compare(b"ab\rxy", b"2 2\n").is_err());
        assert!(compare(b"ab\rxy", b"2 7\n").is_err());
        assert!(compare(b"ab\rxy", b"").is_err());
        assert_eq!(
            method("TypeError: Game.clear_lines() takes 0 positional arguments but 1 was given"),
            Some("clear_lines")
        );
        assert_eq!(
            method("TypeError: Game.clear_lines() takes 0 positional arguments but 1 was given!"),
            None
        );
    }
}
