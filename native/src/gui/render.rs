//! Drawing a model with wgpu: one pipeline and one instanced quad per background run, glyph, image, line or
//! cursor, in stacking order. Glyphs share an atlas; inline images bind their own textures.

use super::fades::Fades;
use super::model::{self, DrawingCommand, DrawingPlacement, ImagePlacement, Model, Rgba};
use super::motion::CursorFrame;
use super::scroll::{Scroll, SCROLL_SLOTS};
use super::text::{self, Text};
use cosmic_text::CacheKey;
use std::collections::HashMap;
use std::time::Instant;

#[repr(C)]
#[derive(Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
pub struct Inst {
    pos: [f32; 2],
    size: [f32; 2],
    uv: [f32; 4],
    color: [f32; 4],
    kind: u32,
    motion: u32,
    _pad: [u32; 2], // First word carries the f32 radius of vector lines/circles.
}

const RECT: u32 = 0;
const MASK: u32 = 1;
const COLOR: u32 = 2;
const CURSOR_MASK: u32 = 3;
const TRAIL: u32 = 4;
const SELECTION_IN: u32 = 5;
const SELECTION_OUT: u32 = 6;
const FOCUS: u32 = 7;
const IMAGE: u32 = 8;
const DRAWING_LINE: u32 = 9;
const DRAWING_CIRCLE: u32 = 10;
const CURSOR_QUADS: usize = 5; // trail + four sides in a hollow cursor
const CURSOR_CLIP_ONLY: u32 = 1 << 31;

/// Consume the ghost columns of this segment. Current row segments are visited
/// left to right, so their portion of the scratch slice can be rebased in place.
fn segment_carets<'a>(
    seg: &model::Seg, cursor: Option<u32>, pending: &mut &'a mut [u32],
) -> text::Carets<'a> {
    let cursor = cursor.and_then(|x| x.checked_sub(seg.x)).filter(|&x| x < seg.w);
    let first = pending.partition_point(|&x| x < seg.x);
    let (_, rest) = std::mem::take(pending).split_at_mut(first);
    let end = rest.partition_point(|&x| x - seg.x < seg.w);
    let (ghosts, rest) = rest.split_at_mut(end);
    *pending = rest;
    for x in &mut *ghosts {
        *x -= seg.x;
    }
    text::Carets { cursor, ghosts }
}

const SHADER: &str = r#"
struct Globals { screen: vec2<f32>, atlas: vec2<f32>, cursor_fg: vec4<f32>, fades: vec4<f32> };
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
// 512 slots, matching SCROLL_SLOTS in scroll.rs (16 KiB).
struct ScrollPose { clip: vec4<f32>, shift: vec4<f32> };
@group(0) @binding(3) var<uniform> panes: array<ScrollPose, 512>;
struct In {
  @builtin(vertex_index) vi: u32,
  @location(0) pos: vec2<f32>, @location(1) size: vec2<f32>, @location(2) uv: vec4<f32>,
  @location(3) color: vec4<f32>, @location(4) kind: u32,
  @location(5) motion: u32,
  @location(6) radius: f32,
};
struct Out {
  @builtin(position) p: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) color: vec4<f32>,
  @location(2) @interpolate(flat) kind: u32,
  @location(3) @interpolate(flat) pane: u32,
  @location(4) @interpolate(flat) shape: vec4<f32>,
  @location(5) @interpolate(flat) radius: f32,
};
@vertex fn vs(i: In) -> Out {
  let corner = vec2<f32>(f32(i.vi & 1u), f32(i.vi >> 1u));
  var px = i.pos + corner * i.size;
  if (i.kind == 4u) {
    px = i.pos + corner.x * i.size + corner.y * i.uv.xy;
  }
  let pane = i.motion & 0x7fffffffu;
  if (pane != 0u && i.motion == pane) {
    px.y += panes[pane - 1u].shift.x;
  }
  var o: Out;
  o.p = vec4<f32>(px.x / g.screen.x * 2.0 - 1.0, 1.0 - px.y / g.screen.y * 2.0, 0.0, 1.0);
  o.uv = i.uv.xy + corner * i.uv.zw;
  if (i.kind != 8u) { o.uv /= g.atlas; }
  o.color = i.color;
  // Background rectangles reuse the atlas coordinates for their starting colour.
  if (i.kind == 5u) { o.color = mix(i.uv, i.color, g.fades.x); }
  if (i.kind == 6u) { o.color.a *= g.fades.x; }
  if (i.kind == 7u) { o.color = mix(i.uv, i.color, g.fades.y); }
  o.kind = i.kind;
  o.pane = pane;
  o.shape = i.uv;
  o.radius = i.radius;
  return o;
}
@fragment fn fs(o: Out) -> @location(0) vec4<f32> {
  if (o.pane != 0u) {
    let clip = panes[o.pane - 1u].clip;
    if (any(o.p.xy < clip.xy) || any(o.p.xy >= clip.zw)) { discard; }
  }
  if (o.kind == 8u) {
    // The stored pane bounds clip images even when the pane has no active scroll slot.
    if (o.pane == 0u && (any(o.p.xy < o.color.xy) || any(o.p.xy >= o.color.zw))) { discard; }
    return textureSampleLevel(tex, samp, o.uv, 0.0);
  }
  if (o.kind == 9u || o.kind == 10u) {
    var px = o.p.xy;
    if (o.pane != 0u) { px.y -= panes[o.pane - 1u].shift.x; }
    let d = px - o.shape.xy;
    var dist = length(d);
    if (o.kind == 9u) {
      let v = o.shape.zw - o.shape.xy;
      let t = clamp(dot(d, v) / max(dot(v, v), 0.000001), 0.0, 1.0);
      dist = length(d - t * v);
    }
    return vec4<f32>(o.color.rgb, o.color.a * clamp(o.radius + 0.5 - dist, 0.0, 1.0));
  }
  if (o.kind == 0u || o.kind >= 4u) { return o.color; }
  let t = textureSampleLevel(tex, samp, o.uv, 0.0);
  if (o.kind == 1u || o.kind == 3u) {
    let c = select(o.color, g.cursor_fg, o.kind == 3u && g.cursor_fg.a > 0.0);
    return vec4<f32>(c.rgb, c.a * t.a);
  }
  return t;
}
"#;

