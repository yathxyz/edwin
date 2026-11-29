//! The native compositor's scroll offset and the text and images revealed outside the new logical viewport.

use super::model::{Face, ImagePlacement, Model, Pane, Seg};
use super::motion::Tween;
use std::ops::Range;
use std::rc::Rc;
use std::time::{Duration, Instant};

// Two vec4s per active pane in the renderer's 16 KiB uniform binding. Idle panes use no slot.
pub(super) const SCROLL_SLOTS: usize = 512;

#[derive(Default)]
pub(super) struct Scroll {
    pub(super) panes: Vec<PaneScroll>,
}

pub(super) struct PaneScroll {
    pub(super) id: u32,
    offset: Tween<1>,
    /// Pane text bounds in cells: left, top, right, bottom (excluding the modeline).
    pub(super) bounds: [i32; 4],
    pub(super) history: Vec<SavedRow>,
    pub(super) images: Vec<SavedImage>,
}

pub(super) struct SavedRow {
    /// Relative to the current viewport top, outside its text rows.
    pub(super) index: i32,
    pub(super) segments: Vec<Seg>,
    pub(super) faces: Rc<[Face]>,
}

pub(super) struct SavedImage {
    pub(super) image: ImagePlacement,
    /// Paint only the outgoing portion, in rebased cell coordinates.
    pub(super) rows: Range<i32>,
}

impl PaneScroll {
    pub(super) fn shift(&self, now: Instant) -> f32 {
        self.offset.at(now)[0]
    }
}

impl Scroll {
    pub(super) fn slot_at(&self, x: i32, y: i32) -> u32 {
        self.panes.iter().position(|p| {
            let [l, t, r, b] = p.bounds;
            l <= x && x < r && t <= y && y < b
        }).map_or(0, |i| i as u32 + 1)
    }

    pub(super) fn end(&self, now: Instant) -> Option<Instant> {
        self.panes.iter().filter_map(|p| p.offset.end(now)).max()
    }

    pub(super) fn shift(&self, id: u32, now: Instant) -> f32 {
        self.panes.iter().find(|p| p.id == id).map_or(0.0, |p| p.shift(now))
    }

    pub(super) fn update(&mut self, old: Option<&Model>, next: &Model, now: Instant, duration: Duration) {
        self.panes.retain(|p| p.offset.end(now).is_some());
        let Some(old) = old.filter(|old| {
            !duration.is_zero() && !old.scroll_blocked && !next.scroll_blocked
                && (old.cols, old.rows, &old.theme) == (next.cols, next.rows, &next.theme)
        }) else {
            self.panes.clear();
            return;
        };
        let previous = |id| old.windows.iter().find(|p| p.id == id);
        self.panes.retain(|s| next.windows.iter().find(|p| p.id == s.id).is_some_and(|p| {
            previous(p.id).and_then(|a| scroll_delta(a, p)).is_some()
        }));
        let mut old_faces: Option<Rc<[Face]>> = None;
        for pane in &next.windows {
            let Some(before) = previous(pane.id) else { continue };
            let Some(delta) = scroll_delta(before, pane).filter(|&d| d != 0) else { continue };
            let height = pane.h - 1;
            let scroll = match self.panes.iter().position(|p| p.id == pane.id) {
                Some(i) => &mut self.panes[i],
                None if self.panes.len() < SCROLL_SLOTS => {
                    let bounds = [pane.x, pane.y, pane.x + pane.w, pane.y + height];
                    self.panes.push(PaneScroll {
                        id: pane.id, bounds, offset: Tween::still([0.0], now), history: Vec::new(), images: Vec::new(),
                    });
                    self.panes.last_mut().unwrap()
                }
                None => continue,
            };
            let (delta, from) = retarget_scroll(scroll.shift(now), delta, height);
            let needed = if from > 0.0 { -(from.ceil() as i32)..0 } else { height..height + (-from).ceil() as i32 };
            scroll.history.retain_mut(|r| {
                r.index -= delta;
                needed.contains(&r.index)
            });
            // Old current rows and old history were disjoint. They stay disjoint after rebasing.
            let first = needed.start.max(-delta);
            let last = needed.end.min(height - delta);
            for index in first..last {
                let Some(row) = old.lines.get((before.y + index + delta) as usize) else { continue };
                let l = row.partition_point(|s| (s.x as i32) < before.x);
                let r = row.partition_point(|s| (s.x as i32) < before.x + before.w);
                if l != r {
                    scroll.history.push(SavedRow {
                        index,
                        segments: row[l..r].to_vec(),
                        faces: Rc::clone(old_faces.get_or_insert_with(|| Rc::from(old.faces.as_slice()))),
                    });
                }
            }
            let outgoing = pane.y + needed.start..pane.y + needed.end;
            scroll.images.retain_mut(|saved| {
                saved.image.y -= delta;
                saved.rows.start = (saved.rows.start - delta).max(outgoing.start);
                saved.rows.end = (saved.rows.end - delta).min(outgoing.end);
                !saved.rows.is_empty()
            });
            if first < last {
                let visible = pane.y + first..pane.y + last;
                for i in &old.images {
                    if before.contains_text(i.x, i.y) {
                        let y = i.y - delta;
                        let rows = y.max(visible.start)..y.saturating_add_unsigned(i.h).min(visible.end);
                        if !rows.is_empty() {
                            scroll.images.push(SavedImage {
                                image: ImagePlacement { id: i.id, x: i.x, y, w: i.w, h: i.h },
                                rows,
                            });
                        }
                    }
                }
            }
            scroll.offset = Tween::still([from], now);
            scroll.offset.retarget([0.0], now, duration);
        }
        self.panes.retain(|p| p.offset.end(now).is_some());
    }
}

