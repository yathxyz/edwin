//! The GUI's one local image worker. No filesystem access or pixel decoding on the editor thread.

use crate::natives::read_regular_bytes;
#[cfg(not(windows))]
use crate::sys;
use crate::sys::Wake;
use png::{ColorType, Transformations};
use std::ffi::OsString;
use std::fs;
use std::io::{self, Cursor};
use std::path::Path;
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use winit::event_loop::EventLoopProxy;
use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::JpegDecoder;

#[cfg(windows)]
mod windows;

pub(super) const MAX_TEXTURE_DIMENSION: u32 = 1024;

const MAX_BYTES: u64 = 16 * 1024 * 1024;
const MAX_PIXELS: u64 = 16_000_000;
const BYTE_LIMIT: &str = "Inline image exceeds 16 MiB";
const PIXEL_LIMIT: &str = "Inline image exceeds 16 million pixels";
const NOT_LOCAL: &str = "Inline images require an absolute local file name";
const NOT_REGULAR: &str = "Inline image is not a regular file";
const BAD_PNG: &str = "Cannot decode PNG inline image";
const BAD_JPEG: &str = "Cannot decode JPEG inline image";

pub(super) struct Decoded {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) upload_size: (u32, u32),
    pub(super) rgba: Vec<u8>,
}

type Reply = (u64, Result<Decoded, String>);

pub(super) struct Worker {
    requests: SyncSender<(u64, OsString)>,
    replies: Receiver<Reply>,
}

impl Worker {
    pub(super) fn start(proxy: EventLoopProxy<Wake>, max_texture: u32) -> io::Result<Self> {
        let (requests, pending) = mpsc::sync_channel::<(u64, OsString)>(8);
        let (finished, replies) = mpsc::sync_channel(1);
        std::thread::Builder::new().name("edwin-images".into()).spawn(move || {
            while let Ok((id, path)) = pending.recv() {
                let result = read_image(Path::new(&path)).and_then(|bytes| {
                    decode(&bytes, max_texture).map_err(String::from)
                });
                if finished.send((id, result)).is_err() || proxy.send_event(Wake).is_err() {
                    break;
                }
            }
        })?;
        Ok(Self { requests, replies })
    }

    pub(super) fn load(&self, id: u64, path: OsString) -> Result<(), &'static str> {
        self.requests.try_send((id, path)).map_err(|e| match e {
            TrySendError::Full(_) => "Inline image worker is busy",
            TrySendError::Disconnected(_) => "Inline image worker is not available",
        })
    }

    pub(super) fn try_reply(&self) -> Option<Reply> {
        self.replies.try_recv().ok()
    }
}

#[cfg(not(windows))]
fn local_path(path: &Path) -> Result<(), &'static str> {
    let bytes = path.as_os_str().as_encoded_bytes();
    if !path.is_absolute() || bytes.starts_with(b"/ssh:") || bytes.starts_with(b"//") {
        return Err(NOT_LOCAL);
    }
    Ok(())
}

fn io_error(e: io::Error) -> String {
    format!("Cannot read inline image: {e}")
}

#[cfg(not(windows))]
fn open_image(path: &Path) -> Result<fs::File, String> {
    local_path(path)?;
    // Refuse special names before opening; the shared opener and reader also check the handle.
    if !fs::metadata(path).map_err(io_error)?.is_file() {
        return Err(NOT_REGULAR.into());
    }
    sys::open_for_read(path, true).map_err(io_error)
}

#[cfg(windows)]
fn open_image(path: &Path) -> Result<fs::File, String> {
    windows::open(path).map_err(|e| match e.kind() {
        io::ErrorKind::InvalidInput => NOT_LOCAL.into(),
        io::ErrorKind::IsADirectory => NOT_REGULAR.into(),
        _ => io_error(e),
    })
}

fn read_image(path: &Path) -> Result<Vec<u8>, String> {
    read_regular_bytes(&open_image(path)?, MAX_BYTES).map_err(|e| {
        if e.kind() == io::ErrorKind::FileTooLarge { BYTE_LIMIT.into() } else { io_error(e) }
    })
}