const ATLAS: u32 = 2048;

#[derive(Clone, Copy)]
struct Entry {
    u: u32,
    v: u32,
    w: u32,
    h: u32,
    left: i32,
    top: i32,
    color: bool,
}

#[derive(Default)]
struct Atlas {
    map: HashMap<CacheKey, Option<Entry>>,
    x: u32,
    y: u32,
    row: u32,
}

struct Full;

#[derive(Default)]
struct Scene {
    image_at: u32,
    image_ids: Vec<u32>,
    len: u32,
    cursor_at: u32,
    cursor_width: u32,
}

struct ImageTexture {
    bind: wgpu::BindGroup,
    bytes: usize,
    aspect: f32,
}

// Enough for all 64 entries in src/inline-images.ts without evicting a still-owned placement.
const IMAGE_CACHE_BYTES: usize = 64 * 4 * (super::images::MAX_TEXTURE_DIMENSION as usize).pow(2);

pub struct Renderer {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    bind: wgpu::BindGroup,
    layout: wgpu::BindGroupLayout,
    image_sampler: wgpu::Sampler,
    images: HashMap<u32, ImageTexture>,
    image_bytes: usize,
    globals: wgpu::Buffer,
    scroll_poses: wgpu::Buffer,
    poses: Vec<[f32; 8]>,
    atlas_tex: wgpu::Texture,
    atlas: Atlas,
    insts: wgpu::Buffer,
    cap: u64,
    scene: Option<Scene>,
    /// The target stores linear colours (an sRGB format): the model's sRGB colours are converted.
    linear: bool,
    /// Extra things to draw over the model: the input method's text being composed at the cursor.
    pub preedit: String,
}

fn to_linear(c: Rgba) -> Rgba {
    let f = |v: f32| {
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    [f(c[0]), f(c[1]), f(c[2]), c[3]]
}

fn texture_bind(
    device: &wgpu::Device, layout: &wgpu::BindGroupLayout, globals: &wgpu::Buffer,
    scroll_poses: &wgpu::Buffer, texture: &wgpu::Texture, sampler: &wgpu::Sampler,
) -> wgpu::BindGroup {
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("edwin"),
        layout,
        entries: &[
            wgpu::BindGroupEntry { binding: 0, resource: globals.as_entire_binding() },
            wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&view) },
            wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(sampler) },
            wgpu::BindGroupEntry { binding: 3, resource: scroll_poses.as_entire_binding() },
        ],
    })
}

impl Renderer {
    pub fn new(device: wgpu::Device, queue: wgpu::Queue, format: wgpu::TextureFormat) -> Renderer {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("edwin"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let globals = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("globals"),
            size: 48,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let scroll_poses = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("scroll poses"),
            size: (SCROLL_SLOTS * std::mem::size_of::<[f32; 8]>()) as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let atlas_tex = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("atlas"),
            size: wgpu::Extent3d {
                width: ATLAS,
                height: ATLAS,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("atlas"),
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            ..Default::default()
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("edwin"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let bind = texture_bind(&device, &layout, &globals, &scroll_poses, &atlas_tex, &sampler);
        let image_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("inline image"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("edwin"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let attrs = wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x2, 2 => Float32x4, 3 => Float32x4, 4 => Uint32, 5 => Uint32, 6 => Float32];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("edwin"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Inst>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &attrs,
                })],
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleStrip,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: Default::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        let cap = 4096;
        let insts = Self::inst_buffer(&device, cap);
        Renderer {
            device,
            queue,
            pipeline,
            bind,
            layout,
            image_sampler,
            images: HashMap::new(),
            image_bytes: 0,
            globals,
            scroll_poses,
            poses: Vec::new(),
            atlas_tex,
            atlas: Atlas::default(),
            insts,
            cap,
            scene: None,
            linear: format.is_srgb(),
            preedit: String::new(),
        }
    }

    fn inst_buffer(device: &wgpu::Device, n: u64) -> wgpu::Buffer {
        device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("instances"),
            size: n * std::mem::size_of::<Inst>() as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    }

    pub(super) fn add_image(
        &mut self, id: u32, (width, height): (u32, u32), aspect: f32, rgba: &[u8],
    ) -> Result<(), &'static str> {
        if rgba.len() > IMAGE_CACHE_BYTES - self.image_bytes {
            return Err("Inline image cache is full");
        }
        let size = wgpu::Extent3d { width, height, depth_or_array_layers: 1 };
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("inline image"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: if self.linear { wgpu::TextureFormat::Rgba8UnormSrgb } else { wgpu::TextureFormat::Rgba8Unorm },
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(4 * width), rows_per_image: Some(height) },
            size,
        );
        let bind = texture_bind(&self.device, &self.layout, &self.globals, &self.scroll_poses,
            &texture, &self.image_sampler);
        self.images.insert(id, ImageTexture { bind, bytes: rgba.len(), aspect });
        self.image_bytes += rgba.len();
        Ok(())
    }

