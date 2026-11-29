//! Window sizes are logical pixels, except EDWIN_FONT, which specifies points.

pub(super) const DEFAULT: f32 = 14.0;

pub(super) fn logical(px: f32) -> Option<f32> {
    px.is_finite().then(|| px.clamp(6.0, 72.0))
}

pub(super) fn from_points(points: f32) -> Option<f32> {
    logical(points * (4.0 / 3.0))
}

pub(super) fn raster(logical_px: f32, scale: f64) -> f32 {
    (logical_px * scale as f32).round().max(1.0)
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
}