fn pixel_count(width: u32, height: u32) -> Result<usize, &'static str> {
    let n = u64::from(width) * u64::from(height);
    if n == 0 || n > MAX_PIXELS { Err(PIXEL_LIMIT) } else { Ok(n as usize) }
}

fn decode_png(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), &'static str> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(Transformations::ALPHA | Transformations::STRIP_16);
    let (w, h) = decoder.read_header_info().map_err(|_| BAD_PNG)?.size();
    let n = pixel_count(w, h)?;
    let mut reader = decoder.read_info().map_err(|_| BAD_PNG)?;
    let mut rgba = vec![0; 4 * n];
    let frame = reader.next_frame(&mut rgba).map_err(|_| BAD_PNG)?;
    if (frame.width, frame.height) != (w, h) {
        return Err(BAD_PNG);
    }
    match frame.color_type {
        ColorType::Rgba => {}
        ColorType::GrayscaleAlpha => {
            // The decoder wrote luma/alpha into the start of the RGBA buffer; expand backwards.
            for i in (0..n).rev() {
                let (gray, alpha) = (rgba[2 * i], rgba[2 * i + 1]);
                rgba[4 * i..4 * i + 4].copy_from_slice(&[gray, gray, gray, alpha]);
            }
        }
        _ => return Err(BAD_PNG),
    }
    Ok((w, h, rgba))
}

fn decode_jpeg(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), &'static str> {
    let options = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::RGBA);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(bytes), options);
    decoder.decode_headers().map_err(|_| BAD_JPEG)?;
    let (w, h) = decoder.dimensions().ok_or(BAD_JPEG)?;
    let (w, h) = (w as u32, h as u32);
    let n = pixel_count(w, h)?;
    let mut rgba = vec![0; 4 * n];
    decoder.decode_into(&mut rgba).map_err(|_| BAD_JPEG)?;
    Ok((w, h, rgba))
}

// Keep the original geometry for layout, but fit the decoded pixels to one GPU texture. Compact
// large images in-place; all source pixel indices are at or after their destination indices.
fn fit_texture(rgba: &mut Vec<u8>, (w, h): (u32, u32), limit: u32) -> (u32, u32) {
    let longest = w.max(h);
    if longest <= limit {
        return (w, h);
    }
    let scaled = |d| (u64::from(d) * u64::from(limit) / u64::from(longest)).max(1) as u32;
    let (nw, nh) = (scaled(w), scaled(h));
    for y in 0..nh {
        let row = (u64::from(y) * u64::from(h) / u64::from(nh)) as usize * w as usize;
        for x in 0..nw {
            let sx = (u64::from(x) * u64::from(w) / u64::from(nw)) as usize;
            let src = 4 * (row + sx);
            let dst = 4 * (y * nw + x) as usize;
            rgba.copy_within(src..src + 4, dst);
        }
    }
    rgba.truncate(4 * (nw * nh) as usize);
    (nw, nh)
}

fn decode(bytes: &[u8], limit: u32) -> Result<Decoded, &'static str> {
    let (width, height, mut rgba) = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        decode_png(bytes)?
    } else if bytes.starts_with(b"\xff\xd8") {
        decode_jpeg(bytes)?
    } else {
        return Err("Only PNG and JPEG inline images are supported");
    };
    let upload_size = fit_texture(&mut rgba, (width, height), limit);
    Ok(Decoded { width, height, upload_size, rgba })
}

#[cfg(test)]
mod tests {
    use super::*;