    pub(super) fn release_image(&mut self, id: u32) -> bool {
        let Some(image) = self.images.remove(&id) else { return false };
        self.image_bytes -= image.bytes;
        self.invalidate();
        true
    }

    fn image_quad(
        &self, image: &ImagePlacement, (cw, ch): (f32, f32), pad: f32,
        [l, t, r, b]: [i32; 4], motion: u32, rows: std::ops::Range<i32>,
    ) -> Option<Inst> {
        let aspect = self.images.get(&image.id)?.aspect;
        let width = (image.w as f32 * cw).min(image.h as f32 * ch * aspect);
        let height = width / aspect;
        let x = pad + image.x as f32 * cw;
        let y = pad + image.y as f32 * ch;
        let first = ((rows.start - image.y) as f32 * ch).max(0.0);
        let last = ((rows.end - image.y) as f32 * ch).min(height);
        if width <= 0.0 || last <= first {
            return None;
        }
        Some(Inst {
            pos: [x, y + first],
            size: [width, last - first],
            uv: [0.0, first / height, 1.0, (last - first) / height],
            color: [pad + l as f32 * cw, pad + t as f32 * ch, pad + r as f32 * cw, pad + b as f32 * ch],
            kind: IMAGE,
            motion,
            _pad: [0; 2],
        })
    }

