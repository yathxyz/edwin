//! The model a frame draws (src/display.ts builds it; its header has the format), as the window reads it.

use serde::{de, Deserialize, Deserializer};

#[derive(Deserialize, Default)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub cols: u32,
    pub rows: u32,
    pub theme: String,
    pub focused: bool,
    pub title: Option<String>,
    pub faces: Vec<Face>,
    pub lines: Vec<Vec<Seg>>,
    pub ligatures: Option<bool>,
    pub images: Vec<ImagePlacement>,
    pub drawings: Vec<DrawingPlacement>,
    pub cursor: Option<Cursor>,
    pub ghosts: Vec<Pt>,
    pub presence: Vec<Presence>,
    pub windows: Vec<Pane>,
    pub motion: Motion,
    pub scroll_blocked: bool,
}

#[derive(Deserialize)]
pub struct ImagePlacement {
    pub id: u32,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Deserialize)]
pub struct DrawingPlacement {
    pub picture: DrawingPicture,
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

#[derive(Deserialize)]
pub struct DrawingPicture {
    pub width: f32,
    pub height: f32,
    pub commands: Vec<DrawingCommand>,
}

pub enum DrawingCommand {
    Line([f32; 2], [f32; 2], f32, Rgba),
    Rect([f32; 2], [f32; 2], Rgba),
    Circle([f32; 2], f32, Rgba),
    Text([f32; 2], String, f32, Rgba),
}

#[derive(Deserialize)]
enum DrawingOp {
    #[serde(rename = "l")]
    Line,
    #[serde(rename = "r")]
    Rect,
    #[serde(rename = "c")]
    Circle,
    #[serde(rename = "t")]
    Text,
}

impl<'de> Deserialize<'de> for DrawingCommand {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Command;
        impl<'de> de::Visitor<'de> for Command {
            type Value = DrawingCommand;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a vector drawing command")
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                fn arg<'input, T: Deserialize<'input>, A: de::SeqAccess<'input>>(seq: &mut A) -> Result<T, A::Error> {
                    seq.next_element()?.ok_or_else(|| de::Error::custom("missing vector drawing argument"))
                }
                let op: DrawingOp = arg(&mut seq)?;
                let at = [arg(&mut seq)?, arg(&mut seq)?];
                let cmd = match op {
                    DrawingOp::Line => {
                        let end = [arg(&mut seq)?, arg(&mut seq)?];
                        DrawingCommand::Line(at, end, arg(&mut seq)?, arg::<DrawingColor, _>(&mut seq)?.0)
                    }
                    DrawingOp::Rect => {
                        let size = [arg(&mut seq)?, arg(&mut seq)?];
                        DrawingCommand::Rect(at, size, arg::<DrawingColor, _>(&mut seq)?.0)
                    }
                    DrawingOp::Circle => DrawingCommand::Circle(at, arg(&mut seq)?, arg::<DrawingColor, _>(&mut seq)?.0),
                    DrawingOp::Text => DrawingCommand::Text(at, arg(&mut seq)?, arg(&mut seq)?, arg::<DrawingColor, _>(&mut seq)?.0),
                };
                if seq.next_element::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::custom("extra vector drawing argument"));
                }
                Ok(cmd)
            }
        }
        d.deserialize_seq(Command)
    }
}

struct DrawingColor(Rgba);
impl<'de> Deserialize<'de> for DrawingColor {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Color;
        impl de::Visitor<'_> for Color {
            type Value = DrawingColor;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a #RGB or #RRGGBB drawing color")
            }
            fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                color(Some(value)).map(DrawingColor).ok_or_else(|| de::Error::custom("invalid drawing color"))
            }
        }
        d.deserialize_str(Color)
    }
}

#[derive(Deserialize)]
#[serde(default)]
pub(super) struct Motion {
    pub(super) enabled: bool,
    pub(super) cursor: f32,
    pub(super) scroll: f32,
    pub(super) selection: f32,
    pub(super) focus: f32,
}

impl Default for Motion {
    fn default() -> Self {
        Self { enabled: true, cursor: 80.0, scroll: 100.0, selection: 60.0, focus: 100.0 }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Pane {
    pub(super) id: u32,
    pub(super) x: i32,
    pub(super) y: i32,
    pub(super) w: i32,
    pub(super) h: i32,
    pub(super) buffer: String,
    pub(super) scroll: Option<Viewport>,
    #[serde(default)]
    pub(super) selected: bool,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Viewport {
    pub(super) buffer_id: String,
    pub(super) version: u64,
    pub(super) folds: u64,
    pub(super) text_x: i32,
    pub(super) text_w: i32,
    pub(super) horizontal: i32,
    pub(super) keys: Vec<[u64; 2]>,
}

impl Pane {
    pub(super) fn contains_text(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h - 1
    }

    pub(super) fn same_space(&self, other: &Self) -> bool {
        (self.id, self.x, self.y, self.w, self.h) == (other.id, other.x, other.y, other.w, other.h)
            && match (&self.scroll, &other.scroll) {
                (Some(a), Some(b)) => a.buffer_id == b.buffer_id,
                _ => self.buffer == other.buffer,
            }
    }
}

impl Model {
    pub(super) fn cursor_pane(&self, c: &Cursor) -> Option<&Pane> {
        self.windows.iter().find(|p| p.contains_text(c.x, c.y))
    }

    pub(super) fn same_cursor_space(&self, next: &Self) -> bool {
        let (Some(c), Some(n)) = (&self.cursor, &next.cursor) else { return false };
        if (self.cols, self.rows, self.focused) != (next.cols, next.rows, next.focused) {
            return false;
        }
        match (self.cursor_pane(c), next.cursor_pane(n)) {
            (Some(a), Some(b)) => a.same_space(b),
            (None, None) => c.y == n.y, // minibuffer
            _ => false,
        }
    }
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
pub struct Face {
    pub fg: Option<String>,
    pub bg: Option<String>,
    pub selection_base: Option<String>,
    pub focus_other: Option<String>,
    pub weight: Option<f64>,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
    #[serde(rename = "box")]
    pub boxed: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Seg {
    pub x: u32,
    pub w: u32,
    pub text: String,
    pub f: usize,
    /// The cells each character takes, by display.ts's charWidth (gui.ts adds it to a segment with any character
    /// past U+02FF; without it every character takes one).
    #[serde(default)]
    pub cw: Vec<u8>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Cursor {
    pub x: i32,
    pub y: i32,
    pub shape: String,
    pub color: Option<String>,
    pub fg: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Pt {
    pub x: i32,
    pub y: i32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Presence {
    pub x: i32,
    pub y: i32,
    pub label: String,
    pub color: Option<String>,
}

/// An sRGB colour, 0..1 per channel.
pub type Rgba = [f32; 4];

/// '#rrggbb' or '#rgb' to a colour; anything else is None.
pub fn color(s: Option<&str>) -> Option<Rgba> {
    let h = s?.strip_prefix('#')?;
    if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let v = |i: usize, n: usize| u8::from_str_radix(&h[i..i + n], 16).ok();
    let (r, g, b) = match h.len() {
        6 => (v(0, 2)?, v(2, 2)?, v(4, 2)?),
        3 => (v(0, 1)? * 17, v(1, 1)? * 17, v(2, 1)? * 17),
        _ => return None,
    };
    Some([r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0, 1.0])
}
