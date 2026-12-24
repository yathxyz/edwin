//! The window (DT2): Edwin's model frame drawn with wgpu in a winit window, the counterpart of the terminal.
//!
//! JS draws as in the terminal, a model per redisplay (src/display.ts), handed over with __n.guiDraw; this module
//! draws the last one after each turn of JS. Input goes the other way, as events JS gives the core's own key
//! naming (Ed.keyName, the page's), so a key means in the window what it means on the page.
//!
//! The loop is main.rs's: winit's events are pumped (EventLoopExtPumpEvents) between turns of JS, and a helper
//! thread waits on the signal pipe and edwind's sockets so that either wakes the pump.

mod clipboard;
mod fades;
mod font_size;
mod images;
mod model;
mod motion;
mod render;
mod scroll;
mod text;

use crate::bridge;
use crate::sys::{self, window::Waker, Wake};
pub(crate) use clipboard::run_helper as run_clipboard_helper;
use clipboard::{Clipboard, Selection};
use fades::Fades;
use model::Model;
use motion::{CursorMotion, Shape};
use render::{Projection, Renderer};
use scroll::Scroll;
use serde_json::json;
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::sync::mpsc;
use std::time::{Duration, Instant};
use text::Text;
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use winit::event::{ElementState, Ime, KeyEvent, MouseButton, MouseScrollDelta, TouchPhase, WindowEvent};
use winit::event_loop::{ActiveEventLoop, EventLoop};
use winit::keyboard::{Key, ModifiersState, NamedKey, PhysicalKey};
use winit::platform::modifier_supplement::KeyEventExtModifierSupplement;
use winit::platform::pump_events::{EventLoopExtPumpEvents, PumpStatus};
use winit::window::{Theme, Window, WindowId};

#[cfg(target_os = "linux")]
/// The window's app_id (Wayland) and both parts of its WM_CLASS (X11), whichever program opened it (edwin --gui or
/// edwinclient -c), so one compositor rule matches either.
const APP_ID: &str = "edwin";

struct Gfx {
    window: Arc<Window>,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    renderer: Renderer,
}

struct App {
    gfx: Option<Gfx>,
    error: Option<String>,
    instance: Option<wgpu::Instance>,
    text: Option<Text>,
    family: Option<String>,
    font_px: f32,
    /// The first size in cells (--geometry, else 100x36).
    start: (u32, u32),
    scale: f64,
    grid: u32,
    pad: f32,
    events: Vec<String>,
    clipboard: Option<Clipboard>,
    image_worker: Option<images::Worker>,
    image_id: u32,
    model: Option<Model>,
    cursor: Option<CursorMotion>,
    scroll: Scroll,
    fades: Fades,
    reduced_motion: bool,
    #[cfg(target_os = "linux")]
    reduced_motion_probe: Option<mpsc::Receiver<bool>>,
    frame_period: Duration,
    next_frame: Option<Instant>,
    title: String,
    /// --title NAME: the window's title, whatever the frame shows.
    fixed_title: Option<String>,
    theme: String,
    mods: ModifiersState,
    mouse: Option<PhysicalPosition<f64>>,
    touch: Option<u64>,
    zoom_wheel: f32,
    buttons: u32,
    exit: bool,
    /// When the oldest key not yet drawn arrived (for the latency log).
    key_at: Option<Instant>,
}

impl App {
    fn cells(&self, size: PhysicalSize<u32>) -> (u32, u32) {
        let t = self.text.as_ref().unwrap();
        let w = (size.width as f32 - 2.0 * self.pad).max(0.0);
        let h = (size.height as f32 - 2.0 * self.pad).max(0.0);
        (
            ((w / t.cell_w as f32) as u32).max(1),
            ((h / t.cell_h as f32) as u32).max(1),
        )
    }

    fn set_size(&mut self, size: PhysicalSize<u32>) {
        self.pad = (2.0 * self.scale as f32).round();
        let ratio = self.text.as_ref().unwrap().line_ratio;
        let limit = font_size::fitting_raster(size.height, self.pad, ratio, self.scale);
        let max_font_px = if limit == font_size::raster(font_size::MAX, self.scale) {
            font_size::MAX
        } else {
            limit / self.scale as f32
        };
        self.fonts(font_size::raster(self.font_px, self.scale).min(limit));
        // A model for the old grid must not be drawn or used for animation after the change.
        self.model = None;
        self.grid = self.grid.wrapping_add(1);
        self.reset_motion();
        let (cols, rows) = self.cells(size);
        bridge::with(|b| {
            b.cols = cols;
            b.rows = rows;
            b.grid = self.grid;
            b.max_font_px = max_font_px;
        });
        if self.buttons & 1 != 0 || self.touch.is_some() {
            self.cancel_pointer();
        }
        if let Some(g) = self.gfx.as_mut() {
            let (w, h) = (size.width.max(1), size.height.max(1));
            if (g.config.width, g.config.height) != (w, h) {
                g.config.width = w;
                g.config.height = h;
                g.surface.configure(&g.renderer.device, &g.config);
            }
        }
    }

    fn reset_motion(&mut self) {
        self.next_frame = None;
        self.scroll.panes.clear();
        self.fades = Fades::default();
        if let Some(g) = self.gfx.as_mut() {
            g.renderer.invalidate();
        }
        self.cursor = self.model.as_ref().and_then(|m| m.cursor.as_ref().map(|c| {
            CursorMotion::new([c.x as f32, c.y as f32], Shape::new(&c.shape, m.focused), Instant::now())
        }));
    }

    fn update_refresh_rate(&mut self) {
        let rate = self.gfx.as_ref().and_then(|g| g.window.current_monitor())
            .and_then(|m| m.refresh_rate_millihertz()).filter(|&rate| rate > 0).unwrap_or(60_000);
        self.frame_period = Duration::from_secs_f64(1000.0 / f64::from(rate));
    }

    fn fonts(&mut self, px: f32) {
        if let Some(text) = self.text.as_mut() {
            if text.resize(px) {
                if let Some(g) = self.gfx.as_mut() {
                    g.renderer.clear_glyphs();
                }
            }
        } else {
            self.text = Some(Text::new(self.family.as_deref(), px));
        }
    }