    fn drawing(
        &mut self, out: &mut Vec<Inst>, place: &DrawingPlacement, text: &mut Text,
        pad: f32, pane: &model::Pane, motion: u32,
    ) -> Result<(), Full> {
        let (cw, ch) = (text.cell_w as f32, text.cell_h as f32);
        let p = &place.picture;
        let scale = (place.w as f32 * cw / p.width).min(place.h as f32 * ch / p.height);
        if !scale.is_finite() || scale <= 0.0 {
            return Ok(());
        }
        let (x, y) = (pad + place.x as f32 * cw, pad + place.y as f32 * ch);
        let bounds = [x, y, (x + p.width * scale).min(pad + (pane.x + pane.w) as f32 * cw),
            (y + p.height * scale).min(pad + (pane.y + pane.h - 1) as f32 * ch)];
        let at = |[a, b]: [f32; 2]| [x + a * scale, y + b * scale];
        let clip = |pos: [f32; 2], size: [f32; 2]| {
            let pos_clipped = [pos[0].max(bounds[0]), pos[1].max(bounds[1])];
            let size_clipped = [
                (pos[0] + size[0]).min(bounds[2]) - pos_clipped[0],
                (pos[1] + size[1]).min(bounds[3]) - pos_clipped[1],
            ];
            (size_clipped[0] > 0.0 && size_clipped[1] > 0.0).then_some((pos_clipped, size_clipped))
        };
        let instance = |pos, size, color| Inst {
            pos, size, color, uv: [0.0; 4], kind: RECT, motion, _pad: [0; 2],
        };
        for cmd in &p.commands {
            match cmd {
                DrawingCommand::Rect(pos, [w, h], color) => {
                    if let Some((pos, size)) = clip(at(*pos), [w * scale, h * scale]) {
                        out.push(instance(pos, size, self.col(*color)));
                    }
                }
                DrawingCommand::Circle(center, radius, color) => {
                    let [cx, cy] = at(*center);
                    let r = radius * scale;
                    let edge = r + 0.5;
                    if r > 0.0 {
                        if let Some((pos, size)) = clip([cx - edge, cy - edge], [2.0 * edge; 2]) {
                            out.push(Inst { kind: DRAWING_CIRCLE, uv: [cx, cy, 0.0, 0.0],
                                _pad: [r.to_bits(), 0], ..instance(pos, size, self.col(*color)) });
                        }
                    }
                }
                DrawingCommand::Line(start, end, width, color) => {
                    let [ax, ay] = at(*start);
                    let [bx, by] = at(*end);
                    let r = width * scale * 0.5;
                    let edge = r + 0.5;
                    let raw = [ax.min(bx) - edge, ay.min(by) - edge];
                    let extent = [(ax - bx).abs() + edge * 2.0, (ay - by).abs() + edge * 2.0];
                    if let Some((pos, size)) = clip(raw, extent) {
                        out.push(Inst { kind: DRAWING_LINE, uv: [ax, ay, bx, by],
                            _pad: [r.to_bits(), 0], ..instance(pos, size, self.col(*color)) });
                    }
                }
                DrawingCommand::Text(pos, caption, px, color) => {
                    let [x, y] = at(*pos);
                    let scale = scale * px / text.px;
                    if !scale.is_finite() || scale <= 0.0 {
                        continue;
                    }
                    let color = self.col(*color);
                    let shaped = text.buffer(caption, 0);
                    for run in shaped.layout_runs() {
                        for g in run.glyphs {
                            let g = g.physical((0.0, 0.0), 1.0);
                            if let Some(e) = self.glyph(text, g.cache_key)? {
                                let pos = [x + (g.x + e.left) as f32 * scale, y + (g.y - e.top) as f32 * scale];
                                if let Some((p, size)) = clip(pos, [e.w as f32 * scale, e.h as f32 * scale]) {
                                    out.push(Inst {
                                        uv: [e.u as f32 + (p[0] - pos[0]) / scale, e.v as f32 + (p[1] - pos[1]) / scale,
                                            size[0] / scale, size[1] / scale],
                                        kind: if e.color { COLOR } else { MASK },
                                        ..instance(p, size, color)
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// The atlas entry of a glyph, rasterized and uploaded the first time; None for one with no ink.
    fn glyph(&mut self, text: &mut Text, key: CacheKey) -> Result<Option<Entry>, Full> {
        if let Some(e) = self.atlas.map.get(&key) {
            return Ok(*e);
        }
        let Some(r) = text.raster(key) else {
            self.atlas.map.insert(key, None);
            return Ok(None);
        };
        let a = &mut self.atlas;
        if r.w + 1 > ATLAS || r.h + 1 > ATLAS {
            a.map.insert(key, None);
            return Ok(None);
        }
        if a.x + r.w + 1 > ATLAS {
            a.x = 0;
            a.y += a.row + 1;
            a.row = 0;
        }
        if a.y + r.h + 1 > ATLAS {
            return Err(Full);
        }
        let e = Entry {
            u: a.x,
            v: a.y,
            w: r.w,
            h: r.h,
            left: r.left,
            top: r.top,
            color: r.color,
        };
        a.x += r.w + 1;
        a.row = a.row.max(r.h);
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.atlas_tex,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: e.u,
                    y: e.v,
                    z: 0,
                },
                aspect: wgpu::TextureAspect::All,
            },
            &r.rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4 * r.w),
                rows_per_image: Some(r.h),
            },
            wgpu::Extent3d {
                width: r.w,
                height: r.h,
                depth_or_array_layers: 1,
            },
        );
        self.atlas.map.insert(key, Some(e));
        Ok(Some(e))
    }

    fn col(&self, c: Rgba) -> [f32; 4] {
        if self.linear {
            to_linear(c)
        } else {
            c
        }
    }

    /// The background colour of the model (its default face), as the clear colour.
    pub fn background(m: &Model) -> Rgba {
        m.faces
            .first()
            .and_then(|f| model::color(f.bg.as_deref()))
            .unwrap_or(if m.theme == "light" {
                [0.984, 0.969, 0.941, 1.0]
            } else {
                [0.051, 0.055, 0.110, 1.0]
            })
    }

    /// The instances that draw M in cells of TEXT, PAD pixels in from the edges.
    fn scene(
        &mut self,
        m: &Model,
        text: &mut Text,
        pad: f32,
        scale: f32,
        scroll: &Scroll,
        fades: &Fades,
    ) -> Result<(Vec<Inst>, Scene), Full> {
        let (cw, ch) = (text.cell_w as f32, text.cell_h as f32);
        let line = scale.round().max(1.0);
        let default = model::Face::default();
        let def = m.faces.first().unwrap_or(&default);
        let def_fg = model::color(def.fg.as_deref()).unwrap_or([0.5, 0.5, 0.5, 1.0]);
        let def_bg = Self::background(m);
        let at = |x: f32, y: f32| (pad + x * cw, pad + y * ch);
        let rect = |r: &Self, x: f32, y: f32, w: f32, h: f32, c: Rgba| Inst {
            pos: [x, y],
            size: [w, h],
            uv: [0.0; 4],
            color: r.col(c),
            kind: RECT,
            motion: 0,
            _pad: [0; 2],
        };
        let (mut under, mut glyphs, mut over, mut top) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let cursor = m.cursor.as_ref();
        let ligatures = m.ligatures.unwrap_or(true);
        let mut cursor_w = 1;
        let mut paint = |this: &mut Self, seg: &model::Seg, face: &model::Face, y: i32,
                         slot, current, carets: text::Carets<'_>| -> Result<(), Full> {
                let paint_rect = |r: &Self, x, y, w, h, c| Inst { motion: slot, ..rect(r, x, y, w, h, c) };
                let fg = model::color(face.fg.as_deref()).unwrap_or(def_fg);
                let bg = model::color(face.bg.as_deref()).unwrap_or(def_bg);
                let (sx, sy) = at(seg.x as f32, y as f32);
                let mut background = paint_rect(this, sx, sy, seg.w as f32 * cw, ch, bg);
                if current {
                    if let Some(base) = model::color(face.selection_base.as_deref()) {
                        background.kind = SELECTION_IN;
                        background.uv = this.col(base);
                    } else if let Some(other) = model::color(face.focus_other.as_deref()) {
                        let from = m.windows.iter()
                            .find(|p| y == p.y + p.h - 1 && (p.x..p.x + p.w).contains(&(seg.x as i32)))
                            .and_then(|p| fades.focus_from(p));
                        if let Some(from) = from {
                            background.kind = FOCUS;
                            let other = this.col(other);
                            background.uv = std::array::from_fn(|i| other[i] + (background.color[i] - other[i]) * from);
                        }
                    }
                }
                if bg != def_bg || background.kind != RECT {
                    under.push(background);
                }
                let w = face.weight.unwrap_or(400.0);
                let style = if face.bold || w >= 600.0 {
                    text::BOLD
                } else if w >= 500.0 {
                    text::MEDIUM
                } else {
                    0
                } | if face.italic { text::ITALIC } else { 0 };
                let shaped = text.shape_segment(
                    &seg.text, &seg.cw, seg.w, style, carets, ligatures,
                );
                if let Some(w) = shaped.cursor_w {
                    cursor_w = w;
                }
                if !shaped.glyphs.is_empty() {
                    let color = this.col(fg);
                    for (i, g) in shaped.glyphs.iter().enumerate() {
                        if let Some(e) = this.glyph(text, g.key)? {
                            glyphs.push(Inst {
                                pos: [sx + (g.x + e.left) as f32, sy + (g.y - e.top) as f32],
                                size: [e.w as f32, e.h as f32],
                                uv: [e.u as f32, e.v as f32, e.w as f32, e.h as f32],
                                color,
                                kind: if e.color { COLOR } else if shaped.cursor_glyphs.contains(&i) { CURSOR_MASK } else { MASK },
                                motion: slot,
                                _pad: [0; 2],
                            });
                        }
                    }
                }
                let sw = seg.w as f32 * cw;
                if face.underline {
                    over.push(paint_rect(this, sx, sy + text.baseline + line, sw, line, fg));
                }
                if face.strike {
                    over.push(paint_rect(this, sx, sy + ch / 2.0, sw, line, fg));
                }
                if face.boxed {
                    outline(
                        &mut over,
                        |x, y, w, h| paint_rect(this, x, y, w, h, fg),
                        sx,
                        sy,
                        sw,
                        ch,
                        line,
                    );
                }
                Ok(())
        };
        let ghosts = if ligatures { m.ghosts.as_slice() } else { &[] };
        let mut columns = Vec::with_capacity(ghosts.len()); // Reused across every row and segment.
        for (y, row) in m.lines.iter().enumerate() {
            let y = y as i32;
            let cursor_x = cursor.filter(|c| c.y == y).and_then(|c| u32::try_from(c.x).ok());
            columns.clear();
            columns.extend(ghosts.iter().filter(|g| g.y == y).filter_map(|g| u32::try_from(g.x).ok()));
            columns.sort_unstable();
            columns.dedup();
            let mut pending = columns.as_mut_slice();
            for seg in row {
                let slot = scroll.slot_at(seg.x as i32, y);
                let carets = segment_carets(seg, cursor_x, &mut pending);
                paint(self, seg, m.faces.get(seg.f).unwrap_or(def), y, slot, true, carets)?;
            }
        }
        for (i, pane) in scroll.panes.iter().enumerate() {
            for row in &pane.history {
                for seg in &row.segments {
                    paint(self, seg, row.faces.get(seg.f).unwrap_or(def),
                        pane.bounds[1] + row.index, i as u32 + 1, false, text::Carets::default())?;
                }
            }
        }
        for band in &fades.released {
            let (x, y) = at(band.x as f32, band.y as f32);
            under.push(Inst {
                kind: SELECTION_OUT,
                motion: scroll.slot_at(band.x, band.y),
                ..rect(self, x, y, band.w as f32 * cw, ch, band.color)
            });
        }
        for g in &m.ghosts {
            let motion = scroll.slot_at(g.x, g.y);
            let (x, y) = at(g.x as f32, g.y as f32);
            let c = [def_fg[0], def_fg[1], def_fg[2], 0.5];
            outline(
                &mut over,
                |a, b, w, h| Inst { motion, ..rect(self, a, b, w, h, c) },
                x,
                y,
                cw,
                ch,
                line,
            );
        }
        let mut top_glyphs = Vec::new();
        for p in &m.presence {
            let motion = scroll.slot_at(p.x, p.y);
            let c = model::color(p.color.as_deref()).unwrap_or(def_fg);
            let (x, y) = at(p.x as f32, p.y as f32);
            over.push(Inst { motion, ..rect(self, x, y, (2.0 * scale).round().max(1.0), ch, c) });
            if !p.label.is_empty() {
                // The writer's name in a tag above the line (below it on the first row).
                let ly = if p.y > 0 { p.y - 1 } else { p.y + 1 };
                let label: Vec<char> = p.label.chars().take(24).collect();
                let (lx, lyp) = at(p.x as f32, ly as f32);
                top.push(Inst { motion, ..rect(self, lx, lyp, label.len() as f32 * cw, ch, c) });
                for (i, chr) in label.iter().enumerate() {
                    let s = chr.to_string();
                    let placed: Vec<text::Glyph> = text.shape(&s, text::MEDIUM).to_vec();
                    for g in placed {
                        if let Some(e) = self.glyph(text, g.key)? {
                            top_glyphs.push(Inst {
                                pos: [
                                    lx + i as f32 * cw + (g.x + e.left) as f32,
                                    lyp + (g.y - e.top) as f32,
                                ],
                                size: [e.w as f32, e.h as f32],
                                uv: [e.u as f32, e.v as f32, e.w as f32, e.h as f32],
                                color: self.col([1.0, 1.0, 1.0, 1.0]),
                                kind: if e.color { COLOR } else { MASK },
                                motion,
                                _pad: [0; 2],
                            });
                        }
                    }
                }
            }
        }
        if let (Some(c), false) = (cursor, self.preedit.is_empty()) {
            // The input method's composition, at the cursor, underlined.
            let pre = self.preedit.clone();
            let chars: Vec<char> = pre.chars().collect();
            let n: u32 = chars.iter().map(|&c| preedit_width(c)).sum();
            let (x, y) = at(c.x as f32, c.y as f32);
            top.push(rect(self, x, y, n as f32 * cw, ch, def_bg));
            top.push(rect(
                self,
                x,
                y + text.baseline + line,
                n as f32 * cw,
                line,
                def_fg,
            ));
            let mut dx = 0.0;
            for chr in chars {
                let placed: Vec<text::Glyph> = text.shape(&chr.to_string(), 0).to_vec();
                for g in placed {
                    if let Some(e) = self.glyph(text, g.key)? {
                        top_glyphs.push(Inst {
                            pos: [x + dx + (g.x + e.left) as f32, y + (g.y - e.top) as f32],
                            size: [e.w as f32, e.h as f32],
                            uv: [e.u as f32, e.v as f32, e.w as f32, e.h as f32],
                            color: self.col(def_fg),
                            kind: if e.color { COLOR } else { MASK },
                            motion: 0,
                            _pad: [0; 2],
                        });
                    }
                }
                dx += preedit_width(chr) as f32 * cw;
            }
        }
        let mut all = under;
        let image_at = all.len() as u32;
        let mut image_ids = Vec::new();
        for image in &m.images {
            let Some(pane) = m.windows.iter().find(|p| p.contains_text(image.x, image.y)) else { continue };
            let bounds = [pane.x, pane.y, pane.x + pane.w, pane.y + pane.h - 1];
            let motion = scroll.slot_at(image.x, image.y);
            if let Some(quad) = self.image_quad(image, (cw, ch), pad, bounds, motion, bounds[1]..bounds[3]) {
                all.push(quad);
                image_ids.push(image.id);
            }
        }
        for (i, pane) in scroll.panes.iter().enumerate() {
            for saved in &pane.images {
                if let Some(quad) = self.image_quad(&saved.image, (cw, ch), pad, pane.bounds, i as u32 + 1, saved.rows.clone()) {
                    all.push(quad);
                    image_ids.push(saved.image.id);
                }
            }
        }
        for drawing in &m.drawings {
            let Some(pane) = m.windows.iter().find(|p| p.contains_text(drawing.x, drawing.y)) else { continue };
            self.drawing(&mut all, drawing, text, pad, pane, scroll.slot_at(drawing.x, drawing.y))?;
        }
        let cursor_at = all.len() as u32;
        if cursor.is_some() {
            all.resize(all.len() + CURSOR_QUADS, bytemuck::Zeroable::zeroed());
        }
        all.append(&mut glyphs);
        all.append(&mut over);
        all.append(&mut top);
        all.append(&mut top_glyphs);
        let scene = Scene { len: all.len() as u32, image_at, image_ids, cursor_at, cursor_width: cursor_w };
        Ok((all, scene))
    }

    pub(super) fn invalidate(&mut self) {
        self.scene = None;
    }

    pub(super) fn clear_glyphs(&mut self) {
        self.atlas = Atlas::default();
        self.invalidate();
    }

    /// Draws M into TARGET, (W, H) pixels.
    pub fn draw(
        &mut self,
        m: &Model,
        text: &mut Text,
        target: &wgpu::TextureView,
        (w, h): (u32, u32),
        pad: f32,
        scale: f32,
        motion: Projection<'_>,
    ) {
        let Projection { cursor, scroll, fades, now } = motion;
        if self.scene.is_none() {
            let (insts, scene) = match self.scene(m, text, pad, scale, scroll, fades) {
                Ok(v) => v,
                Err(Full) => {
                    // The atlas is full: start it again with this frame's glyphs only.
                    self.atlas = Atlas::default();
                    self.scene(m, text, pad, scale, scroll, fades).unwrap_or_default()
                }
            };
            let n = insts.len() as u64;
            if n > self.cap {
                self.cap = n.next_power_of_two();
                self.insts = Self::inst_buffer(&self.device, self.cap);
            }
            if n > 0 {
                self.queue.write_buffer(&self.insts, 0, bytemuck::cast_slice(&insts));
            }
            self.scene = Some(scene);
        }
        let scene = self.scene.as_ref().unwrap();
        let (cw, ch) = (text.cell_w as f32, text.cell_h as f32);
        self.poses.clear();
        self.poses.extend(scroll.panes.iter().map(|p| {
            let [l, t, r, b] = p.bounds;
            let shift = (p.shift(now) * ch).round();
            [pad + l as f32 * cw, pad + t as f32 * ch, pad + r as f32 * cw, pad + b as f32 * ch,
                shift, 0.0, 0.0, 0.0]
        }));
        if !self.poses.is_empty() {
            self.queue.write_buffer(&self.scroll_poses, 0, bytemuck::cast_slice(&self.poses));
        }
        let mut inverse = [0.0; 4];
        if let (Some(f), Some(c)) = (cursor, &m.cursor) {
            let color = model::color(c.color.as_deref())
                .or_else(|| model::color(m.faces.first()?.fg.as_deref()))
                .unwrap_or([0.5, 0.5, 0.5, 1.0]);
            let slot = scroll.slot_at(c.x, c.y);
            let mut quads = cursor_quads(f, text, pad, scale, scene.cursor_width as f32, self.col(color));
            let mut clipped = false;
            if slot != 0 {
                let pose = self.poses[(slot - 1) as usize];
                let y = pad + f.head[1] * ch + pose[4];
                let pin = y.clamp(pose[1], pose[3] - ch) - y;
                clipped = pin != 0.0;
                for inst in &mut quads {
                    inst.pos[1] += pose[4] + pin;
                    inst.motion = slot | CURSOR_CLIP_ONLY;
                    if clipped {
                        inst.color[3] *= 0.45;
                    }
                }
            }
            if !clipped && f.end.is_none() && f.shape == [0.0; 4] {
                inverse = self.col(model::color(c.fg.as_deref()).unwrap_or_else(|| Self::background(m)));
            }
            if scene.len != 0 {
                self.queue.write_buffer(&self.insts, u64::from(scene.cursor_at) * std::mem::size_of::<Inst>() as u64,
                    bytemuck::cast_slice(&quads));
            }
        }
        let [selection, focus] = fades.weights(now);
        let g = [w as f32, h as f32, ATLAS as f32, ATLAS as f32,
            inverse[0], inverse[1], inverse[2], inverse[3], selection, focus, 0.0, 0.0];
        self.queue.write_buffer(&self.globals, 0, bytemuck::cast_slice(&g));
        let n = u64::from(scene.len);
        let bg = self.col(Self::background(m));
        let mut enc = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("frame"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: bg[0] as f64,
                            g: bg[1] as f64,
                            b: bg[2] as f64,
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if n > 0 {
                pass.set_pipeline(&self.pipeline);
                pass.set_vertex_buffer(
                    0,
                    self.insts.slice(..n * std::mem::size_of::<Inst>() as u64),
                );
                if scene.image_ids.is_empty() {
                    pass.set_bind_group(0, &self.bind, &[]);
                    pass.draw(0..4, 0..scene.len);
                } else {
                    if scene.image_at != 0 {
                        pass.set_bind_group(0, &self.bind, &[]);
                        pass.draw(0..4, 0..scene.image_at);
                    }
                    for (i, id) in (scene.image_at..).zip(&scene.image_ids) {
                        pass.set_bind_group(0, &self.images[id].bind, &[]);
                        pass.draw(0..4, i..i + 1);
                    }
                    let image_end = scene.image_at + scene.image_ids.len() as u32;
                    if image_end < scene.len {
                        pass.set_bind_group(0, &self.bind, &[]);
                        pass.draw(0..4, image_end..scene.len);
                    }
                }
            }
        }
        self.queue.submit([enc.finish()]);
    }
}

fn cursor_quads(f: &CursorFrame, text: &Text, pad: f32, scale: f32, cells_w: f32, color: Rgba) -> [Inst; CURSOR_QUADS] {
    let [cw, ch] = [text.cell_w as f32, text.cell_h as f32];
    let [x, y] = [pad + f.head[0] * cw, pad + f.head[1] * ch];
    let [bar, underline, half, hollow] = f.shape;
    let stroke = (2.0 * scale).round().max(1.0);
    let full_w = cells_w * cw;
    let w = full_w + (stroke.min(full_w) - full_w) * bar;
    let h = ch - (ch - stroke.min(ch)) * underline - ch * 0.5 * half;
    let y = y + ch - h;
    let rect = |pos, size, alpha| Inst {
        pos, size, color: [color[0], color[1], color[2], alpha],
        uv: [0.0; 4], kind: RECT, motion: 0, _pad: [0; 2],
    };
    let mut out = [bytemuck::Zeroable::zeroed(); CURSOR_QUADS];
    let mut fill = if f.end.is_some() { 0.35 + 0.65 * (bar + underline) } else { 1.0 };
    fill *= 1.0 - hollow;
    out[0] = rect([x, y], [w, h], fill);
    if hollow > 0.0 {
        let t = scale.round().max(1.0).min(w / 2.0).min(h / 2.0);
        out[1] = rect([x, y], [w, t], hollow);
        out[2] = rect([x, y + h - t], [w, t], hollow);
        out[3] = rect([x, y + t], [t, h - 2.0 * t], hollow);
        out[4] = rect([x + w - t, y + t], [t, h - 2.0 * t], hollow);
    } else {
        let dx = (f.tail[0] - f.head[0]) * cw;
        let dy = (f.tail[1] - f.head[1]) * ch;
        let len = dx.hypot(dy);
        // Cap the stretch, not the travel. Long jumps leave a short directional trail.
        if len > cw {
            let length = (len - cw).min(3.0 * cw.max(ch));
            let [ux, uy] = [dx / len, dy / len];
            let thickness = (0.45 * w.min(h)).max(1.0);
            out[1] = Inst {
                pos: [x + w / 2.0 + uy * thickness / 2.0, y + h / 2.0 - ux * thickness / 2.0],
                size: [-uy * thickness, ux * thickness],
                uv: [ux * length, uy * length, 0.0, 0.0],
                kind: TRAIL,
                color: [color[0], color[1], color[2], 0.28 * (length / cw).min(1.0)],
                motion: 0,
                _pad: [0; 2],
            };
            out.swap(0, 1); // head over trail
        }
    }
    out
}

/// Four lines of thickness T around the rectangle X, Y, W, H.
fn outline(
    out: &mut Vec<Inst>,
    mut rect: impl FnMut(f32, f32, f32, f32) -> Inst,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    t: f32,
) {
    out.push(rect(x, y, w, t));
    out.push(rect(x, y + h - t, w, t));
    out.push(rect(x, y, t, h));
    out.push(rect(x + w - t, y, t, h));
}

/// A device for drawing (to SURFACE when given), the adapter it runs on described for the log.
pub async fn device(
    instance: &wgpu::Instance,
    surface: Option<&wgpu::Surface<'_>>,
) -> Result<(wgpu::Adapter, wgpu::Device, wgpu::Queue), String> {
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::LowPower,
            force_fallback_adapter: false,
            compatible_surface: surface,
            apply_limit_buckets: false,
        })
        .await
        .map_err(|e| format!("no graphics adapter: {e}"))?;
    let (device, queue) = adapter
        .request_device(&wgpu::DeviceDescriptor {
            label: Some("edwin"),
            required_limits: wgpu::Limits::downlevel_webgl2_defaults()
                .using_resolution(adapter.limits()),
            ..Default::default()
        })
        .await
        .map_err(|e| format!("no graphics device: {e}"))?;
    Ok((adapter, device, queue))
}

pub(super) struct Projection<'a> {
    pub(super) cursor: Option<&'a CursorFrame>,
    pub(super) scroll: &'a Scroll,
    pub(super) fades: &'a Fades,
    pub(super) now: Instant,
}

/// Draws M offscreen at W x H and returns the pixels (RGBA, rows top to bottom): for tests.
#[cfg(test)]
pub fn render_rgba(m: &Model, text: &mut Text, w: u32, h: u32) -> Result<Vec<u8>, String> {
    let cursor = m.cursor.as_ref().map(|c| {
        use super::motion::{CursorMotion, Shape};
        let now = std::time::Instant::now();
        CursorMotion::new([c.x as f32, c.y as f32], Shape::new(&c.shape, m.focused), now).frame(now)
    });
    render_rgba_frame(m, text, (w, h), Projection {
        cursor: cursor.as_ref(), scroll: &Scroll::default(), fades: &Fades::default(), now: Instant::now(),
    })
}

#[cfg(test)]
pub(super) fn render_rgba_frame(
    m: &Model, text: &mut Text, (w, h): (u32, u32), motion: Projection<'_>,
) -> Result<Vec<u8>, String> {
    let instance =
        wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
    let (_a, device, queue) = pollster::block_on(device(&instance, None))?;
    let format = wgpu::TextureFormat::Rgba8Unorm;
    let mut r = Renderer::new(device, queue, format);
    let tex = r.device.create_texture(&wgpu::TextureDescriptor {
        label: Some("offscreen"),
        size: wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = tex.create_view(&Default::default());
    r.draw(m, text, &view, (w, h), 0.0, 1.0, motion);
    let row = (4 * w).div_ceil(256) * 256;
    let buf = r.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback"),
        size: (row * h) as u64,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = r.device.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: &tex,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buf,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(row),
                rows_per_image: Some(h),
            },
        },
        wgpu::Extent3d {
            width: w,
            height: h,
            depth_or_array_layers: 1,
        },
    );
    r.queue.submit([enc.finish()]);
    let slice = buf.slice(..);
    slice.map_async(wgpu::MapMode::Read, |_| {});
    r.device
        .poll(wgpu::PollType::wait_indefinitely())
        .map_err(|e| e.to_string())?;
    let data = slice.get_mapped_range().map_err(|e| format!("{e:?}"))?;
    let mut out = Vec::with_capacity((4 * w * h) as usize);
    for y in 0..h {
        let s = (y * row) as usize;
        out.extend_from_slice(&data[s..s + (4 * w) as usize]);
    }
    Ok(out)
}

