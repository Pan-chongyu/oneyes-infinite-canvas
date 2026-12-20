//! Tiled ONNX inference. The discarded margins cover the complete receptive
//! field plus the output filter. Source coordinates use reflect-101 padding.
use crate::{
    OUT, Result, SIDE,
    sampling::{Point, Size, lanczos, luma, mirror, size},
};
use image::RgbaImage;
use ort::{session::Session, value::TensorRef};

const BORDER: usize = 7;
pub const TILE: usize = SIDE - 2 * BORDER;
const PHOTO_BORDER: usize = 34;

pub struct Prediction {
    data: Vec<f32>,
    pub stride: usize,
    offset: usize,
}
impl Prediction {
    pub fn get(&self, x: isize, y: isize) -> f64 {
        let pos = self
            .offset
            .checked_add_signed(y * self.stride as isize + x)
            .expect("tile coordinates");
        self.data[pos] as f64
    }
}

pub fn photo(
    session: &mut Session,
    image: &RgbaImage,
    origin: Point,
    (w, h): Size,
    extra: usize,
) -> Result<Prediction> {
    let (iw, ih) = size(image);
    let border = PHOTO_BORDER + extra;
    let width = w + border * 2;
    let height = h + border * 2;
    let area = width * height;
    let mut data = vec![0_f32; area * 3];
    for row in 0..height {
        let y = mirror((origin.1 + row) as isize - border as isize, ih);
        for col in 0..width {
            let x = mirror((origin.0 + col) as isize - border as isize, iw);
            let pixel = image.get_pixel(x as u32, y as u32);
            for c in 0..3 {
                data[c * area + row * width + col] = pixel[c] as f32 / 255.;
            }
        }
    }
    let tensor = TensorRef::from_array_view(([1, 3, height, width], data.as_slice()))?;
    let result = session.run(ort::inputs![tensor])?;
    let (shape, raw) = result[0].try_extract_tensor::<f32>()?;
    let stride = width * 4;
    if **shape != [1, 3, (height * 4) as i64, stride as i64] {
        return Err("photo shape".into());
    }
    let plane = area * 16;
    let mut data = Vec::with_capacity(plane);
    for i in 0..plane {
        let value = (raw[i] * 0.299 + raw[plane + i] * 0.587 + raw[2 * plane + i] * 0.114) * 255.;
        if !value.is_finite() {
            return Err("invalid photo prediction".into());
        }
        data.push(value);
    }
    Ok(Prediction {
        data,
        stride,
        offset: border * 4 * (stride + 1),
    })
}

pub fn espcn(
    session: &mut Session,
    image: &RgbaImage,
    origin: Point,
    start: Point,
    (w, h): Size,
    target: Size,
) -> Result<Prediction> {
    let (iw, ih) = size(image);
    let mut input = vec![0_f32; SIDE * SIDE];
    let columns: [usize; SIDE] =
        std::array::from_fn(|col| mirror((origin.0 + col) as isize - BORDER as isize, iw));
    for (dy, row) in input.chunks_exact_mut(SIDE).enumerate() {
        let sy = mirror((origin.1 + dy) as isize - BORDER as isize, ih);
        for (value, &sx) in row.iter_mut().zip(&columns) {
            *value = (luma(image.get_pixel(sx as u32, sy as u32)) / 255.) as f32;
        }
    }
    let tensor = TensorRef::from_array_view(([1, 1, SIDE, SIDE], input.as_slice()))?;
    let outputs = session.run(ort::inputs![tensor])?;
    let (shape, raw) = outputs[0].try_extract_tensor::<f32>()?;
    if **shape != [1, 1, OUT as i64, OUT as i64] || raw.iter().any(|v| !v.is_finite()) {
        return Err("invalid prediction".into());
    }
    let mut data = Vec::with_capacity(w * h);
    if target == (iw * 3, ih * 3) {
        for row in 0..h {
            let pos = (row + BORDER * 3) * OUT + BORDER * 3;
            data.extend(raw[pos..pos + w].iter().map(|v| v * 255.));
        }
    } else {
        // Interpolate the network's predictions directly, without an intermediate
        // full-resolution 3x image. Use a global rather than per-tile origin.
        let weights = |out: usize, src: usize, org: usize, p: usize| {
            lanczos(
                p,
                out as f64 / (src * 3) as f64,
                (BORDER as isize - org as isize) * 3,
                OUT,
            )
        };
        let xt: Vec<_> = (start.0..start.0 + w)
            .map(|i| weights(target.0, iw, origin.0, i))
            .collect();
        let yt: Vec<_> = (start.1..start.1 + h)
            .map(|i| weights(target.1, ih, origin.1, i))
            .collect();
        let mut filtered = vec![0_f32; OUT * w];
        let first = yt.iter().flatten().map(|a| a.0).min().ok_or("empty row")?;
        let last = yt.iter().flatten().map(|a| a.0).max().ok_or("empty row")?;
        for j in first..=last {
            for (x, taps) in xt.iter().enumerate() {
                filtered[j * w + x] = taps
                    .iter()
                    .map(|&(i, k)| raw[j * OUT + i] as f64 * k)
                    .sum::<f64>() as f32;
            }
        }
        for taps in yt {
            for x in 0..w {
                let v = taps
                    .iter()
                    .map(|&(j, k)| filtered[j * w + x] as f64 * k)
                    .sum::<f64>();
                data.push((v * 255.) as f32);
            }
        }
    }
    Ok(Prediction {
        data,
        stride: w,
        offset: 0,
    })
}