    fn reflow_font(&mut self) {
        if let Some(g) = self.gfx.as_ref() {
            let size = g.window.inner_size();
            self.set_size(size);
            let t = self.text.as_ref().unwrap();
            trace(&format!(
                "font {}px, cell {}x{}, scale {}, grid {:?}",
                t.px, t.cell_w, t.cell_h, self.scale, self.cells(size)
            ));
            self.push(json!({"type": "resize", "grid": self.grid}));
        }
    }

    fn open(&mut self, el: &ActiveEventLoop) -> Result<(), String> {
        // The first size from fonts at a scale of 1; the window's own scale is known once it exists.
        self.scale = 1.0;
        self.fonts(font_size::raster(self.font_px, self.scale));
        let t = self.text.as_ref().unwrap();
        if t.empty {
            return Err("no fonts (fontconfig lists none)".into());
        }
        let logical = LogicalSize::new(
            self.start.0 * t.cell_w + 2 * self.pad as u32,
            self.start.1 * t.cell_h + 2 * self.pad as u32,
        );
        let attrs = Window::default_attributes()
            .with_title(self.fixed_title.as_deref().unwrap_or("Edwin"))
            .with_inner_size(logical)
            .with_min_inner_size(LogicalSize::new(200, 100));
        // winit's Wayland side takes the same name as its app_id.
        #[cfg(target_os = "linux")]
        let attrs = winit::platform::x11::WindowAttributesExtX11::with_name(attrs, APP_ID, APP_ID);
        let window = Arc::new(el.create_window(attrs).map_err(|e| e.to_string())?);
        window.set_ime_allowed(true);
        self.scale = window.scale_factor();
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_with_display_handle_from_env(
                Box::new(el.owned_display_handle()),
            ));
        let surface = instance
            .create_surface(window.clone())
            .map_err(|e| format!("cannot draw in the window: {e}"))?;
        let (adapter, device, queue) =
            pollster::block_on(render::device(&instance, Some(&surface)))?;
        let caps = surface.get_capabilities(&adapter);
        // A format that keeps colours as they are (sRGB values blended as the browser blends them).
        let format = caps
            .formats
            .iter()
            .copied()
            .find(|f| !f.is_srgb())
            .or_else(|| caps.formats.first().copied())
            .ok_or("the window offers no format to draw in")?;
        let present_mode = if caps.present_modes.contains(&wgpu::PresentMode::Mailbox) {
            wgpu::PresentMode::Mailbox
        } else {
            wgpu::PresentMode::Fifo
        };
        let size = window.inner_size();
        let config = wgpu::SurfaceConfiguration {
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            format,
            color_space: wgpu::SurfaceColorSpace::Auto,
            width: size.width.max(1),
            height: size.height.max(1),
            present_mode,
            desired_maximum_frame_latency: 1,
            alpha_mode: caps
                .alpha_modes
                .first()
                .copied()
                .unwrap_or(wgpu::CompositeAlphaMode::Auto),
            view_formats: vec![],
        };
        surface.configure(&device, &config);
        self.instance = Some(instance);
        self.gfx = Some(Gfx {
            window,
            surface,
            config,
            renderer: Renderer::new(device, queue, format),
        });
        self.set_size(size);
        trace(&format!(
            "window: {} ({:?}), {format:?}, {present_mode:?}, font {} {}px, cell {}x{}, scale {}",
            adapter.get_info().name,
            adapter.get_info().backend,
            self.text.as_ref().unwrap().family(),
            self.text.as_ref().unwrap().px,
            self.text.as_ref().unwrap().cell_w,
            self.text.as_ref().unwrap().cell_h,
            self.scale
        ));
        self.update_refresh_rate();
        let theme = self.gfx.as_ref().unwrap().window.theme().map(|t| match t {
            Theme::Dark => "dark".to_string(),
            Theme::Light => "light".to_string(),
        });
        bridge::with(|b| {
            b.open = true;
            b.theme = theme;
        });
        Ok(())
    }

    fn push(&mut self, ev: serde_json::Value) {
        self.events.push(ev.to_string());
    }

    fn pointer_cell(&self, p: PhysicalPosition<f64>) -> (f64, i32) {
        let t = self.text.as_ref().unwrap();
        (
            (p.x - f64::from(self.pad)) / f64::from(t.cell_w),
            ((p.y - f64::from(self.pad)) / f64::from(t.cell_h)).floor() as i32,
        )
    }

    fn cell_at(&self, p: PhysicalPosition<f64>) -> (i32, i32) {
        let (x, y) = self.pointer_cell(p);
        (x.floor() as i32, y)
    }

    fn key(&mut self, ev: &KeyEvent) {
        if ev.state != ElementState::Pressed {
            return;
        }
        let m = self.mods;
        let key = match &ev.logical_key {
            Key::Named(NamedKey::Space) => " ".to_string(),
            Key::Named(n) => format!("{n:?}"),
            Key::Character(s) => s.to_string(),
            Key::Dead(_) => "Dead".to_string(),
            Key::Unidentified(_) => "Unidentified".to_string(),
        };
        // Keys an input method takes never come here (X11 filters them, Wayland's compositor keeps them) and its
        // text comes as Ime::Commit; while it composes, a key that still comes belongs to the composition.
        let composing = self
            .gfx
            .as_ref()
            .is_some_and(|g| !g.renderer.preedit.is_empty());
        if composing && !m.control_key() && !m.alt_key() {
            return;
        }
        let code = match ev.physical_key {
            PhysicalKey::Code(c) => format!("{c:?}"),
            PhysicalKey::Unidentified(_) => String::new(),
        };
        // AltGr on Windows-style layouts reports Control and Alt with the character they make (AltGr+Q is @ on a
        // German layout): a character other than the key's own is typed, as the page's AltGraph does. With Shift
        // held the key's own character cannot be told from the shifted one, so it stays a C-M- key.
        let alt_graph = m.control_key()
            && m.alt_key()
            && !m.shift_key()
            && match (&ev.logical_key, ev.key_without_modifiers()) {
                (Key::Character(s), Key::Character(own)) => s.to_lowercase() != own.to_lowercase(),
                _ => false,
            };
        self.key_at.get_or_insert_with(Instant::now);
        self.push(json!({
            "type": "key", "key": key, "code": code, "repeat": ev.repeat,
            "ctrlKey": m.control_key(), "altKey": m.alt_key(), "shiftKey": m.shift_key(), "metaKey": m.super_key(),
            "altGraph": alt_graph,
        }));
    }

    fn mouse_event(&mut self, action: &str, button: u32) {
        if let Some(p) = self.mouse {
            self.pointer_event(action, button, p);
        }
    }

    fn pointer_event(&mut self, action: &str, button: u32, p: PhysicalPosition<f64>) {
        let (cell_x, y) = self.pointer_cell(p);
        let x = cell_x.floor() as i32;
        let m = self.mods;
        self.push(json!({
            "type": "mouse", "action": action, "x": x, "cellX": cell_x, "y": y, "button": button,
            "shift": m.shift_key(), "ctrl": m.control_key(), "meta": m.alt_key(),
            "grid": self.grid,
        }));
    }

    fn cancel_pointer(&mut self) {
        self.buttons = 0;
        self.touch = None;
        self.push(json!({
            "type": "mouse", "action": "up", "button": 0, "x": -1, "y": -1, "cancel": true,
            "grid": self.grid,
        }));
    }

    /// Draw fresh editor state first; otherwise repaint only when an animation frame is due.
    fn present(&mut self) {
        let (json, actions) = bridge::with(|b| (b.model.take(), std::mem::take(&mut b.actions)));
        let now = Instant::now();
        let mut fresh = false;
        #[cfg(target_os = "linux")]
        if let Some(probe) = &self.reduced_motion_probe {
            match probe.try_recv() {
                Ok(reduced) => {
                    self.reduced_motion_probe = None;
                    self.reduced_motion = reduced;
                    if reduced {
                        self.push(json!({"type": "reduced-motion", "reduced": true}));
                    }
                    if reduced && self.next_frame.is_some() {
                        self.reset_motion();
                        fresh = true;
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => self.reduced_motion_probe = None,
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        if let Some(j) = json {
            match serde_json::from_str::<Model>(&j) {
                Ok(m) => {
                    let shift = self.update_scroll(&m, now);
                    self.update_cursor(&m, now, shift);
                    let selection = self.duration(&m, m.motion.selection);
                    let focus = self.duration(&m, m.motion.focus);
                    self.fades.update(self.model.as_ref(), &m, now, selection, focus);
                    self.model = Some(m);
                    fresh = true;
                    if let Some(g) = self.gfx.as_mut() {
                        g.renderer.invalidate();
                    }
                    self.update_window();
                }
                Err(e) => trace(&format!("bad model: {e}")),
            }
        }
        for action in actions {
            match action {
                bridge::Action::Text(name, arg) => self.action(&name, arg),
                bridge::Action::LoadImage { request, path } => {
                    let result = self.image_worker.as_ref().ok_or("Inline image worker is not available")
                        .and_then(|worker| worker.load(request, path));
                    if let Err(error) = result {
                        self.push(json!({"type": "image", "request": request, "result": { "error": error }}));
                    }
                }
            }
        }
        if fresh || self.next_frame.is_some_and(|next| now >= next) {
            self.draw();
        }
    }

    /// Return the change in viewport transform under the new cursor.
    fn update_scroll(&mut self, m: &Model, now: Instant) -> f32 {
        let pane = m.cursor.as_ref().and_then(|c| m.cursor_pane(c));
        let before = pane.map_or(0.0, |p| self.scroll.shift(p.id, now));
        let composing = self.gfx.as_ref().is_some_and(|g| !g.renderer.preedit.is_empty());
        let duration = if composing { Duration::ZERO } else { self.duration(m, m.motion.scroll) };
        self.scroll.update(self.model.as_ref(), m, now, duration);
        before - pane.map_or(0.0, |p| self.scroll.shift(p.id, now))
    }

    fn duration(&self, m: &Model, ms: f32) -> Duration {
        if m.motion.enabled && !self.reduced_motion {
            Duration::from_secs_f32(ms.clamp(0.0, 1000.0) / 1000.0)
        } else {
            Duration::ZERO
        }
    }

    fn update_cursor(&mut self, m: &Model, now: Instant, rebase_y: f32) {
        let Some(c) = &m.cursor else {
            self.cursor = None;
            return;
        };
        let pos = [c.x as f32, c.y as f32];
        let shape = Shape::new(&c.shape, m.focused);
        let duration = if m.focused && self.model.as_ref().is_some_and(|old| old.same_cursor_space(m)) {
            self.duration(m, m.motion.cursor)
        } else {
            Duration::ZERO
        };
        let cursor = self.cursor.get_or_insert_with(|| CursorMotion::new(pos, shape, now));
        if rebase_y != 0.0 {
            cursor.rebase_y(rebase_y);
        }
        cursor.update(pos, shape, now, duration);
    }

    fn action(&mut self, name: &str, arg: String) {
        let Some(g) = self.gfx.as_mut() else { return };
        match name {
            "bell" => {
                if !g.window.has_focus() {
                    g.window.request_user_attention(Some(
                        winit::window::UserAttentionType::Informational,
                    ));
                }
            }
            "iconify" => g.window.set_minimized(true),
            "raise" => g.window.focus_window(),
            "font-size" => {
                if let Some(px) = arg.parse().ok().and_then(font_size::logical) {
                    if self.font_px != px {
                        self.font_px = px;
                        self.reflow_font();
                    }
                }
            }
            "clipboard" | "primary" => {
                if let Some(cb) = &self.clipboard {
                    let selection = if name == "primary" { Selection::Primary } else { Selection::Clipboard };
                    cb.write(selection, arg);
                }
            }
            "clipboard-read" | "primary-read" => {
                let Ok(id) = arg.parse() else { return };
                let selection = if name == "primary-read" { Selection::Primary } else { Selection::Clipboard };
                if !self.clipboard.as_mut().is_some_and(|cb| cb.read(selection, id)) {
                    self.push(json!({"type": "clipboard", "id": id, "text": null}));
                }
            }
            "image-release" => {
                if arg.parse().is_ok_and(|id| g.renderer.release_image(id)) {
                    g.window.request_redraw();
                }
            }
            _ => trace(&format!("unknown window action {name}")),
        }
    }

    fn image_reply(&mut self, request: u64, result: Result<images::Decoded, String>) {
        let result = result.and_then(|image| {
            let g = self.gfx.as_mut().ok_or("The window is closed")?;
            let id = self.image_id.checked_add(1).ok_or("No inline image IDs remain")?;
            let (width, height) = (image.width, image.height);
            g.renderer.add_image(id, image.upload_size, width as f32 / height as f32, &image.rgba)?;
            self.image_id = id;
            Ok(json!({"id": id, "width": width, "height": height}))
        }).unwrap_or_else(|error| json!({"error": error}));
        self.push(json!({"type": "image", "request": request, "result": result}));
    }

    fn update_window(&mut self) {
        let (Some(g), Some(text), Some(m)) =
            (self.gfx.as_ref(), self.text.as_ref(), self.model.as_ref())
        else {
            return;
        };
        if let Some(t) = m.title.as_ref().filter(|_| self.fixed_title.is_none()) {
            if *t != self.title {
                // A buffer's name can hold any character; winit panics at a NUL.
                g.window.set_title(&format!("{} - Edwin", t.replace(char::is_control, " ")));
                self.title = t.clone();
            }
        }
        if m.theme != self.theme {
            g.window.set_theme(Some(if m.theme == "light" {
                Theme::Light
            } else {
                Theme::Dark
            }));
            self.theme = m.theme.clone();
        }
        if let Some(c) = &m.cursor {
            let (cw, ch) = (text.cell_w as f32, text.cell_h as f32);
            g.window.set_ime_cursor_area(
                PhysicalPosition::new(self.pad + c.x as f32 * cw, self.pad + c.y as f32 * ch),
                PhysicalSize::new(cw, ch),
            );
        }
    }

    fn draw(&mut self) {
        let now = Instant::now();
        let cursor = self.cursor.as_ref().map(|c| c.frame(now));
        self.next_frame = cursor.as_ref().and_then(|f| f.end).max(self.scroll.end(now))
            .max(self.fades.end(now))
            .map(|end| end.min(now + self.frame_period));
        let (Some(g), Some(text), Some(m)) =
            (self.gfx.as_mut(), self.text.as_mut(), self.model.as_ref())
        else {
            return;
        };
        let frame = match g.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(f)
            | wgpu::CurrentSurfaceTexture::Suboptimal(f) => f,
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                g.surface.configure(&g.renderer.device, &g.config);
                g.window.request_redraw();
                return;
            }
            _ => return,
        };
        let view = frame.texture.create_view(&Default::default());
        g.renderer.draw(
            m,
            text,
            &view,
            (g.config.width, g.config.height),
            self.pad,
            self.scale as f32,
            Projection { cursor: cursor.as_ref(), scroll: &self.scroll, fades: &self.fades, now },
        );
        g.window.pre_present_notify();
        g.renderer.queue.present(frame);
        if let Some(t0) = self.key_at.take() {
            latency(t0.elapsed());
        }
    }
}

impl ApplicationHandler<Wake> for App {
    fn resumed(&mut self, el: &ActiveEventLoop) {
        if self.gfx.is_none() && self.error.is_none() {
            if let Err(e) = self.open(el) {
                self.error = Some(e);
            }
        }
    }

    fn user_event(&mut self, _el: &ActiveEventLoop, _ev: Wake) {
        while let Some((id, data)) = self.clipboard.as_mut().and_then(Clipboard::try_reply) {
            let (text, replaced) = data.map_or((None, false), |data| (Some(data.text), data.replaced));
            self.push(json!({"type": "clipboard", "id": id, "text": text, "replaced": replaced}));
        }
        while let Some((id, result)) = self.image_worker.as_ref().and_then(images::Worker::try_reply) {
            self.image_reply(id, result);
        }
    }

    fn window_event(&mut self, _el: &ActiveEventLoop, _id: WindowId, ev: WindowEvent) {
        match ev {
            WindowEvent::CloseRequested => self.push(json!({"type": "close"})),
            WindowEvent::Destroyed => self.exit = true,
            WindowEvent::Moved(_) => self.update_refresh_rate(),
            WindowEvent::Resized(size) => {
                self.set_size(size);
                self.push(json!({"type": "resize", "grid": self.grid}));
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                if self.scale != scale_factor {
                    self.scale = scale_factor;
                    self.reflow_font();
                }
            }
            WindowEvent::Focused(f) => {
                if !f {
                    self.buttons = 0;
                    self.touch = None;
                }
                self.push(json!({"type": "focus", "focused": f}));
            }
            WindowEvent::ModifiersChanged(m) => {
                self.mods = m.state();
                if !self.mods.control_key() {
                    self.zoom_wheel = 0.0;
                }
            }
            // Focus snapshots report keys currently held, not new presses. On X11 a
            // snapshot can include a press that is still queued behind FocusIn.
            WindowEvent::KeyboardInput { event, is_synthetic: false, .. } => self.key(&event),
            WindowEvent::Ime(ime) => match ime {
                Ime::Enabled | Ime::Disabled => {}
                Ime::Preedit(s, _) => {
                    self.reset_motion();
                    if let Some(g) = self.gfx.as_mut() {
                        g.renderer.preedit = s;
                        g.renderer.invalidate();
                    }
                    self.draw();
                }
                Ime::Commit(s) => {
                    if let Some(g) = self.gfx.as_mut() {
                        g.renderer.preedit.clear();
                        g.renderer.invalidate();
                    }
                    self.key_at.get_or_insert_with(Instant::now);
                    self.push(json!({"type": "text", "text": s}));
                }
            },
            WindowEvent::CursorMoved { position, .. } => {
                let moved = self.mouse.is_none_or(|p| self.cell_at(p) != self.cell_at(position));
                self.mouse = Some(position);
                if moved && self.buttons & 1 != 0 {
                    self.mouse_event("drag", 0);
                }
            }
            WindowEvent::CursorLeft { .. } => {}
            WindowEvent::MouseInput { state, button, .. } => {
                let b = match button {
                    MouseButton::Left => 0,
                    MouseButton::Middle => 1,
                    MouseButton::Right => 2,
                    _ => return,
                };
                if b == 0 && self.touch.is_some() {
                    return;
                }
                if state == ElementState::Pressed {
                    self.buttons |= 1 << b;
                    self.mouse_event("down", b);
                } else {
                    self.buttons &= !(1 << b);
                    self.mouse_event("up", b);
                }
            }
            WindowEvent::Touch(t) => match t.phase {
                TouchPhase::Started if self.touch.is_none() && self.buttons & 1 == 0 => {
                    self.touch = Some(t.id);
                    self.pointer_event("down", 0, t.location);
                }
                TouchPhase::Moved if self.touch == Some(t.id) => {
                    self.pointer_event("drag", 0, t.location);
                }
                TouchPhase::Ended if self.touch == Some(t.id) => {
                    self.touch = None;
                    self.pointer_event("up", 0, t.location);
                }
                TouchPhase::Cancelled if self.touch == Some(t.id) => self.cancel_pointer(),
                _ => {}
            },
            WindowEvent::MouseWheel { delta, .. } => {
                let lines = match delta {
                    MouseScrollDelta::LineDelta(_, y) => y,
                    MouseScrollDelta::PixelDelta(p) => {
                        p.y as f32 / self.text.as_ref().map(|t| t.cell_h as f32).unwrap_or(16.0)
                    }
                };
                if self.mods.control_key() {
                    self.zoom_wheel += lines;
                    let steps = self.zoom_wheel.trunc();
                    self.zoom_wheel -= steps;
                    if steps != 0.0 {
                        self.push(json!({"type": "zoom", "steps": (steps as i32).clamp(-10, 10)}));
                    }
                    return;
                }
                let notches = lines.round() as i32;
                for _ in 0..notches.unsigned_abs().min(10) {
                    let Some((x, y)) = self.mouse.map(|p| self.cell_at(p)) else { break };
                    self.push(
                        json!({"type": "mouse", "action": "wheel", "x": x, "y": y, "button": 0,
                                     "grid": self.grid,
                                     "dy": if notches > 0 { -1 } else { 1 }}),
                    );
                }
            }
            WindowEvent::DroppedFile(path) => {
                let path = match path.to_str() {
                    Some(text) => json!(text),
                    // serde's strings are UTF-8; leave surrogateescape units in an array.
                    None => json!(crate::natives::os_string::to_utf16(path.as_os_str())),
                };
                self.push(json!({"type": "drop", "path": path}));
            }
            WindowEvent::RedrawRequested => self.draw(),
            _ => {}
        }
    }
}

/// EDWIN_TRACE's log line (stderr is the terminal's no longer; the trace goes to the log file JS keeps).
fn trace(s: &str) {
    if std::env::var_os("EDWIN_TRACE").is_some() {
        eprintln!("edwin: {s}");
    }
}

/// Each key's time from arriving to being on the screen, appended to EDWIN_GUI_LATENCY_LOG (microseconds).
fn latency(d: Duration) {
    if let Some(p) = std::env::var_os("EDWIN_GUI_LATENCY_LOG") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(p)
        {
            let _ = writeln!(f, "{}", d.as_micros());
        }
    }
}