    // One 8x8 red baseline JPEG.
    const JPEG: &[u8] = &[
        255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 2, 0, 0, 1,
        0, 1, 0, 0, 255, 254, 0, 15, 76, 97, 118, 99, 54, 51, 46, 49,
        46, 49, 48, 50, 0, 255, 219, 0, 67, 0, 8, 4, 4, 4, 4, 4,
        5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
        6, 6, 6, 7, 7, 7, 8, 8, 8, 7, 7, 7, 6, 6, 7, 7,
        8, 8, 8, 8, 9, 9, 9, 8, 8, 8, 8, 9, 9, 10, 10, 10,
        12, 12, 11, 11, 14, 14, 14, 17, 17, 20, 255, 196, 0, 76, 0, 1,
        1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        6, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 6, 7, 16, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 17, 1, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 255, 192, 0, 17, 8, 0, 8, 0,
        8, 3, 1, 34, 0, 2, 17, 0, 3, 17, 0, 255, 218, 0, 12, 3,
        1, 0, 2, 17, 3, 17, 0, 63, 0, 139, 0, 77, 127, 127, 255, 217,
    ];

    #[test]
    fn recognizes_png_and_preserves_alpha() {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 2, 1);
        encoder.set_color(ColorType::GrayscaleAlpha);
        encoder.write_header().unwrap().write_image_data(&[120, 64, 33, 255]).unwrap();
        let image = decode(&bytes, 4096).unwrap();
        assert_eq!((image.width, image.height), (2, 1));
        assert_eq!(image.rgba, [120, 120, 120, 64, 33, 33, 33, 255]);
    }

    #[test]
    fn recognizes_jpeg_and_fits_the_texture_without_changing_layout() {
        let image = decode(JPEG, 4).unwrap();
        assert_eq!((image.width, image.height), (8, 8));
        assert_eq!(image.upload_size, (4, 4));
        assert_eq!(image.rgba.len(), 64);
        assert!(image.rgba.chunks_exact(4).all(|p| p[0] > 230 && p[1] < 20 && p[2] < 20 && p[3] == 255));
    }

    #[test]
    fn rejects_oversized_dimensions_before_reading_pixel_data() {
        let mut oversized = Vec::new();
        // Write just the PNG header; the image data need not be present to reject this size.
        let _ = png::Encoder::new(&mut oversized, 4001, 4000).write_header().unwrap();
        assert_eq!(decode(&oversized, 4096).err(), Some(PIXEL_LIMIT));

        let mut oversized = JPEG.to_vec();
        let sof = JPEG.windows(2).position(|p| p == [0xff, 0xc0]).unwrap();
        oversized[sof + 5..sof + 7].copy_from_slice(&4000u16.to_be_bytes());
        oversized[sof + 7..sof + 9].copy_from_slice(&4001u16.to_be_bytes());
        assert_eq!(decode(&oversized, 4096).err(), Some(PIXEL_LIMIT));
        assert!(decode(b"GIF89a", 4096).is_err());
    }

    #[test]
    fn refuses_nonlocal_nonregular_and_oversized_files() {
        for name in ["https://example.org/p.png", "file:///tmp/p.png", "/ssh:host:/tmp/p.png",
            "//server/share/p.png", r"\\server\share\p.png", "relative.png"]
        {
            assert_eq!(read_image(Path::new(name)).unwrap_err(), NOT_LOCAL, "{name}");
        }
        let temp = std::env::temp_dir();
        assert_eq!(read_image(&temp).unwrap_err(), NOT_REGULAR);
        let path = temp.join(format!("edwin-inline-size-{}", std::process::id()));
        let file = fs::OpenOptions::new().write(true).create_new(true).open(&path).unwrap();
        file.set_len(MAX_BYTES + 1).unwrap();
        drop(file);
        let err = read_image(&path).unwrap_err();
        fs::remove_file(path).unwrap();
        assert_eq!(err, BYTE_LIMIT);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_the_image_at_a_non_utf8_path_not_its_lossy_spelling() {
        use std::os::unix::ffi::OsStrExt;
        let dir = std::env::temp_dir().join(format!("edwin-inline-path-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join(std::ffi::OsStr::from_bytes(b"image-\xff.jpg"));
        fs::write(&path, JPEG).unwrap();
        fs::write(dir.join("image-�.jpg"), b"not the image").unwrap();
        let image = read_image(&path).and_then(|bytes| decode(&bytes, 1024).map_err(String::from));
        fs::remove_dir_all(dir).unwrap();
        let image = image.unwrap();
        assert_eq!((image.width, image.height), (8, 8));
    }
}