/// The cells a character of an input method's composition takes (it is not in the model, so display.ts has not
/// counted it): Unicode's East Asian width, at least one.
fn preedit_width(c: char) -> u32 {
    unicode_width::UnicodeWidthChar::width(c)
        .unwrap_or(1)
        .max(1) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vector_picture_paints_in_command_order_and_clips_to_its_view_box() {
        let mut text = Text::new(None, 14.0);
        if text.empty {
            return;
        }
        let (cw, ch) = (text.cell_w, text.cell_h);
        let m: Model = serde_json::from_value(serde_json::json!({
            "faces": [{"bg":"#000"}],
            "windows": [{"id":1,"x":0,"y":0,"w":8,"h":6,"buffer":"drawing.md"}],
            "drawings": [{
                "x":1,"y":1,"w":4,"h":3,
                "picture": {"width":4*cw,"height":3*ch,"commands":[
                    ["r", -10, 0, 5*cw+10, ch, "#f00"],
                    ["c", 2*cw, ch/2, 4, "#0f0"],
                    ["l", 0, 2*ch, 4*cw, 2*ch, 4, "#00f"],
                    ["t", 0, 3*ch-1, "text", 12, "#fff"]
                ]}
            }]
        })).unwrap();
        let (w, h) = (8 * cw, 6 * ch);
        let px = match render_rgba(&m, &mut text, w, h) {
            Ok(px) => px,
            Err(e) => { eprintln!("skipping vector renderer test: {e}"); return; }
        };
        let at = |x, y| {
            let i = ((y * w + x) * 4) as usize;
            [px[i], px[i + 1], px[i + 2]]
        };
        assert_eq!(at(cw - 1, ch + 2), [0, 0, 0]);
        assert_eq!(at(cw + 1, ch + 2), [255, 0, 0]);
        assert_eq!(at(3 * cw, ch + ch / 2), [0, 255, 0]);
        assert_eq!(at(3 * cw, 3 * ch), [0, 0, 255]);
        assert_eq!(at(5 * cw, ch + 2), [0, 0, 0]);
    }

    #[test]
    fn ghost_carets_break_ligatures_without_taking_the_active_mask() {
        // The Nix test font set supplies the standard ff ligature.
        let family = "DejaVu Serif";
        let mut text = Text::new(Some(family), 15.0);
        if text.family() != family {
            return;
        }
        let seg = model::Seg { x: 7, w: 11, text: "ff ff ff ff".into(), ..Default::default() };
        let mut shape = |carets: text::Carets<'_>, ligatures| {
            text.shape_segment(&seg.text, &seg.cw, seg.w, 0, carets, ligatures)
        };
        let plain = shape(text::Carets::default(), true);
        let separate = shape(text::Carets::default(), false);
        assert_eq!(plain.glyphs.len(), 4);
        assert_eq!(separate.glyphs.len(), 8);

        let mut columns = [6, 8, 13, 18];
        let mut pending = columns.as_mut_slice();
        let mixed = shape(segment_carets(&seg, Some(11), &mut pending), true);
        assert_eq!(&*pending, &[18]);
        assert_eq!(mixed.glyphs.len(), 7);
        assert_eq!(mixed.glyphs[..6], separate.glyphs[..6]);
        assert_eq!(mixed.glyphs[6], plain.glyphs[3]);
        assert_eq!(mixed.cursor_glyphs, 3..4);
        assert_eq!(mixed.cursor_w, Some(1));
        let mut columns = [8, 13];
        let cached = shape(segment_carets(&seg, Some(11), &mut columns.as_mut_slice()), true);
        assert!(std::rc::Rc::ptr_eq(&mixed, &cached));

        let mut columns = [8, 11, 13];
        let ghost_only = shape(segment_carets(&seg, None, &mut columns.as_mut_slice()), true);
        assert_eq!(ghost_only.glyphs, mixed.glyphs);
        assert!(ghost_only.cursor_glyphs.is_empty());
        assert_eq!(ghost_only.cursor_w, None);
    }
}