fn prefers_reduced_motion() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION};
        let mut enabled = 1i32;
        // SAFETY: this query writes one Win32 BOOL to the supplied pointer.
        return unsafe {
            SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&mut enabled as *mut i32).cast(), 0) != 0
        } && enabled == 0;
    }
    #[cfg(not(target_os = "windows"))]
    false
}

#[cfg(target_os = "linux")]
fn start_gnome_motion_probe(event_loop: &EventLoop<Wake>) -> Option<mpsc::Receiver<bool>> {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").ok()?;
    if !desktop.split(':').any(|s| s.eq_ignore_ascii_case("gnome")) {
        return None;
    }
    let (tx, rx) = mpsc::channel();
    let proxy = event_loop.create_proxy();
    let deadline = Instant::now() + Duration::from_millis(100);
    std::thread::Builder::new()
        .name("edwin-reduced-motion".into())
        .spawn(move || {
            let reduced = query_gnome_motion(
                std::process::Command::new("gsettings")
                    .args(["get", "org.gnome.desktop.interface", "enable-animations"]),
                deadline,
            );
            if tx.send(reduced).is_ok() {
                let _ = proxy.send_event(Wake);
            }
        })
        .ok()?;
    Some(rx)
}

#[cfg(target_os = "linux")]
fn query_gnome_motion(command: &mut std::process::Command, deadline: Instant) -> bool {
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::process::Stdio;

    if Instant::now() >= deadline {
        return false;
    }
    let Ok(mut child) = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
    else {
        return false;
    };
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => break,
                Ok(Some(_)) => return false,
                Ok(None) => {
                    std::thread::sleep(remaining.min(Duration::from_millis(5)));
                    continue;
                }
                Err(_) => {}
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        return false;
    }
    let mut stdout = child.stdout.take().unwrap();
    let mut pipe = libc::pollfd { fd: stdout.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    // SAFETY: one initialized descriptor, still owned by stdout. HUP guarantees a read cannot
    // wait on a descendant that inherited the pipe even though the direct child has exited.
    if unsafe { libc::poll(&mut pipe, 1, 0) } != 1 || pipe.revents & libc::POLLHUP == 0 {
        return false;
    }
    let mut output = [0; 7];
    matches!(stdout.read(&mut output), Ok(6)) && &output[..6] == b"false\n" && Instant::now() < deadline
}