fn scroll_delta(old: &Pane, new: &Pane) -> Option<i32> {
    if !old.same_space(new) || new.h <= 1 || new.w <= 0 {
        return None;
    }
    let (a, b) = (old.scroll.as_ref()?, new.scroll.as_ref()?);
    if (a.version, a.folds, a.text_x, a.text_w, a.horizontal) != (b.version, b.folds, b.text_x, b.text_w, b.horizontal) {
        return None;
    }
    row_delta(&a.keys, &b.keys, new.h - 1)
}

fn row_delta(old: &[[u64; 2]], new: &[[u64; 2]], height: i32) -> Option<i32> {
    let (a, b) = (old.first()?, new.first()?);
    if let Ok(i) = old.binary_search(b) {
        Some(i as i32)
    } else if let Ok(i) = new.binary_search(a) {
        Some(-(i as i32))
    } else if old.last()? < b {
        Some(height)
    } else if new.last()? < a {
        Some(-height)
    } else {
        None // Overlap without agreeing on row boundaries: a reflow, not a translation.
    }
}

/// Preserve the fractional offset when a second jump comes in. Rebase by a whole number of rows
/// so the already visible outgoing text does not jump; never travel more than one viewport.
fn retarget_scroll(offset: f32, delta: i32, height: i32) -> (i32, f32) {
    let bound = height as f32;
    let delta = delta.clamp((-bound - offset).ceil() as i32, (bound - offset).floor() as i32);
    (delta, offset + delta as f32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapped_rows_count_as_rows_and_distant_jumps_are_bounded() {
        let old = [[100, 0], [100, 1], [100, 2], [120, 0]];
        let down = [[100, 2], [120, 0], [140, 0], [160, 0]];
        let far = [[1300, 0], [1320, 0], [1340, 0], [1360, 0]];
        assert_eq!(row_delta(&old, &down, 4), Some(2));
        assert_eq!(row_delta(&down, &old, 4), Some(-2));
        assert_eq!(row_delta(&old, &far, 4), Some(4));
        assert_eq!(row_delta(&far, &old, 4), Some(-4));
        assert_eq!(row_delta(&old, &[[115, 0], [125, 0]], 4), None);
    }

    #[test]
    fn outgoing_images_preserve_only_the_rows_the_old_pane_showed() {
        let model = |first, images| -> Model {
            serde_json::from_value(serde_json::json!({
                "cols": 10, "rows": 7, "images": images,
                "windows": [{
                    "id": 2, "x": 1, "y": 1, "w": 8, "h": 5, "buffer": "note",
                    "scroll": { "bufferId": "note", "version": 0, "folds": 0,
                        "textX": 1, "textW": 8, "horizontal": 0,
                        "keys": [[first, 0], [first + 1, 0], [first + 2, 0], [first + 3, 0]] }
                }],
            })).unwrap()
        };
        let old = model(3, serde_json::json!([{"id": 10, "x": 2, "y": 3, "w": 4, "h": 4}]));
        let next = model(1, serde_json::json!([]));
        let now = Instant::now();
        let mut scroll = Scroll::default();
        scroll.update(Some(&old), &next, now, Duration::from_millis(100));
        assert_eq!(scroll.panes[0].images.len(), 1);
        let saved = &scroll.panes[0].images[0];
        assert_eq!((saved.image.id, saved.image.y, saved.image.h), (10, 5, 4));
        assert_eq!(saved.rows, 5..7);
    }

    #[test]
    fn scroll_retargets_with_a_continuous_fractional_offset_and_bounded_tail() {
        let (d, from) = retarget_scroll(1.25, -2, 8);
        assert_eq!((d, from), (-2, -0.75));
        // An old row at y=2 is still at y=3.25 after rebasing into the new pane.
        assert_eq!(2.0 - d as f32 + from, 3.25);
        assert_eq!(retarget_scroll(1.25, 8, 8), (6, 7.25));
        assert_eq!(retarget_scroll(-1.25, -8, 8), (-6, -7.25));
    }
}
