//! The offline player owns only a seed, a clock and one generated page.
//! Card selection lives in kepos-core so all front ends agree on the sequence.
use kepos_core::art::{Card, DURATION_SECS, card};
use std::time::Duration;

pub const PERIOD: Duration = Duration::from_secs(DURATION_SECS as u64);

// Linear RGB, shared by the type and the corresponding magnetic field.
const PALETTE: [[f32; 3]; 6] = [
    [0.20, 0.87, 0.73],
    [0.98, 0.51, 0.24],
    [0.36, 0.67, 1.00],
    [0.69, 0.52, 1.00],
    [0.88, 0.76, 0.31],
    [0.98, 0.42, 0.51],
];

pub struct Playback {
    seed: u32,
    index: u32,
    previous: [f32; 3],
    revealed: bool,
    pub card: Card,
    pub elapsed: Duration,
    pub paused: bool,
}

impl Playback {
    pub fn new(seed: u32) -> Self {
        let card = card(seed, 0);
        Self {
            seed,
            index: 0,
            previous: PALETTE[card.accent as usize],
            revealed: false,
            card,
            elapsed: Duration::ZERO,
            paused: false,
        }
    }

    pub fn accent(&self) -> [f32; 3] {
        let target = PALETTE[self.card.accent as usize];
        let t = (self.ink_time() / 1.5).min(1.0);
        std::array::from_fn(|i| self.previous[i] + (target[i] - self.previous[i]) * t)
    }

    /// Manual turns on pause reveal the text without spending any clock time.
    pub fn ink_time(&self) -> f32 {
        if self.revealed {
            PERIOD.as_secs_f32() / 2.0
        } else {
            self.elapsed.as_secs_f32()
        }
    }

    fn seek(&mut self, index: u32, elapsed: Duration) {
        self.previous = self.accent();
        self.revealed = self.paused;
        self.index = index;
        self.card = card(self.seed, index);
        self.elapsed = elapsed;
    }

    pub fn turn(&mut self, next: bool) -> bool {
        let index = if next {
            self.index.wrapping_add(1)
        } else {
            self.index.saturating_sub(1)
        };
        if index == self.index {
            return false;
        }
        self.seek(index, Duration::ZERO);
        true
    }

    /// Keep the clock independent of rendering speed. Skip missed cards in O(1).
    pub fn advance(&mut self, delta: Duration) -> bool {
        if self.paused {
            return false;
        }
        let total = self.elapsed.saturating_add(delta);
        let pages = total.as_secs() / PERIOD.as_secs();
        if pages == 0 {
            self.elapsed = total;
            return false;
        }
        let remainder = Duration::new(total.as_secs() % PERIOD.as_secs(), total.subsec_nanos());
        self.seek(self.index.wrapping_add(pages as u32), remainder);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_boundary_and_slow_frames_keep_the_sequence_in_sync() {
        let mut player = Playback::new(27);
        let tick = Duration::from_millis(1);
        assert!(!player.advance(PERIOD - tick));
        let previous = player.accent();
        assert!(player.advance(tick));
        assert_eq!(player.accent(), previous);
        assert_eq!(player.card, card(27, 1));
        assert!(player.advance(PERIOD * 3 + tick));
        assert_eq!(player.card, card(27, 4));
        assert_eq!(player.elapsed, tick);
    }

    #[test]
    fn paused_pages_do_not_advance_and_can_be_read_when_stepping() {
        let mut player = Playback::new(u32::MAX);
        player.advance(Duration::from_secs(2));
        assert!(!player.turn(false));
        assert_eq!(player.index, 0);
        player.paused = true;
        assert!(!player.advance(PERIOD * 5));
        assert_eq!(player.elapsed, Duration::from_secs(2));
        player.turn(true);
        assert_eq!(player.card, card(u32::MAX, 1));
        assert_eq!(player.elapsed, Duration::ZERO);
        assert_eq!(player.ink_time(), PERIOD.as_secs_f32() / 2.0);
        player.turn(false);
        assert!(player.paused);
        assert_eq!(player.card, card(u32::MAX, 0));
        player.paused = false;
        assert!(!player.advance(PERIOD / 2));
        assert!(player.advance(PERIOD / 2));
        assert_eq!(player.ink_time(), 0.0);
        assert_eq!(player.index, 1);
    }
}