pub struct Gui {
    event_loop: EventLoop<Wake>,
    app: App,
    waker: Waker,
}

/// The event loop connected to the display; winit builds only one per process.
fn event_loop() -> Result<EventLoop<Wake>, String> {
    let mut builder = EventLoop::<Wake>::with_user_event();
    sys::window::configure(&mut builder);
    builder
        .build()
        .map_err(|e| format!("cannot reach the display: {e}"))
}

/// Checks the detached frame's display without looking for a GPU adapter.
#[cfg(target_os = "linux")]
pub fn probe() -> Option<String> {
    sys::window::unavailable().or_else(|| event_loop().err())
}

impl Gui {
    /// Opens a window of COLS x ROWS cells, titled TITLE for good when one is given, or says why it cannot be opened.
    pub fn open((cols, rows): (u32, u32), title: Option<String>) -> Result<Gui, String> {
        let mut event_loop = event_loop()?;
        let (family, points) = text::font_setting();
        let font_override = points.and_then(font_size::from_points);
        let mut app = App {
            gfx: None,
            error: None,
            instance: None,
            text: None,
            family,
            font_px: font_override.unwrap_or(font_size::DEFAULT),
            start: (cols.clamp(8, 1000), rows.clamp(3, 500)),
            scale: 1.0,
            pad: 2.0,
            grid: 0,
            events: Vec::new(),
            clipboard: None,
            image_worker: None,
            image_id: 0,
            model: None,
            title: String::new(),
            fixed_title: title,
            theme: String::new(),
            mods: ModifiersState::empty(),
            mouse: None,
            touch: None,
            zoom_wheel: 0.0,
            buttons: 0,
            cursor: None,
            scroll: Scroll::default(),
            fades: Fades::default(),
            reduced_motion: prefers_reduced_motion(),
            #[cfg(target_os = "linux")]
            reduced_motion_probe: start_gnome_motion_probe(&event_loop),
            frame_period: Duration::from_nanos(16_666_667),
            next_frame: None,
            exit: false,
            key_at: None,
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while app.gfx.is_none() && app.error.is_none() && Instant::now() < deadline {
            if let PumpStatus::Exit(_) =
                event_loop.pump_app_events(Some(Duration::from_millis(10)), &mut app)
            {
                break;
            }
        }
        if let Some(e) = app.error.take() {
            return Err(e);
        }
        if app.gfx.is_none() {
            return Err("the window did not open".into());
        }
        bridge::with(|b| {
            b.font_px = app.font_px;
            b.font_override = font_override.is_some();
        });
        if app.reduced_motion {
            app.push(json!({"type": "reduced-motion", "reduced": true}));
        }
        match Clipboard::start(event_loop.create_proxy()) {
            Ok(clipboard) => app.clipboard = Some(clipboard),
            Err(e) => trace(&format!("no clipboard worker: {e}")),
        }
        bridge::with(|b| b.primary_selection = app.clipboard.is_some() && Selection::Primary.supported());
        let texture_limit = app.gfx.as_ref().unwrap().renderer.device.limits().max_texture_dimension_2d
            .min(images::MAX_TEXTURE_DIMENSION);
        match images::Worker::start(event_loop.create_proxy(), texture_limit) {
            Ok(worker) => app.image_worker = Some(worker),
            Err(e) => trace(&format!("no inline image worker: {e}")),
        }
        let waker = Waker::start(event_loop.create_proxy());
        Ok(Gui {
            event_loop,
            app,
            waker,
        })
    }

    /// Waits up to TIMEOUT (None: until something happens) and handles the window's events.
    pub fn pump(&mut self, timeout: Option<Duration>) {
        let frame = self.app.next_frame.map(|at| at.saturating_duration_since(Instant::now()));
        let timeout = if self.app.events.is_empty() {
            match (timeout, frame) {
                (Some(js), Some(frame)) => Some(js.min(frame)),
                (js, frame) => js.or(frame),
            }
        } else {
            Some(Duration::ZERO)
        };
        let status = self.waker.pump(timeout, |timeout| {
            self.event_loop.pump_app_events(timeout, &mut self.app)
        });
        if let PumpStatus::Exit(_) = status {
            self.app.exit = true;
        }
    }

    /// The events for JS since the last call, as JSON.
    pub fn take_events(&mut self) -> Vec<String> {
        std::mem::take(&mut self.app.events)
    }

    /// Draws what JS drew this turn and does what it asked.
    pub fn present(&mut self) {
        self.app.present();
    }

    /// The window is gone (destroyed by the system).
    pub fn closed(&self) -> bool {
        self.app.exit
    }
}

#[cfg(test)]
mod tests {
    use super::model::Model;
    use super::render::render_rgba;
    use super::text::Text;

