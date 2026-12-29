//! The whole page is laid out before any ink appears. Revealing a letter
//! changes only its opacity, never the positions of earlier words or verses.
use super::{ADVANCE, Color, Paint};
use crate::art::{PERIOD, Playback};

// Linear RGB. Match the edges of fs_scene exactly, including in wireframe.
const PAPER: Color = [0.0014, 0.0024, 0.0051, 1.0];

fn wrap(text: &str, columns: usize) -> Vec<&str> {
    let mut lines = Vec::new();
    for mut line in text.split('\n') {
        while let Some((end, _)) = line.char_indices().nth(columns.max(1)) {
            let word = line[..end].rfind(char::is_whitespace);
            let stop = if line[end..].starts_with(char::is_whitespace) {
                end
            } else {
                word.filter(|&pos| pos > 0).unwrap_or(end)
            };
            lines.push(line[..stop].trim_end());
            line = line[stop..].trim_start();
        }
        lines.push(line);
    }
    lines
}

fn fade(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

impl Paint<'_> {
    pub(super) fn page(&mut self, area: [f32; 4], show: &Playback) {
        self.solid(area, PAPER);
        let [left, top, width, height] = area;
        if width < 40.0 || height < 40.0 {
            return;
        }
        let card = &show.card;
        let ink = show.accent();
        let topic = card.topic.to_uppercase();
        let available = (width * 0.82).min(610.0);
        let base = (available / 23.0).clamp(13.0, 24.0);
        let columns = |size: f32| (available / (base * size * ADVANCE)) as usize;
        let title = wrap(&card.title, columns(1.55));
        let body = wrap(&card.body, columns(1.0));
        let source = wrap(&card.source, columns(0.74));
        // Vertical rhythm in ems: topic, title, body and attribution.
        let title_y = 2.0;
        let body_y = title_y + title.len() as f32 * 1.95 + 0.92;
        let source_y = body_y + body.len() as f32 * 1.53 + 1.08;
        let total = source_y + source.len() as f32 * 1.1;
        let em = base.min(height * 0.88 / total);
        let x = left + (width - available) * 0.5;
        let y = top + (height - total * em) * 0.5;
        let elapsed = show.elapsed.as_secs_f32();
        let t = show.ink_time();
        let duration = PERIOD.as_secs_f32();
        let alpha = fade((duration - elapsed) / 0.72);
        let accent = [ink[0], ink[1], ink[2], alpha];

        // The small moving stroke marks time without adding a clock or buttons.
        let axis = y + 0.36 * em;
        self.solid(
            [x, axis, em * 2.1, 1.0],
            [ink[0], ink[1], ink[2], 0.18 * alpha],
        );
        self.solid([x, axis, em * 2.1 * (elapsed / duration), 1.0], accent);
        if show.paused {
            for dx in [0.0, 0.24] {
                self.solid([x + dx * em, y, em * 0.11, em * 0.7], accent);
            }
        }
        let topic_size = (em * 0.68)
            .min((available - 2.9 * em).max(0.0) / topic.chars().count().max(1) as f32 / 0.82);
        for (i, c) in topic.chars().enumerate() {
            self.glyph(
                x + 2.9 * em + i as f32 * topic_size * 0.82,
                y,
                topic_size,
                c,
                accent,
            );
        }
        for (i, line) in title.iter().enumerate() {
            self.text(
                x,
                y + em * (title_y + i as f32 * 1.95),
                em * 1.55,
                line,
                [0.86, 0.89, 0.88, alpha * fade(t / 0.55)],
                available + 0.5,
            );
        }

        // Even long cards finish before half-time, leaving time to read.
        let count = body
            .iter()
            .map(|line| line.chars().count() + 1)
            .sum::<usize>();
        let step = (8.5 / count as f32).min(0.062);
        let mut at = 0.65;
        for (i, line) in body.iter().enumerate() {
            let baseline = y + em * (body_y + i as f32 * 1.53);
            for (j, c) in line.chars().enumerate() {
                let opacity = alpha * fade((t - at) / 0.18);
                if opacity > 0.0 {
                    self.glyph(
                        x + j as f32 * em * ADVANCE,
                        baseline,
                        em,
                        c,
                        [0.62, 0.69, 0.72, opacity],
                    );
                }
                at += step;
            }
            at += step;
        }
        for (i, line) in source.iter().enumerate() {
            self.text(
                x,
                y + em * (source_y + i as f32 * 1.1),
                em * 0.74,
                line,
                [0.26, 0.34, 0.38, alpha * fade((t - at) / 0.56)],
                available + 0.5,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hud::{HudInfo, Instance, scene_rect};
    use std::time::Duration;

    #[test]
    fn word_wrap_preserves_cyrillic_lines_and_splits_oversized_words_safely() {
        assert_eq!(
            wrap("Снег идёт\n\nТёмный лёд", 6),
            ["Снег", "идёт", "", "Тёмный", "лёд"]
        );
        assert_eq!(wrap("Абвгдеёж", 3), ["Абв", "где", "ёж"]);
        assert_eq!(wrap("Я и ты", 3), ["Я и", "ты"]);
    }

    fn page(show: &Playback, size: [u32; 2]) -> Vec<Instance> {
        let viewport = scene_rect(size, 1.0, true);
        let mut output = Vec::new();
        let mut targets = Vec::new();
        let info = HudInfo {
            art: Some(show),
            ..Default::default()
        };
        Paint {
            size: size.map(|v| v as f32),
            output: &mut output,
            targets: &mut targets,
        }
        .panel(viewport.map(|v| v as f32), &[], &info);
        assert!(targets.is_empty());
        output
    }

    #[test]
    fn art_has_no_controls_and_reveals_a_stable_untruncated_page() {
        let mut show = Playback::new(42);
        for _ in 0..24 {
            for size in [[1140, 690], [390, 650], [800, 390], [1920, 1080]] {
                show.elapsed = Duration::from_secs(2);
                let early = page(&show, size);
                show.elapsed = PERIOD / 2;
                let full = page(&show, size);
                let glyphs = full.iter().filter(|v| v[6] > 0.0).count();
                let c = &show.card;
                let expected = [&c.topic, &c.title, &c.body, &c.source]
                    .iter()
                    .flat_map(|s| s.chars())
                    .filter(|c| !c.is_whitespace())
                    .count();
                assert_eq!(glyphs, expected);
                assert!(full.iter().all(|v| v[0] >= 0.0
                    && v[1] >= 0.0
                    && v[0] + v[2] <= 1.001
                    && v[1] + v[3] <= 1.001));
                for letter in early.iter().filter(|v| v[6] > 0.0 && v[11] > 0.0) {
                    assert!(full.iter().any(|v| v[..8] == letter[..8]));
                }
            }
            show.turn(true);
        }
    }
}
