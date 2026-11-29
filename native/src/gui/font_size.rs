//! Window sizes are logical pixels, except EDWIN_FONT, which specifies points.

pub(super) const DEFAULT: f32 = 14.0;
pub(super) const MAX: f32 = 72.0;

pub(super) fn logical(px: f32) -> Option<f32> {
    px.is_finite().then(|| px.clamp(6.0, MAX))
}

pub(super) fn from_points(points: f32) -> Option<f32> {
    logical(points * (4.0 / 3.0))
}

pub(super) fn raster(logical_px: f32, scale: f64) -> f32 {
    (logical_px * scale as f32).round().max(1.0)
}

pub(super) fn line_height(px: f32, ratio: f32) -> f32 {
    (px * ratio).round().max(1.0)
}

/// Largest integer raster size that leaves room for three rows, including the modeline and echo.
pub(super) fn fitting_raster(height: u32, pad: f32, ratio: f32, scale: f64) -> f32 {
    let row = ((height as f32 - 2.0 * pad) / 3.0).floor();
    // The row height itself is rounded; at the .5 tie Rust rounds up.
    let mut px = (((row + 0.5) / ratio).ceil() - 1.0).clamp(1.0, raster(MAX, scale));
    if px > 1.0 && line_height(px, ratio) > row {
        px -= 1.0;
    }
    px
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn font_bounds_apply_to_logical_pixels_not_the_raster() {
        assert_eq!(from_points(10.5), Some(DEFAULT));
        assert_eq!(from_points(0.0), Some(6.0));
        assert_eq!(from_points(200.0), Some(72.0));
        assert_eq!(from_points(f32::NAN), None);
        assert_eq!(raster(DEFAULT, 1.25), 18.0);
        assert_eq!(raster(DEFAULT, 2.0), 28.0);
        assert_eq!(raster(logical(300.0).unwrap(), 2.0), 144.0);
    }

    #[test]
    fn maximum_raster_fits_three_rows_at_the_window_minimum() {
        for (height, pad, ratio, scale) in [(100, 2.0, 1.5, 1.0), (125, 3.0, 4.0, 1.25), (200, 4.0, 0.8, 2.0)] {
            let limit = fitting_raster(height, pad, ratio, scale);
            assert!(3.0 * line_height(limit, ratio) + 2.0 * pad <= height as f32);
            assert!(3.0 * line_height(limit + 1.0, ratio) + 2.0 * pad > height as f32);
        }
        assert_eq!(fitting_raster(100, 2.0, 1.5, 1.0), 21.0);
    }
}
