//! Conservative comparison of two phases on Kepos' fixed 100 × 32 xterm PTY.
//! This observes glyph changes after one 'd' key. It cannot prove causality
//! or correct gameplay. Do not feed terminal output to a renderer or a model.

const WIDTH: usize = 100;
const HEIGHT: usize = 32;
const MAX_BYTES: usize = 32 * 1024;

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sample {
    pub before: String,
    /// Incremental output after the key and before any exit/teardown sequence.
    pub after: String,
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Observation {
    Changed {},
    Unchanged {},
    NoFrame {},
    Unsupported {},
}

pub fn compare(sample: Sample) -> Observation {
    let Sample { before, after } = sample;
    if before.len().saturating_add(after.len()) > MAX_BYTES {
        return Observation::Unsupported {};
    }
    let mut screen = Screen {
        cells: [' '; WIDTH * HEIGHT],
        row: 0,
        col: 0,
        wrap: true,
        pending_wrap: false,
        graphics: false,
    };
    if screen.apply(&before).is_none() {
        return Observation::Unsupported {};
    }
    let initial = screen.cells;
    if screen.apply(&after).is_none() {
        return Observation::Unsupported {};
    }
    if initial.iter().all(|&c| c == ' ') || screen.cells.iter().all(|&c| c == ' ') {
        return Observation::NoFrame {};
    }

    // Ignore cursor movement, repaints, erasure alone, single-cell updates
    // and a possible echo. Compare the final cells, not the bytes written.
    let mut changes = 0;
    let mut visible = false;
    for (&old, &new) in initial.iter().zip(&screen.cells) {
        if old != new {
            changes += 1;
            visible |= !matches!(new, ' ' | 'd' | 'D');
        }
    }
    if changes >= 2 && visible {
        Observation::Changed {}
    } else {
        Observation::Unchanged {}
    }
}

struct Screen {
    cells: [char; WIDTH * HEIGHT],
    row: usize,
    col: usize,
    wrap: bool,
    pending_wrap: bool,
    graphics: bool,
}

impl Screen {
    fn apply(&mut self, data: &str) -> Option<()> {
        let mut chars = data.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '\x1b' => match chars.next()? {
                    '[' => {
                        // Reject partial and unbounded control sequences.
                        let rest = chars.as_str();
                        let end = rest
                            .bytes()
                            .take(64)
                            .position(|b| (0x40..=0x7e).contains(&b))?;
                        self.csi(&rest[..end], rest.as_bytes()[end] as char)?;
                        chars = rest[end + 1..].chars();
                    }
                    '(' => {
                        self.graphics = match chars.next()? {
                            '0' => true,
                            'B' => false,
                            _ => return None,
                        }
                    }
                    '=' | '>' => {}
                    _ => return None,
                },
                '\r' | '\n' | '\x08' | '\t' => {
                    self.pending_wrap = false;
                    match ch {
                        '\r' => self.col = 0,
                        '\n' => self.next_row()?,
                        '\x08' => self.col = self.col.saturating_sub(1),
                        _ => self.col = ((self.col / 8 + 1) * 8).min(WIDTH - 1),
                    }
                }
                '\x07' => {}
                _ => {
                    if self.pending_wrap {
                        self.next_row()?;
                        self.col = 0;
                    }
                    self.cells[self.row * WIDTH + self.col] = self.glyph(ch)?;
                    self.pending_wrap = self.wrap && self.col == WIDTH - 1;
                    self.col = (self.col + 1).min(WIDTH - 1);
                }
            }
        }
        Some(())
    }

    fn next_row(&mut self) -> Option<()> {
        // Scrolling can make plain echoed input look like a moving board.
        if self.row == HEIGHT - 1 {
            return None;
        }
        self.row += 1;
        Some(())
    }

    fn glyph(&self, ch: char) -> Option<char> {
        // DEC special graphics used by curses.box(), starting at ASCII 95.
        const DEC: &str = " ◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
        if self.graphics && ('_'..='~').contains(&ch) {
            return DEC.chars().nth(ch as usize - 95);
        }
        // Single-cell repertoire for labels, boards and pieces. Refuse
        // replacement characters, combining marks and wide glyphs.
        match ch {
            ' '..='~'
            | '¡'..='¬'
            | '®'..='ɏ'
            | 'Α'..='Ρ'
            | 'Σ'..='Ͽ'
            | 'Ѐ'..='҂'
            | 'Ҋ'..='ԯ'
            | '‐'..='‧'
            | '←'..='⋿'
            | '─'..='◼'
            | '♥' => Some(ch),
            _ => None,
        }
    }

    fn csi(&mut self, args: &str, op: char) -> Option<()> {
        match (args, op) {
            ("?1049", 'h') => {
                self.cells.fill(' ');
                self.row = 0;
                self.col = 0;
                self.pending_wrap = false;
                return Some(());
            }
            ("?7", 'h' | 'l') => {
                self.wrap = op == 'h';
                self.pending_wrap = false;
                return Some(());
            }
            ("?1" | "?12" | "?25", 'h' | 'l') | ("4", 'l') => return Some(()),
            ("" | "1;32", 'r') => {
                self.row = 0;
                self.col = 0;
                self.pending_wrap = false;
                return Some(());
            }
            _ => {}
        }
        if !args.bytes().all(|b| b.is_ascii_digit() || b == b';') {
            return None;
        }
        let mut numbers = args.split(';').map(|s| {
            if s.is_empty() {
                Some(0)
            } else {
                s.parse::<u16>().ok().map(usize::from)
            }
        });
        if op == 'm' {
            // Ignore styling, but do not claim changes to concealed text.
            return numbers.all(|v| !matches!(v, None | Some(8))).then_some(());
        }
        self.pending_wrap = false;
        let param = numbers.next()??;
        let n = param.max(1);
        let line = self.row * WIDTH;
        let here = line + self.col;
        match op {
            'H' | 'f' => {
                self.row = (n - 1).min(HEIGHT - 1);
                let col = numbers.next().unwrap_or(Some(1))?;
                self.col = col.saturating_sub(1).min(WIDTH - 1);
            }
            'G' => self.col = (n - 1).min(WIDTH - 1),
            'd' => self.row = (n - 1).min(HEIGHT - 1),
            'A' => self.row = self.row.saturating_sub(n),
            'B' => self.row = (self.row + n).min(HEIGHT - 1),
            'C' => self.col = (self.col + n).min(WIDTH - 1),
            'D' => self.col = self.col.saturating_sub(n),
            'X' => self.cells[here..(here + n).min(line + WIDTH)].fill(' '),
            'J' | 'K' => {
                let (begin, end) = if op == 'J' {
                    (0, self.cells.len())
                } else {
                    (line, line + WIDTH)
                };
                match param {
                    0 => self.cells[here..end].fill(' '),
                    1 => self.cells[begin..=here].fill(' '),
                    2 => self.cells[begin..end].fill(' '),
                    _ => return None,
                }
            }
            _ => return None,
        }
        numbers.next().is_none().then_some(())
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_BYTES, Observation, Observation::*, Sample, compare};

    fn sample(before: &str, after: &str) -> Observation {
        compare(Sample {
            before: before.into(),
            after: after.into(),
        })
    }

    #[test]
    fn compares_a_curses_delta_against_the_existing_screen_and_cursor() {
        let start = "\x1b[?1049h\x1b[1;32r\x1b(B\x1b[m\x1b[4l\x1b[?7h\x1b[?1h\x1b=\x1b[?25l";
        let board = "\x1b[H\x1b[2J\x1b(0lqqk\x1b(B\x1b[11;26Hooo@";
        let before = format!("{start}{board}");
        assert_eq!(sample(&before, "\x08\x08\x08\x08 ooo@"), Changed {});
        assert_eq!(sample(&before, board), Unchanged {});
        assert_eq!(sample(&before, "\x1b[H┌──┐"), Unchanged {});
    }

    #[test]
    fn accepts_common_single_cell_unicode_and_absolute_or_relative_motion() {
        let board = "Счёт: 0 — WASD\r\n\t●●■";
        assert_eq!(sample(board, "\x1b[3D ●●■"), Changed {});
        assert_eq!(sample(board, "\x1b[2d\x1b[9G\x1b[3X●●■"), Unchanged {});
        assert_eq!(sample(board, "\x1b[2;9f\x1b[K ●●■"), Changed {});
    }

    #[test]
    fn cursor_style_echo_and_blank_frames_do_not_count_as_motion() {
        for after in [
            "",
            "d",
            "dd\r\n",
            "\x1b[Hd",
            "\x1b[2K",
            "\x1b[3;4H\x1b[?25h",
            "\x1b[31m\rboard\x1b[m",
            "\x1b[H\x1b[2Jboard",
        ] {
            assert_ne!(sample("board", after), Changed {}, "{after:?}");
        }
        assert_eq!(sample(" \x1b[3C", "next"), NoFrame {});
        assert_eq!(sample("board", "\x1b[H\x1b[2J"), NoFrame {});
        assert_eq!(sample("ABCD", "\x1b[H\x1b[Kd"), Unchanged {});
        assert_eq!(sample("ABCD", "\x1b[H\x1b[2X"), Unchanged {});
    }

    #[test]
    fn malformed_or_unsupported_sequences_never_produce_a_positive_observation() {
        for fragment in [
            "\x1b",
            "\x1b(",
            "\x1b[",
            "\x1b[1;",
            "\x1b[9999999G",
            "\x1b[2;3;4H",
            "\x1b[8m",
            "\x1b]0;title\x07",
            "\x1bP",
            "\x1b[32;100H\n",
            "a\u{301}",
            "界",
            "◾",
            "�",
        ] {
            assert_eq!(sample("board", &format!("next{fragment}")), Unsupported {});
            assert_eq!(sample(fragment, "game"), Unsupported {});
        }
    }

    #[test]
    fn caps_both_phases_in_bytes_and_bounds_cursor_arithmetic() {
        let near = "Я".repeat(MAX_BYTES / 2 - 1);
        assert_eq!(sample(&near, "abc"), Unsupported {});
        let before = format!("{}xx", "\r".repeat(MAX_BYTES - 4));
        assert_eq!(sample(&before, "yy"), Changed {});
        assert_eq!(sample(&before, "yyy"), Unsupported {});
        assert_eq!(sample("board", "\x1b[65535;65535Hxx"), Unsupported {});
        assert_eq!(sample("board", "\x1b[?7l\x1b[65535;65535Hxx"), Unchanged {});
        assert_eq!(
            sample("board", &format!("\x1b[{}H", "0".repeat(64))),
            Unsupported {}
        );
    }

    #[test]
    fn observation_contains_no_terminal_output() {
        assert_eq!(
            serde_json::to_string(&sample("private", " changed")).unwrap(),
            r#"{"type":"changed"}"#
        );
    }
}
