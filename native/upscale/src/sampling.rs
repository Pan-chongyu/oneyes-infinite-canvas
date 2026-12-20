//! Still-image sampling. Pixel centres belong to the whole destination,
//! so neither rounding nor edge padding changes at a tile boundary.
use crate::{Result, detail::Cross, y};
use image::{Rgba, RgbaImage};
use std::f64::consts::PI;

pub type Size = (usize, usize);
pub type Point = (usize, usize);
pub type Taps = Vec<(usize, f64)>;

pub fn size(image: &RgbaImage) -> Size {
    (image.width() as usize, image.height() as usize)
}

pub fn buffer((w, h): Size) -> Result<RgbaImage> {
    let len = w
        .checked_mul(h)
        .and_then(|v| v.checked_mul(4))
        .ok_or("invalid dimensions")?;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(len)?;
    bytes.resize(len, 0);
    RgbaImage::from_raw(w.try_into()?, h.try_into()?, bytes).ok_or_else(|| "dimensions".into())
}

pub fn mirror(x: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let period = 2 * (len - 1);
    let pos = x.unsigned_abs() % period;
    pos.min(period - pos)
}

fn mitchell(x: f64) -> f64 {
    let t = x.abs();
    if t < 1. {
        (21. * t * t * t - 36. * t * t + 16.) / 18.
    } else if t < 2. {
        (-7. * t * t * t + 36. * t * t - 60. * t + 32.) / 18.
    } else {
        0.
    }
}

fn sinc(x: f64) -> f64 {
    if x == 0. {
        1.
    } else {
        (x * PI).sin() / (x * PI)
    }
}

fn taps(at: f64, factor: f64, reflect: bool, len: usize) -> Taps {
    let mut result = Vec::new();
    let mut total = 0.;
    for n in ((at - 2. / factor).ceil() as isize)..=((at + 2. / factor).floor() as isize) {
        let d = (at - n as f64) * factor;
        let (index, weight) = if reflect {
            (mirror(n, len), sinc(d) * sinc(d * 0.5))
        } else {
            (n.clamp(0, len as isize - 1) as usize, mitchell(d))
        };
        if weight != 0. {
            result.push((index, weight));
            total += weight;
        }
    }
    for (_, w) in &mut result {
        *w /= total;
    }
    result
}

pub fn lanczos(position: usize, scale: f64, offset: isize, len: usize) -> Taps {
    taps(
        offset as f64 + (position as f64 + 0.5) / scale - 0.5,
        scale.min(1.),
        true,
        len,
    )
}

fn axis(from: usize, to: usize) -> Vec<Taps> {
    if from == to {
        return (0..from).map(|i| vec![(i, 1.)]).collect();
    }
    let scale = to as f64 / from as f64;
    (0..to)
        .map(|i| taps((i as f64 + 0.5) / scale - 0.5, scale.min(1.), false, from))
        .collect()
}

pub struct Sampler<'a> {
    image: &'a RgbaImage,
    xs: Vec<Taps>,
    ys: Vec<Taps>,
}

impl<'a> Sampler<'a> {
    pub fn new(image: &'a RgbaImage, (w, h): Size) -> Self {
        let (iw, ih) = size(image);
        Self {
            image,
            xs: axis(iw, w),
            ys: axis(ih, h),
        }
    }

    // Interpolate premultiplied colour and opacity, then unpremultiply once.
    // Only the requested area plus the filter support is resident.
    pub fn area(&self, (x, y): Point, (w, h): Size) -> Result<RgbaImage> {
        let xs = &self.xs[x..x + w];
        let ys = &self.ys[y..y + h];
        let start = ys[0][0].0;
        let end = ys[h - 1].last().ok_or("empty filter")?.0;
        let mut rows = vec![[0_f32; 4]; (end - start + 1) * w];
        for (row, out) in rows.chunks_exact_mut(w).enumerate() {
            for (pixel, weights) in out.iter_mut().zip(xs) {
                for &(col, k) in weights {
                    let [r, g, b, a] = self.image.get_pixel(col as u32, (start + row) as u32).0;
                    let coeff = k as f32 * a as f32;
                    pixel[0] += coeff * r as f32;
                    pixel[1] += coeff * g as f32;
                    pixel[2] += coeff * b as f32;
                    pixel[3] += coeff;
                }
            }
        }
        let mut result = buffer((w, h))?;
        for (row, weights) in ys.iter().enumerate() {
            for col in 0..w {
                let mut c = [0_f32; 4];
                for &(i, k) in weights {
                    let pixel = rows[(i - start) * w + col];
                    for (t, s) in c.iter_mut().zip(pixel) {
                        *t += k as f32 * s;
                    }
                }
                let a = c[3].round() as u8;
                let channel = |v: f32| if a == 0 { 0 } else { (v / c[3]).round() as u8 };
                result.put_pixel(
                    col as u32,
                    row as u32,
                    Rgba([channel(c[0]), channel(c[1]), channel(c[2]), a]),
                );
            }
        }
        Ok(result)
    }
}

pub fn luma(pixel: &Rgba<u8>) -> f64 {
    let [r, g, b, _] = pixel.0;
    y([r, g, b])
}

pub fn tint(pixel: &mut Rgba<u8>, value: f64) {
    let [r, g, b, a] = pixel.0;
    let [r, g, b] = crate::restore([r, g, b], (value / 255.) as f32);
    *pixel = Rgba([r, g, b, a]);
}

pub fn neighbors((x, y): Point, (w, h): Size, r: usize) -> [Point; 4] {
    [
        (x.saturating_sub(r), y),
        ((x + r).min(w - 1), y),
        (x, y.saturating_sub(r)),
        (x, (y + r).min(h - 1)),
    ]
}

// Alpha must be sampled from the original even at intermediate resolutions.
pub fn cross(image: &RgbaImage, opacity: &RgbaImage, p: Point, r: usize) -> Cross {
    let point = |q: Point| luma(image.get_pixel(q.0 as u32, q.1 as u32));
    let alpha = |q: Point| opacity.get_pixel(q.0 as u32, q.1 as u32)[3];
    let around = neighbors(p, size(image), r);
    Cross {
        center: point(p),
        sides: around.map(point),
        alpha: around.map(alpha).into_iter().fold(alpha(p), u8::min),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filter_does_not_change_across_odd_crop_edges_or_leak_hidden_rgb() {
        let image = RgbaImage::from_fn(219, 7, |x, _| {
            if x % 2 == 0 {
                Rgba([255, 0, 0, 0])
            } else {
                Rgba([0, 128, 0, 255])
            }
        });
        let sampler = Sampler::new(&image, (551, 15));
        let full = sampler.area((0, 0), (551, 15)).unwrap();
        let edge = sampler.area((512, 0), (39, 15)).unwrap();
        for (x, y, pixel) in edge.enumerate_pixels() {
            assert_eq!(pixel, full.get_pixel(512 + x, y));
            assert_eq!(pixel[0], 0);
        }
        assert_eq!(mirror(-4, 1), 0);
        assert_eq!(mirror(-1, 5), 1);
        assert_eq!(mirror(5, 5), 3);
    }
}