    /// No font or no GPU adapter here: the test passes, saying so, or fails under EDWIN_TEST_REQUIRE_GUI (the
    /// package's check sets it, with lavapipe as the adapter).
    fn skipped(why: &str) {
        assert!(
            std::env::var_os("EDWIN_TEST_REQUIRE_GUI").is_none(),
            "cannot render ({why}), and EDWIN_TEST_REQUIRE_GUI is set"
        );
        eprintln!("skipped: {why}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn gnome_motion_probe_accepts_a_prompt_answer_and_times_out_a_hung_child() {
        use super::query_gnome_motion;
        use std::process::Command;
        use std::time::{Duration, Instant};

        assert!(query_gnome_motion(
            Command::new("bash").args(["-c", "printf 'false\\n'"]),
            Instant::now() + Duration::from_secs(10),
        ));
        let (send, done) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let result = query_gnome_motion(
                Command::new("sleep").arg("30"),
                Instant::now() + Duration::from_millis(100),
            );
            let _ = send.send(result);
        });
        assert!(!done.recv_timeout(Duration::from_secs(10)).expect("hung process delayed the result"));
    }

    fn sample() -> Model {
        serde_json::from_str(include_str!("../../tests/model.json")).unwrap()
    }

    fn dump_ppm(out: impl AsRef<std::path::Path>, px: &[u8], w: u32, h: u32) {
        let mut ppm = format!("P6 {w} {h} 255\n").into_bytes();
        for p in px.chunks_exact(4) {
            ppm.extend_from_slice(&p[..3]);
        }
        std::fs::write(out, ppm).unwrap();
    }

