//! Fonts for the window: one monospaced family on a grid of cells, shaped and rasterized by cosmic-text (which
//! falls back to other system fonts for characters the family lacks, CJK and emoji among them).
//!
//! The family is EDWIN_FONT ("Family Name 14", the size in points optional), else the first of JetBrains Mono
//! (the page's font), its Nerd Font build, DejaVu Sans Mono and Liberation Mono found, else the system's
//! monospace. Cells are the family's advance wide and EDWIN_LINE_HEIGHT (1.5, the page's) times the size high.

use cosmic_text::{
    Attrs, Buffer, CacheKey, Family, FontSystem, Metrics, Shaping, Style, SwashCache, SwashContent,
    Weight,
};
use std::borrow::Cow;
use std::hash::{BuildHasher, RandomState};
use std::iter::{Enumerate, Peekable};
use std::ops::Range;
use std::rc::Rc;
use std::str::CharIndices;

pub const BOLD: u8 = 1;
pub const ITALIC: u8 = 2;
pub const MEDIUM: u8 = 4;

/// A glyph relative to the top left of its cell or segment (before the raster's own offset).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Glyph {
    pub key: CacheKey,
    pub x: i32,
    pub y: i32,
}

/// The independent shape at the cursor is marked for the renderer's cursor foreground mask.
#[derive(Default)]
pub struct ShapedRun {
    pub glyphs: Vec<Glyph>,
    pub cursor_glyphs: Range<usize>,
    pub cursor_w: Option<u32>,
}

/// Cell offsets relative to the segment. Only the active caret supplies a foreground mask.
#[derive(Clone, Copy, Default)]
pub struct Carets<'a> {
    pub cursor: Option<u32>,
    /// In ascending order.
    pub ghosts: &'a [u32],
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct RunOptions {
    w: u32,
    style: u8,
    cursor: Option<u32>,
    ligatures: bool,
}

struct CachedRun {
    text: Box<str>,
    widths: Box<[u8]>,
    ghosts: Box<[u32]>,
    options: RunOptions,
    shaped: Rc<ShapedRun>,
}

struct CachedCell {
    text: Box<str>,
    style: u8,
    glyphs: Vec<Glyph>,
}

// Direct-mapped caches: cost to look up an unchanged run is one borrowed hash and comparison.
// Large results still draw normally, but do not take up permanent cache space.
const RUN_SLOTS: usize = 2048;
const RUN_INPUT_LIMIT: usize = 1024;
const RUN_GLYPH_LIMIT: usize = 256;
const CELL_SLOTS: usize = 1024;
const CELL_INPUT_LIMIT: usize = 64;
const CELL_GLYPH_LIMIT: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Cell {
    start: usize,
    end: usize,
    x: u32,
    w: u32,
}

/// The model's byte-to-cell map. Width-zero scalars stay with their preceding cell, and
/// a segment whose nominal widths do not fit is laid out one cell per group.
#[derive(Clone)]
struct Grid<'a> {
    chars: Peekable<Enumerate<CharIndices<'a>>>,
    widths: &'a [u8],
    len: usize,
    x: u32,
    unit: bool,
}

impl<'a> Grid<'a> {
    fn new(text: &'a str, widths: &'a [u8], w: u32) -> Self {
        let chars = text.char_indices().enumerate().peekable();
        let unit = widths.is_empty()
            || chars
                .clone()
                .map(|(i, _)| {
                    let w = widths.get(i).copied().unwrap_or(1);
                    u32::from(if i == 0 { w.max(1) } else { w })
                })
                .sum::<u32>()
                != w;
        Self {
            chars,
            widths,
            len: text.len(),
            x: 0,
            unit,
        }
    }
}

impl Iterator for Grid<'_> {
    type Item = Cell;

    fn next(&mut self) -> Option<Self::Item> {
        let (i, (start, _)) = self.chars.next()?;
        let w = if self.unit {
            1
        } else {
            u32::from(self.widths.get(i).copied().unwrap_or(1).max(1))
        };
        while self.chars.peek().is_some_and(|(i, _)| self.widths.get(*i) == Some(&0)) {
            self.chars.next();
        }
        let end = self.chars.peek().map_or(self.len, |(_, (at, _))| *at);
        let cell = Cell {
            start,
            end,
            x: self.x,
            w,
        };
        self.x += w;
        Some(cell)
    }
}

