//! Brief background fades. Neither changes the glyphs, hit targets, active pane, or region.

use super::model::{color, Model, Pane, Rgba};
use super::motion::Tween;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Fades {
    selection: Option<Tween<1>>,
    focus: Option<Tween<1>>,
    // The active-modeline weight of each transitioning pane at the start of the current timeline.
    focus_from: Vec<(u32, f32)>,
    pub(super) released: Vec<Band>,
}

pub(super) struct Band {
    pane: u32,
    pub(super) x: i32,
    pub(super) y: i32,
    pub(super) w: u32,
    pub(super) color: Rgba,
}

impl Fades {
    pub(super) fn end(&self, now: Instant) -> Option<Instant> {
        self.selection.as_ref().and_then(|t| t.end(now))
            .max(self.focus.as_ref().and_then(|t| t.end(now)))
    }

    pub(super) fn weights(&self, now: Instant) -> [f32; 2] {
        [self.selection.as_ref().map_or(1.0, |t| t.at(now)[0]),
            self.focus.as_ref().map_or(1.0, |t| t.at(now)[0])]
    }

    pub(super) fn focus_from(&self, pane: &Pane) -> Option<f32> {
        self.focus_from.iter().find(|(id, _)| *id == pane.id)
            .map(|&(_, active)| if pane.selected { active } else { 1.0 - active })
    }

    pub(super) fn update(
        &mut self, old: Option<&Model>, new: &Model, now: Instant, selection_ms: Duration, focus_ms: Duration,
    ) {
        let Some(old) = old.filter(|m| (m.cols, m.rows, &m.theme) == (new.cols, new.rows, &new.theme)) else {
            *self = Self::default();
            return;
        };
        self.update_selection(old, new, now, selection_ms);
        self.update_focus(old, new, now, focus_ms);
    }

    fn update_selection(&mut self, old: &Model, new: &Model, now: Instant, duration: Duration) {
        if duration.is_zero() || old.scroll_blocked || new.scroll_blocked {
            self.selection = None;
            self.released.clear();
            return;
        }
        let had = old.faces.iter().any(|f| f.selection_base.is_some());
        let has = new.faces.iter().any(|f| f.selection_base.is_some());
        let stable = |p: &Pane| new.windows.iter().any(|n| p.same_space(n) && p.scroll == n.scroll);
        if had && !has {
            // Do not leave stale selection marks behind when a buffer, text or viewport changed.
            self.released.clear();
            for (y, row) in old.lines.iter().enumerate() {
                for s in row {
                    let Some(f) = old.faces.get(s.f).filter(|f| f.selection_base.is_some()) else { continue };
                    let Some(pane) = old.windows.iter().find(|p| p.contains_text(s.x as i32, y as i32)) else { continue };
                    if stable(pane) {
                        if let Some(color) = color(f.bg.as_deref()) {
                            self.released.push(Band { pane: pane.id, x: s.x as i32, y: y as i32, w: s.w, color });
                        }
                    }
                }
            }
        } else if has {
            self.released.clear();
        } else if !self.released.is_empty() {
            self.released.retain(|b| old.windows.iter().find(|p| p.id == b.pane).is_some_and(stable));
        }
        if !has && self.released.is_empty() {
            self.selection = None;
        } else if had != has {
            let t = self.selection.get_or_insert_with(|| Tween::still([f32::from(had)], now));
            t.retarget([f32::from(has)], now, duration);
        } else if self.selection.as_ref().is_some_and(|t| t.end(now).is_none()) {
            self.selection = None;
            self.released.clear();
        }
    }

    fn update_focus(&mut self, old: &Model, new: &Model, now: Instant, duration: Duration) {
        if duration.is_zero() || self.focus.as_ref().is_some_and(|t| t.end(now).is_none()) {
            self.focus = None;
            self.focus_from.clear();
        }
        let selected = |m: &Model| m.windows.iter().find(|p| p.selected).map(|p| p.id);
        let compatible = |p: &Pane| old.windows.iter().find(|o| p.same_space(o));
        if selected(old) == selected(new) || duration.is_zero() {
            self.focus_from.retain(|(id, _)| new.windows.iter().any(|p| p.id == *id && compatible(p).is_some()));
            if self.focus_from.is_empty() {
                self.focus = None;
            }
            return;
        }
        let progress = self.weights(now)[1];
        let prior = std::mem::take(&mut self.focus_from);
        for p in &new.windows {
            let Some(o) = compatible(p) else { continue };
            let prev = f32::from(o.selected);
            let from = prior.iter().find(|(id, _)| *id == o.id)
                .map_or(prev, |&(_, f)| f + (prev - f) * progress);
            if from != f32::from(p.selected) {
                self.focus_from.push((p.id, from));
            }
        }
        self.focus = (!self.focus_from.is_empty()).then(|| {
            let mut t = Tween::still([0.0], now);
            t.retarget([1.0], now, duration);
            t
        });
    }
}