    #[test]
    fn cursor_motion_draws_a_readable_transit_and_a_wide_block_at_rest() {
        use super::render::{render_rgba_frame, Projection};
        use super::{CursorMotion, Duration, Instant, Shape};
        let m: Model = serde_json::from_str(r##"{
            "cols":24,"rows":5,"focused":true,
            "faces":[{"bg":"#000","fg":"#fff"}],
            "lines":[[],[],[{"x":18,"w":2,"text":"漢","f":0,"cw":[2]}]],
            "cursor":{"x":18,"y":2,"shape":"box","color":"#fff","fg":"#000"}
        }"##).unwrap();
        let mut text = Text::new(None, 14.0);
        if text.empty {
            eprintln!("skipped: no fonts");
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let (w, h) = (m.cols * cw, m.rows * ch);
        let now = Instant::now();
        let scroll = super::Scroll::default();
        let fades = super::Fades::default();
        let mut motion = CursorMotion::new([1.0, 2.0], Shape::Bar, now);
        motion.update([18.0, 2.0], Shape::Box, now, Duration::from_millis(80));
        let dump_dir = std::env::var_os("EDWIN_TEST_MOTION_DUMP").map(std::path::PathBuf::from);
        for ms in [0, 16, 32, 48, 64, 80] {
            if dump_dir.is_none() && ms != 32 && ms != 80 {
                continue;
            }
            let at = now + Duration::from_millis(ms);
            let f = motion.frame(at);
            let px = match render_rgba_frame(&m, &mut text, (w, h), Projection {
                cursor: Some(&f), scroll: &scroll, fades: &fades, now: at,
            }) {
                Ok(p) => p,
                Err(e) => {
                    assert!(dump_dir.is_none(), "cannot dump motion: {e}");
                    eprintln!("skipped: {e}");
                    return;
                }
            };
            let red = |x, y| px[((y * w + x) * 4) as usize];
            if ms == 32 {
                assert!((1..255).contains(&red(14 * cw, 2 * ch + ch / 2)));
                assert_eq!(red(0, 2 * ch + ch / 2), 0);
            }
            if ms == 80 {
                assert_eq!(red(20 * cw - 1, 2 * ch), 255, "block includes the wide glyph's second cell");
                assert_eq!(red(20 * cw, 2 * ch), 0);
            }
            if let Some(dir) = &dump_dir {
                std::fs::create_dir_all(dir).unwrap();
                dump_ppm(dir.join(format!("cursor-{ms:03}.ppm")), &px, w, h);
            }
        }
    }

    #[test]
    fn scroll_motion_draws_outgoing_rows_without_moving_split_chrome() {
        use super::render::{render_rgba_frame, Projection};
        use super::{CursorMotion, Duration, Instant, Scroll, Shape};
        use serde_json::json;
        let viewport = |start: u32, cursor_y: u32| -> Model {
            let keys: Vec<_> = (start..start + 4).map(|i| [10 * i, 0]).collect();
            let lines: Vec<_> = (0..7).map(|y| {
                let (s, f) = if (1..=4).contains(&y) {
                    let n = start + y - 1;
                    (format!(" row {n:02}   "), n + 1)
                } else { (" modeline ".to_owned(), 7) };
                json!([{"x":0,"w":10,"text":s,"f":f},
                    {"x":11,"w":12,"text":" other pane ","f":8}])
            }).collect();
            serde_json::from_value(json!({
                "cols":23,"rows":7,"focused":true,
                "faces":[{"bg":"#000","fg":"#fff"},{"bg":"#200"},{"bg":"#400"},{"bg":"#600"},
                    {"bg":"#800"},{"bg":"#a00"},{"bg":"#c00"},{"bg":"#008"},{"bg":"#080"}],
                "lines":lines,"cursor":{"x":2,"y":cursor_y,"shape":"bar","color":"#fff"},
                "windows":[{"id":1,"x":0,"y":1,"w":10,"h":5,"buffer":"test",
                    "scroll":{"bufferId":"1","version":1,"folds":0,"textX":0,"textW":10,
                              "horizontal":0,"keys":keys}}]
            })).unwrap()
        };
        let (old, new) = (viewport(0, 3), viewport(2, 2));
        let mut text = Text::new(None, 14.0);
        if text.empty {
            eprintln!("skipped: no fonts");
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let (w, h) = (new.cols * cw, new.rows * ch);
        let start = Instant::now();
        let time = Duration::from_millis(100);
        let mut scroll = Scroll::default();
        let fades = super::Fades::default();
        scroll.update(Some(&old), &new, start, time);
        let mut cursor = CursorMotion::new([2.0, 3.0], Shape::Bar, start);
        cursor.rebase_y(-scroll.shift(1, start));
        cursor.update([2.0, 2.0], Shape::Bar, start, Duration::from_millis(80));
        let dump_dir = std::env::var_os("EDWIN_TEST_MOTION_DUMP").map(std::path::PathBuf::from);
        for ms in [0, 16, 33, 50, 67, 83, 100] {
            if dump_dir.is_none() && !matches!(ms, 0 | 50 | 100) {
                continue;
            }
            let at = start + Duration::from_millis(ms);
            let px = match render_rgba_frame(&new, &mut text, (w, h), Projection {
                cursor: Some(&cursor.frame(at)), scroll: &scroll, fades: &fades, now: at,
            }) {
                Ok(p) => p,
                Err(e) => {
                    assert!(dump_dir.is_none(), "cannot dump motion: {e}");
                    eprintln!("skipped: {e}");
                    return;
                }
            };
            let rgb = |x, y| {
                let i = ((y * w + x) * 4) as usize;
                [px[i], px[i + 1], px[i + 2]]
            };
            assert_eq!(rgb(10 * cw, 2 * ch), [0, 0, 0], "divider");
            assert_eq!(rgb(w - 1, 2 * ch), [0, 0x88, 0], "right pane");
            assert_eq!(rgb(10 * cw - 1, 5 * ch), [0, 0, 0x88], "modeline");
            assert_eq!(rgb(10 * cw - 1, ch / 2), [0, 0, 0x88], "area above pane");
            match ms {
                0 => {
                    assert_eq!(rgb(10 * cw - 1, ch), [0x22, 0, 0], "old top row");
                    assert_eq!(rgb(2 * cw, 3 * ch + 1), [255; 3], "caret starts at its previous screen position");
                }
                50 => {
                    assert_eq!(rgb(10 * cw - 1, ch), [0x44, 0, 0], "outgoing strip");
                    assert_eq!(rgb(10 * cw - 1, ch + ch / 2), [0x66, 0, 0], "incoming strip");
                }
                100 => {
                    assert_eq!(rgb(10 * cw - 1, ch), [0x66, 0, 0], "new top row");
                    assert_eq!(rgb(2 * cw, 2 * ch + 1), [255; 3], "caret lands in its logical cell");
                    assert_eq!(scroll.end(at), None);
                }
                _ => {}
            }
            if let Some(dir) = &dump_dir {
                std::fs::create_dir_all(dir).unwrap();
                dump_ppm(dir.join(format!("scroll-{ms:03}.ppm")), &px, w, h);
            }
        }
    }

    #[test]
    fn fade_motion_draws_selection_and_transfers_modeline_emphasis() {
        use super::render::{render_rgba_frame, Projection};
        use super::{Duration, Fades, Instant, Scroll};
        use serde_json::json;
        let model = |selected: bool| -> Model {
            let (region, left, right) = if selected { (1, 2, 3) } else { (0, 3, 2) };
            serde_json::from_value(json!({
                "cols":9,"rows":3,"focused":true,
                "faces":[{"bg":"#000"},{"bg":"#f00","selectionBase":selected.then_some("#000")},
                    {"bg":"#0f0","focusOther":"#040"},{"bg":"#040","focusOther":"#0f0"}],
                "lines":[[{"x":0,"w":2,"text":"  ","f":region}],
                    [{"x":0,"w":4,"text":"    ","f":left},{"x":5,"w":4,"text":"    ","f":right}]],
                "windows":[{"id":1,"x":0,"y":0,"w":4,"h":2,"buffer":"left","selected":selected},
                    {"id":2,"x":5,"y":0,"w":4,"h":2,"buffer":"right","selected":!selected}]
            })).unwrap()
        };
        let (a, b) = (model(false), model(true));
        let mut text = Text::new(None, 14.0);
        if text.empty {
            eprintln!("skipped: no fonts");
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let (w, h) = (b.cols * cw, b.rows * ch);
        let start = Instant::now();
        let duration = Duration::from_millis(60);
        let scroll = Scroll::default();
        let mut fades = Fades::default();
        let dump_dir = std::env::var_os("EDWIN_TEST_MOTION_DUMP").map(std::path::PathBuf::from);
        let ms_values = if dump_dir.is_some() { &[0, 15, 30, 45, 60][..] } else { &[0, 30, 60][..] };
        for (direction, old, new, start) in [("in", &a, &b, start), ("out", &b, &a, start + duration)] {
            fades.update(Some(old), new, start, duration, duration);
            for &ms in ms_values {
                let at = start + Duration::from_millis(ms);
                let px = match render_rgba_frame(new, &mut text, (w, h), Projection {
                    cursor: None, scroll: &scroll, fades: &fades, now: at,
                }) {
                    Ok(p) => p,
                    Err(e) => {
                        assert!(dump_dir.is_none(), "cannot dump motion: {e}");
                        eprintln!("skipped: {e}");
                        return;
                    }
                };
                let channel = |x, y, c| px[((y * w + x) * 4 + c) as usize];
                let red = channel(0, 0, 0);
                let left = channel(0, ch, 1);
                let right = channel(6 * cw, ch, 1);
                if ms == 30 {
                    assert!((1..255).contains(&red), "region is partially tinted");
                    assert!((0x45..255).contains(&left) && (0x45..255).contains(&right));
                }
                if ms == 0 || ms == 60 {
                    let on = (direction == "in") == (ms == 60);
                    assert_eq!([red, left, right], if on { [255, 255, 0x44] } else { [0, 0x44, 255] });
                }
                if let Some(dir) = &dump_dir {
                    std::fs::create_dir_all(dir).unwrap();
                    dump_ppm(dir.join(format!("fade-{direction}-{ms:03}.ppm")), &px, w, h);
                }
            }
            assert_eq!(fades.end(start + duration), None);
        }
        fades.update(Some(&a), &b, start + duration * 3, Duration::ZERO, Duration::ZERO);
        assert_eq!(fades.end(start + duration * 3), None);
    }

    #[test]
    fn a_model_draws_its_faces_text_and_cursor() {
        let m = sample();
        let mut text = Text::new(None, 14.0);
        if text.empty {
            skipped("no fonts");
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let (w, h) = (m.cols * cw, m.rows * ch);
        let px = match render_rgba(&m, &mut text, w, h) {
            Ok(p) => p,
            Err(e) => {
                skipped(&e);
                return;
            }
        };
        if let Some(out) = std::env::var_os("EDWIN_TEST_DUMP") {
            dump_ppm(out, &px, w, h);
        }
        let at = |x: u32, y: u32| {
            let i = ((y * w + x) * 4) as usize;
            [px[i], px[i + 1], px[i + 2]]
        };
        // The default background, from faces[0].
        assert_eq!(at(w - 2, h / 2 + ch / 2), [0xfb, 0xf7, 0xf0]);
        // The cursor: a bar in its colour at its cell's left edge.
        let c = m.cursor.as_ref().unwrap();
        assert_eq!(
            at(c.x as u32 * cw, c.y as u32 * ch + ch / 2),
            [0x00, 0x68, 0x00]
        );
        // Text has ink: some pixel of the first row's line number is darker than the background.
        let row0: Vec<[u8; 3]> = (0..3 * cw)
            .flat_map(|x| (0..ch).map(move |y| (x, y)))
            .map(|(x, y)| at(x, y))
            .collect();
        assert!(
            row0.iter().any(|p| p[0] < 0x90),
            "the gutter's digit was drawn"
        );
        // The modeline row has its face's background.
        let ml = m.lines[m.rows as usize - 2]
            .iter()
            .find(|s| s.w > 3)
            .unwrap();
        let bg = super::model::color(m.faces[ml.f].bg.as_deref()).unwrap();
        let want = [
            (bg[0] * 255.0).round() as u8,
            (bg[1] * 255.0).round() as u8,
            (bg[2] * 255.0).round() as u8,
        ];
        let y = (m.rows - 2) * ch + 1;
        assert!(
            (0..w).any(|x| at(x, y) == want),
            "the modeline's background"
        );
    }

    #[test]
    fn another_writer_is_a_bar_and_a_name_tag() {
        let mut m = sample();
        m.presence.push(super::model::Presence {
            x: 10,
            y: 5,
            label: "yanni".into(),
            color: Some("#d33682".into()),
        });
        let mut text = Text::new(None, 14.0);
        if text.empty {
            skipped("no fonts");
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let (w, h) = (m.cols * cw, m.rows * ch);
        let px = match render_rgba(&m, &mut text, w, h) {
            Ok(p) => p,
            Err(e) => {
                skipped(&e);
                return;
            }
        };
        let at = |x: u32, y: u32| {
            let i = ((y * w + x) * 4) as usize;
            [px[i], px[i + 1], px[i + 2]]
        };
        let pink = [0xd3, 0x36, 0x82];
        assert_eq!(
            at(10 * cw, 5 * ch + ch / 2),
            pink,
            "the bar at the writer's cell"
        );
        // The tag sits on the row above, its background the writer's colour behind white letters.
        let tag: Vec<[u8; 3]> = (10 * cw..15 * cw).map(|x| at(x, 4 * ch + 1)).collect();
        assert!(tag.iter().all(|p| *p == pink), "the tag's background");
        let letters = (10 * cw..15 * cw).flat_map(|x| (4 * ch..5 * ch).map(move |y| (x, y)));
        assert!(
            letters.map(|(x, y)| at(x, y)).any(|p| p[1] > 0xc0),
            "the name in white"
        );
    }
}