/// A glyph's pixels: RGBA, white with coverage in alpha for an outline, the colours for an emoji.
pub struct Raster {
    pub left: i32,
    pub top: i32,
    pub w: u32,
    pub h: u32,
    pub color: bool,
    pub rgba: Vec<u8>,
}

pub struct Text {
    fs: FontSystem,
    swash: SwashCache,
    family: Option<String>,
    pub px: f32,
    pub(super) line_ratio: f32,
    pub cell_w: u32,
    pub cell_h: u32,
    /// The baseline's distance from the top of a cell.
    pub baseline: f32,
    hash: RandomState,
    runs: Box<[Option<CachedRun>]>,
    cells: Box<[Option<CachedCell>]>,
    /// The system has no fonts at all (cosmic-text would panic shaping): the window does not open.
    pub empty: bool,
}

const PREFERRED: &[&str] = &[
    "JetBrains Mono",
    "JetBrainsMono Nerd Font Mono",
    "JetBrainsMono Nerd Font",
    "DejaVu Sans Mono",
    "Liberation Mono",
];

/// EDWIN_FONT as (family, points): "Iosevka 13" or "Iosevka" or "13".
pub fn font_setting() -> (Option<String>, Option<f32>) {
    let Ok(v) = std::env::var("EDWIN_FONT") else {
        return (None, None);
    };
    let v = v.trim();
    match v.rsplit_once(' ') {
        Some((fam, n)) if n.parse::<f32>().is_ok() => {
            (Some(fam.trim().to_string()), n.parse().ok())
        }
        _ if v.parse::<f32>().is_ok() => (None, v.parse().ok()),
        _ if v.is_empty() => (None, None),
        _ => (Some(v.to_string()), None),
    }
}

