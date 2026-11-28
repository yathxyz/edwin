//! Presentation-only animation in cell units. The editor model is always the destination.

use std::time::{Duration, Instant};

pub(super) struct Tween<const N: usize> {
    from: [f32; N],
    to: [f32; N],
    start: Instant,
    duration: Duration,
}

impl<const N: usize> Tween<N> {
    pub(super) fn still(value: [f32; N], now: Instant) -> Self {
        Self { from: value, to: value, start: now, duration: Duration::ZERO }
    }

    pub(super) fn end(&self, now: Instant) -> Option<Instant> {
        let end = self.start + self.duration;
        (now < end).then_some(end)
    }

    pub(super) fn at(&self, now: Instant) -> [f32; N] {
        self.sample(now, |t| 1.0 - (1.0 - t).powi(3))
    }

    fn sample(&self, now: Instant, ease: impl FnOnce(f32) -> f32) -> [f32; N] {
        if self.end(now).is_none() {
            return self.to;
        }
        let t = ease(now.saturating_duration_since(self.start).as_secs_f32() / self.duration.as_secs_f32());
        std::array::from_fn(|i| self.from[i] + (self.to[i] - self.from[i]) * t)
    }

    pub(super) fn retarget(&mut self, to: [f32; N], now: Instant, duration: Duration) {
        self.retarget_from(self.at(now), to, now, duration);
    }

    fn retarget_from(&mut self, from: [f32; N], to: [f32; N], now: Instant, duration: Duration) {
        if duration.is_zero() || from == to {
            *self = Self::still(to, now);
        } else if self.to != to {
            *self = Self { from, to, start: now, duration };
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Shape { Box, Bar, Underline, Half, Hollow }

impl Shape {
    pub(super) fn new(shape: &str, focused: bool) -> Self {
        match (shape, focused) {
            ("box", true) => Self::Box,
            ("bar", true) => Self::Bar,
            ("hbar", true) => Self::Underline,
            ("half", true) => Self::Half,
            _ => Self::Hollow,
        }
    }

    fn mix(self) -> [f32; 4] {
        [Self::Bar, Self::Underline, Self::Half, Self::Hollow].map(|s| f32::from(self == s))
    }
}

pub(super) struct CursorMotion {
    head: Tween<2>,
    tail: Tween<2>,
    shape: Tween<4>,
}

pub(super) struct CursorFrame {
    pub(super) head: [f32; 2],
    pub(super) tail: [f32; 2],
    pub(super) shape: [f32; 4],
    pub(super) end: Option<Instant>,
}

impl CursorMotion {
    pub(super) fn new(pos: [f32; 2], shape: Shape, now: Instant) -> Self {
        Self { head: Tween::still(pos, now), tail: Tween::still(pos, now), shape: Tween::still(shape.mix(), now) }
    }

    /// Move the tween into the new viewport's coordinate space without moving it on screen.
    pub(super) fn rebase_y(&mut self, dy: f32) {
        self.head.from[1] += dy;
        self.head.to[1] += dy;
        self.tail.from[1] += dy;
        self.tail.to[1] += dy;
    }

    /// A tap of an Insert key (including a wide glyph) should never leave the caret behind the text.
    pub(super) fn update(&mut self, pos: [f32; 2], shape: Shape, now: Instant, duration: Duration) {
        let [x, y] = self.head.to;
        let typing = shape == Shape::Bar && self.shape.to == shape.mix() && pos[1] == y
            && (1.0..=2.0).contains(&(pos[0] - x).abs());
        let travel = if typing { Duration::ZERO } else { duration };
        self.head.retarget(pos, now, travel);
        self.tail.retarget_from(self.tail_at(now), pos, now, travel);
        self.shape.retarget(shape.mix(), now, duration);
    }

    fn tail_at(&self, now: Instant) -> [f32; 2] {
        self.tail.sample(now, |t| t * t * (3.0 - 2.0 * t))
    }

    pub(super) fn frame(&self, now: Instant) -> CursorFrame {
        CursorFrame { head: self.head.at(now), tail: self.tail_at(now), shape: self.shape.at(now),
            end: self.head.end(now).max(self.tail.end(now)).max(self.shape.end(now)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interpolation_is_eased_and_elapsed_time_only() {
        let start = Instant::now();
        let mut motion = Tween::still([1.0, 2.0], start);
        motion.retarget([9.0, 6.0], start, Duration::from_millis(80));
        assert_eq!(motion.at(start), [1.0, 2.0]);
        assert_eq!(motion.at(start + Duration::from_millis(40)), [8.0, 5.5]);
        let dropped = start + Duration::from_millis(121);
        assert_eq!(motion.at(dropped), [9.0, 6.0]);
        assert_eq!(motion.end(dropped), None);
    }

    #[test]
    fn retarget_keeps_the_current_sample_and_duplicate_targets_do_not_extend_it() {
        let start = Instant::now();
        let duration = Duration::from_millis(80);
        let mid = start + duration / 2;
        let mut cursor = CursorMotion::new([0.0, 0.0], Shape::Box, start);
        cursor.update([16.0, 8.0], Shape::Underline, start, duration);
        let before = cursor.frame(mid);
        assert_eq!(before.head, [14.0, 7.0]);
        assert_eq!(before.tail, [8.0, 4.0]);
        assert_eq!(before.shape, [0.0, 0.875, 0.0, 0.0]);
        cursor.update([2.0, 4.0], Shape::Bar, mid, duration);
        let after = cursor.frame(mid);
        assert_eq!(after.head, before.head);
        assert_eq!(after.tail, before.tail);
        assert_eq!(after.shape, before.shape);
        cursor.update([2.0, 4.0], Shape::Bar, mid + duration / 2, duration);
        let end = cursor.frame(mid + duration);
        assert_eq!(end.head, [2.0, 4.0]);
        assert_eq!(end.tail, end.head);
        assert_eq!(end.shape, Shape::Bar.mix());
        assert_eq!(end.end, None);
    }

    #[test]
    fn idle_disabled_and_insert_steps_do_not_request_frames() {
        let now = Instant::now();
        let mut cursor = CursorMotion::new([0.0, 0.0], Shape::Box, now);
        assert_eq!(cursor.frame(now).end, None);
        cursor.update([20.0, 6.0], Shape::Bar, now, Duration::ZERO);
        let disabled = cursor.frame(now);
        assert_eq!(disabled.head, [20.0, 6.0]);
        assert_eq!(disabled.shape, Shape::Bar.mix());
        assert_eq!(disabled.end, None);
        cursor.update([22.0, 6.0], Shape::Bar, now, Duration::from_millis(80));
        assert_eq!(cursor.frame(now).head, [22.0, 6.0]);
        assert_eq!(cursor.frame(now).end, None);
    }
}