impl Text {
    /// Fonts at PX pixels: the family asked for (or the first preferred one installed).
    pub fn new(wanted: Option<&str>, px: f32) -> Text {
        let fs = FontSystem::new();
        let has = |name: &str| {
            fs.db()
                .faces()
                .any(|f| f.families.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)))
        };
        let family = wanted
            .filter(|w| has(w))
            .map(str::to_string)
            .or_else(|| PREFERRED.iter().find(|n| has(n)).map(|n| n.to_string()));
        let mut t = Text {
            fs,
            swash: SwashCache::new(),
            family,
            px,
            line_ratio: std::env::var("EDWIN_LINE_HEIGHT")
                .ok()
                .and_then(|v| v.parse::<f32>().ok())
                .filter(|r| (0.8..=4.0).contains(r))
                .unwrap_or(1.5),
            cell_w: 1,
            cell_h: 1,
            baseline: 0.0,
            hash: RandomState::new(),
            runs: std::iter::repeat_with(|| None).take(RUN_SLOTS).collect(),
            cells: std::iter::repeat_with(|| None).take(CELL_SLOTS).collect(),
            empty: false,
        };
        t.empty = t.fs.db().faces().next().is_none();
        if !t.empty {
            t.measure();
        }
        t
    }

    pub(super) fn resize(&mut self, px: f32) -> bool {
        if px == self.px {
            return false;
        }
        self.px = px;
        self.runs.fill_with(|| None);
        self.cells.fill_with(|| None);
        self.swash = SwashCache::new();
        self.measure();
        true
    }

    pub fn family(&self) -> &str {
        self.family.as_deref().unwrap_or("monospace")
    }

    fn line_height(&self) -> f32 {
        super::font_size::line_height(self.px, self.line_ratio)
    }

    pub(super) fn buffer(&mut self, s: &str, style: u8) -> Buffer {
        let lh = self.line_height();
        let mut buf = Buffer::new_empty(Metrics::new(self.px, lh));
        let family = match &self.family {
            Some(n) => Family::Name(n),
            None => Family::Monospace,
        };
        let attrs = Attrs::new()
            .family(family)
            .weight(if style & BOLD != 0 {
                Weight::BOLD
            } else if style & MEDIUM != 0 {
                Weight::MEDIUM
            } else {
                Weight::NORMAL
            })
            .style(if style & ITALIC != 0 {
                Style::Italic
            } else {
                Style::Normal
            });
        buf.set_text(s, &attrs, Shaping::Advanced, None);
        buf.shape_until_scroll(&mut self.fs, true);
        buf
    }

    /// The cell's size and baseline, from the family's "M".
    fn measure(&mut self) {
        let buf = self.buffer("M", 0);
        let lh = self.line_height();
        let (mut w, mut base) = (self.px * 0.6, self.px);
        if let Some(run) = buf.layout_runs().next() {
            base = run.line_y;
            if let Some(g) = run.glyphs.first() {
                w = g.w;
            }
        }
        self.cell_w = w.round().max(1.0) as u32;
        self.cell_h = lh as u32;
        self.baseline = base;
    }

    /// The glyphs of one isolated cell (including any combining marks).
    pub fn shape(&mut self, s: &str, style: u8) -> Cow<'_, [Glyph]> {
        let index = (s.len() <= CELL_INPUT_LIMIT)
            .then(|| self.hash.hash_one((s, style)) as usize % CELL_SLOTS);
        if let Some(i) = index {
            if self.cells[i]
                .as_ref()
                .is_some_and(|entry| entry.style == style && entry.text.as_ref() == s)
            {
                return Cow::Borrowed(&self.cells[i].as_ref().unwrap().glyphs);
            }
        }
        let buf = self.buffer(s, style);
        let baseline = self.baseline;
        let glyphs = buf
            .layout_runs()
            .flat_map(|run| {
                run.glyphs.iter().map(move |g| {
                    let p = g.physical((0.0, baseline), 1.0);
                    Glyph {
                        key: p.cache_key,
                        x: p.x,
                        y: p.y,
                    }
                })
            })
            .collect::<Vec<_>>();
        if let Some(i) = index.filter(|_| glyphs.capacity() <= CELL_GLYPH_LIMIT) {
            let entry = self.cells[i].insert(CachedCell {
                text: s.into(),
                style,
                glyphs,
            });
            Cow::Borrowed(&entry.glyphs)
        } else {
            Cow::Owned(glyphs)
        }
    }

    /// Shape one face segment, isolating each caret's cell from its neighbours.
    /// Borrowed lookup avoids per-frame copies of the text, widths and caret offsets.
    pub fn shape_segment(
        &mut self,
        s: &str,
        widths: &[u8],
        w: u32,
        style: u8,
        carets: Carets<'_>,
        ligatures: bool,
    ) -> Rc<ShapedRun> {
        let options = RunOptions {
            w,
            style,
            cursor: carets.cursor,
            ligatures,
        };
        let input_size = s.len() + widths.len() + std::mem::size_of_val(carets.ghosts);
        let index = (input_size <= RUN_INPUT_LIMIT)
            .then(|| self.hash.hash_one((s, widths, options, carets.ghosts)) as usize % RUN_SLOTS);
        if let Some(entry) = index.and_then(|i| self.runs[i].as_ref()) {
            if entry.options == options
                && entry.text.as_ref() == s
                && entry.widths.as_ref() == widths
                && entry.ghosts.as_ref() == carets.ghosts
            {
                // Share the placements while the renderer mutably borrows Text to fill the atlas.
                return Rc::clone(&entry.shaped);
            }
        }
        let mut out = ShapedRun::default();
        let mut grid = Grid::new(s, widths, w);
        let (mut cursor, mut ghosts) = (carets.cursor, carets.ghosts);
        let mut start_byte = 0;
        while let Some(x) = cursor.into_iter().chain(ghosts.first().copied()).min() {
            let mut after = grid.clone();
            let Some(cell) = after.find(|c| x < c.x + c.w) else { break };
            let end_x = cell.x + cell.w;
            self.append_span(s, grid, start_byte..cell.start, style, ligatures, &mut out.glyphs);
            let start = out.glyphs.len();
            self.append_cell(s, cell, style, &mut out.glyphs);
            if let Some(x) = cursor.filter(|&x| x < end_x) {
                out.cursor_w = Some(end_x - x);
                out.cursor_glyphs = start..out.glyphs.len();
                cursor = None;
            }
            // Multiple carets in a wide character isolate its cell only once.
            while ghosts.first().is_some_and(|&x| x < end_x) {
                ghosts = &ghosts[1..];
            }
            start_byte = cell.end;
            grid = after;
        }
        self.append_span(s, grid, start_byte..s.len(), style, ligatures, &mut out.glyphs);
        let shaped = Rc::new(out);
        if let Some(i) = index.filter(|_| shaped.glyphs.capacity() <= RUN_GLYPH_LIMIT) {
            self.runs[i] = Some(CachedRun {
                text: s.into(),
                widths: widths.into(),
                ghosts: carets.ghosts.into(),
                options,
                shaped: Rc::clone(&shaped),
            });
        }
        shaped
    }

    fn append_cell(&mut self, s: &str, cell: Cell, style: u8, out: &mut Vec<Glyph>) {
        let s = &s[cell.start..cell.end];
        if !s.trim().is_empty() {
            let x = (cell.x * self.cell_w) as i32;
            out.extend(self.shape(s, style).iter().map(|&g| Glyph { x: x + g.x, ..g }));
        }
    }

    fn append_span(
        &mut self,
        s: &str,
        grid: Grid<'_>,
        bytes: Range<usize>,
        style: u8,
        ligatures: bool,
        out: &mut Vec<Glyph>,
    ) {
        // Display segments include padding through their right edge, which has no ink.
        let span = s[bytes.clone()].trim_end_matches(' ');
        let end = bytes.start + span.len();
        if span.trim().is_empty() {
            return;
        }
        if ligatures && grid.clone().next().is_some_and(|c| c.end < end) {
            let buf = self.buffer(span, style);
            let mut runs = buf.layout_runs();
            if let Some(run) = runs.next() {
                // The model is a logical grid, not a visual bidi layout. Keep isolated-cell
                // shaping when the layout would reorder the cells, or if this is not one line.
                if run.text == span && !run.rtl && runs.next().is_none() {
                    let first = out.len();
                    if self.append_layout(s, grid.clone(), bytes.start, run.glyphs, out) {
                        return;
                    }
                    out.truncate(first);
                }
            }
        }
        for cell in grid.take_while(|c| c.start < end) {
            self.append_cell(s, cell, style, out);
        }
    }

    fn append_layout(
        &self,
        s: &str,
        mut grid: Grid<'_>,
        start: usize,
        glyphs: &[cosmic_text::LayoutGlyph],
        out: &mut Vec<Glyph>,
    ) -> bool {
        let mut cell: Option<Cell> = None;
        let mut origin = 0.0;
        for g in glyphs {
            let at = start + g.start;
            if g.level.is_rtl() || cell.is_some_and(|c| at < c.start) {
                return false;
            }
            if cell.is_none_or(|c| at >= c.end) {
                cell = grid.find(|c| at < c.end);
                // Align the first glyph of a cell to its integer grid coordinate. Preserve
                // the shaper's intra-cell placement (marks, layered glyphs) and glyph offsets.
                origin = g.x;
            }
            let Some(cell) = cell else { return false };
            if s.get(at..start + g.end).is_some_and(|cluster| cluster.trim().is_empty()) {
                continue;
            }
            let p = g.physical((-origin, self.baseline), 1.0);
            out.push(Glyph {
                key: p.cache_key,
                x: (cell.x * self.cell_w) as i32 + p.x,
                y: p.y,
            });
        }
        true
    }

    /// A glyph's pixels, or None for one with no ink (a space).
    pub fn raster(&mut self, key: CacheKey) -> Option<Raster> {
        let img = self.swash.get_image(&mut self.fs, key).as_ref()?;
        let (w, h) = (img.placement.width, img.placement.height);
        if w == 0 || h == 0 {
            return None;
        }
        let n = (w * h) as usize;
        let (color, rgba) = match img.content {
            SwashContent::Mask => {
                let mut v = Vec::with_capacity(n * 4);
                for &a in img.data.iter().take(n) {
                    v.extend_from_slice(&[255, 255, 255, a]);
                }
                (false, v)
            }
            SwashContent::SubpixelMask => {
                let mut v = Vec::with_capacity(n * 4);
                for px in img.data.chunks(4).take(n) {
                    let a = ((px[0] as u32 + px[1] as u32 + px[2] as u32) / 3) as u8;
                    v.extend_from_slice(&[255, 255, 255, a]);
                }
                (false, v)
            }
            SwashContent::Color => (true, img.data.clone()),
        };
        Some(Raster {
            left: img.placement.left,
            top: img.placement.top,
            w,
            h,
            color,
            rgba,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grid_widths_follow_model_cells_not_utf8_bytes() {
        let s = "a漢e\u{301}🙂\u{627}\u{670}";
        let widths = [1, 2, 1, 0, 2, 1, 0];
        let mapped = |w| {
            Grid::new(s, &widths, w)
                .map(|cell| (&s[cell.start..cell.end], cell.x, cell.w))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            mapped(7),
            [
                ("a", 0, 1),
                ("漢", 1, 2),
                ("e\u{301}", 3, 1),
                ("🙂", 4, 2),
                ("\u{627}\u{670}", 6, 1),
            ]
        );
        assert_eq!(
            mapped(5),
            [
                ("a", 0, 1),
                ("漢", 1, 1),
                ("e\u{301}", 2, 1),
                ("🙂", 3, 1),
                ("\u{627}\u{670}", 4, 1),
            ]
        );
    }

    #[test]
    fn ligatures_keep_following_cells_and_break_at_the_cursor() {
        // The Nix test font set provides this font's standard `ff` ligature. Other
        // platforms may have no ligature-capable font installed for a headless test.
        let family = "DejaVu Serif";
        let mut text = Text::new(Some(family), 15.0);
        if text.family() != family {
            return;
        }
        let plain = Carets::default();
        let shaped = text.shape_segment("ff z", &[], 4, 0, plain, true);
        assert!(Rc::ptr_eq(
            &shaped,
            &text.shape_segment("ff z", &[], 4, 0, plain, true)
        ));
        let separate = text.shape_segment("ff z", &[], 4, 0, plain, false);
        assert_eq!(shaped.glyphs.len(), 2, "ff shapes to one glyph");
        assert_eq!(separate.glyphs.len(), 3);
        assert_eq!(shaped.glyphs[1], separate.glyphs[2]);
        assert_eq!(shaped.glyphs[1].x, 3 * text.cell_w as i32);

        for x in [0, 1] {
            let carets = Carets { cursor: Some(x as u32), ..plain };
            let at_cursor = text.shape_segment("ff z", &[], 4, 0, carets, true);
            assert_eq!(at_cursor.glyphs, separate.glyphs);
            assert_eq!(at_cursor.cursor_glyphs, x..x + 1);
            assert_eq!(at_cursor.cursor_w, Some(1));
        }

        let wide = text.shape_segment("漢e\u{301} z", &[2, 1, 0, 1, 1], 5, 0, plain, true);
        assert_eq!(wide.glyphs.last().unwrap().x, 4 * text.cell_w as i32);
        let carets = Carets { cursor: Some(0), ..plain };
        let cursor = text.shape_segment("漢z", &[2, 1], 3, 0, carets, true);
        assert_eq!(cursor.cursor_w, Some(2));
        assert!(cursor.cursor_glyphs.contains(&0));

        assert!(text.resize(19.0));
        let resized = text.shape_segment("ff z", &[], 4, 0, plain, true);
        assert_ne!(resized.glyphs[0].key, shaped.glyphs[0].key);
    }
}
