//! Offline ESPCN video and still image worker. The desktop controls all filenames.
mod detail;
mod photo;
mod prior;
mod sampling;
mod still;
mod still_edit;
mod studio;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ImageEncoder, ImageFormat, ImageReader, RgbImage};
use ort::{session::Session, value::TensorRef};
use std::{
    env,
    fs::File,
    io::{BufWriter, Write},
    process::ExitCode,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MODEL: &[u8] = include_bytes!("../../../web/public/models/espcn-3x.onnx");
const SIDE: usize = 224;
// Match the Web Worker: the four ESPCN convolutions need five pixels of context.
const BORDER: usize = 5;
const TILE: usize = SIDE - 2 * BORDER;
const SCALE: usize = 3;
const OUT: usize = SIDE * SCALE;

fn reflect(p: usize, len: usize) -> usize {
    if len == 1 {
        return 0;
    }
    let period = 2 * (len - 1);
    let pos = p.abs_diff(BORDER) % period;
    pos.min(period - pos)
}

fn y(rgb: [u8; 3]) -> f64 {
    0.299 * rgb[0] as f64 + 0.587 * rgb[1] as f64 + 0.114 * rgb[2] as f64
}

// Same gamut-preserving chroma compression as image-upscale.ts.
fn restore(rgb: [u8; 3], predicted: f32) -> [u8; 3] {
    let luma = (predicted as f64 * 255.0).clamp(0.0, 255.0);
    let base = y(rgb);
    let chroma = rgb.map(|channel| channel as f64 - base);
    let mut gain = 1.0_f64;
    for delta in chroma {
        if delta > 0.0 {
            gain = gain.min((255.0 - luma) / delta);
        }
        if delta < 0.0 {
            gain = gain.min(-luma / delta);
        }
    }
    chroma.map(|delta| (luma + gain * delta).round() as u8)
}

// The old high-quality Canvas2D sampling uses a Mitchell kernel (B=C=1/3).
// At exactly 3x there are only three sample phases: -1/3, 0, +1/3.
// Weights in 1/486 units keep both passes exact until the final RGB rounding.
fn samples(dst: u32, length: u32) -> [(usize, i32); 4] {
    let (start, weights) = match dst % 3 {
        0 => (-2, [-11, 168, 345, -16]),
        1 => (-1, [27, 432, 27, 0]),
        _ => (-1, [-16, 345, 168, -11]),
    };
    std::array::from_fn(|i| {
        let pos = (dst / 3) as i64 + start + i as i64;
        (pos.clamp(0, i64::from(length) - 1) as usize, weights[i])
    })
}

fn color_base(src: &RgbImage) -> Result<RgbImage> {
    let (w, h) = src.dimensions();
    let mut result = RgbImage::new(
        w.checked_mul(3).ok_or("width")?,
        h.checked_mul(3).ok_or("height")?,
    );
    let columns: Vec<_> = (0..result.width()).map(|x| samples(x, w)).collect();
    let mut row = vec![[0_i32; 3]; w as usize];
    for (y, pixels) in result.rows_mut().enumerate() {
        let rows = samples(y as u32, h);
        for (x, sample) in row.iter_mut().enumerate() {
            *sample = [0; 3];
            for (sy, weight) in rows {
                let rgb = src.get_pixel(x as u32, sy as u32).0;
                for c in 0..3 {
                    sample[c] += i32::from(rgb[c]) * weight;
                }
            }
        }
        for (pixel, taps) in pixels.zip(&columns) {
            let mut channels = [0_i32; 3];
            for &(sx, weight) in taps {
                for c in 0..3 {
                    channels[c] += row[sx][c] * weight;
                }
            }
            const DEN: i32 = 486 * 486;
            pixel.0 = channels.map(|v| ((v + DEN / 2) / DEN).clamp(0, 255) as u8);
        }
    }
    Ok(result)
}

fn upscale(
    session: &mut Session,
    src: RgbImage,
    frame: usize,
    input: &mut [f32],
) -> Result<RgbImage> {
    let (w, h) = src.dimensions();
    let mut image = color_base(&src)?;
    let (w, h) = (w as usize, h as usize);
    let total = w.div_ceil(TILE) * h.div_ceil(TILE);
    let mut done = 0;
    for top in (0..h).step_by(TILE) {
        for left in (0..w).step_by(TILE) {
            let columns: [usize; SIDE] = std::array::from_fn(|x| reflect(left + x, w));
            for (dy, row) in input.chunks_exact_mut(SIDE).enumerate() {
                let sy = reflect(top + dy, h) as u32;
                for (sample, &sx) in row.iter_mut().zip(&columns) {
                    *sample = (y(src.get_pixel(sx as u32, sy).0) / 255.0) as f32;
                }
            }
            let tensor = TensorRef::from_array_view(([1, 1, SIDE, SIDE], &*input))?;
            let values = session.run(ort::inputs![tensor])?;
            let (shape, data) = values[0].try_extract_tensor::<f32>()?;
            if **shape != [1, 1, OUT as i64, OUT as i64] {
                return Err("output shape".into());
            }
            for dy in 0..(h - top).min(TILE) * SCALE {
                let row = (dy + BORDER * SCALE) * OUT + BORDER * SCALE;
                for dx in 0..(w - left).min(TILE) * SCALE {
                    let pixel =
                        image.get_pixel_mut((left * SCALE + dx) as u32, (top * SCALE + dy) as u32);
                    let luma = data[row + dx];
                    if !luma.is_finite() {
                        return Err("invalid prediction".into());
                    }
                    pixel.0 = restore(pixel.0, luma);
                }
            }
            done += 1;
            eprintln!("tile {frame} {done} {total}");
        }
    }
    Ok(image)
}

fn runtime() -> Result<ort::environment::Environment> {
    let path = env::current_exe()?.with_file_name(format!(
        "{}onnxruntime{}",
        env::consts::DLL_PREFIX,
        env::consts::DLL_SUFFIX
    ));
    eprintln!("stage load-runtime");
    Ok(ort::init_from(path)?.with_telemetry(false).build()?)
}

fn run() -> Result<()> {
    let mut args = env::args_os().skip(1);
    match env::args_os().nth(1).as_deref().and_then(|s| s.to_str()) {
        Some("photo") => return photo::run(&env::args().skip(2).collect::<Vec<_>>()),
        Some("edit") => return still_edit::run(&env::args().skip(2).collect::<Vec<_>>()),
        Some("studio") if args.len() == 1 => return studio::run(),
        Some("inspect") if args.len() == 1 => return still::inspect(None),
        Some("preview") if args.len() == 2 => {
            let edge = args
                .nth(1)
                .and_then(|s| s.to_str()?.parse::<u32>().ok())
                .filter(|n| *n > 0)
                .ok_or("preview edge")?;
            return still::inspect(Some(edge));
        }
        _ => {}
    }
    let mut next = || {
        args.next()
            .and_then(|arg| arg.to_str()?.parse::<u32>().ok())
            .filter(|n| *n > 0)
            .ok_or("arguments")
    };
    let (count, width, height) = (next()?, next()?, next()?);
    if args.next().is_some() {
        return Err("arguments".into());
    }
    let runtime = runtime()?;
    eprintln!("stage load-model");
    let mut builder = Session::builder(&runtime)?.with_intra_threads(1)?;
    eprintln!("stage create-session");
    let mut session = builder.commit_from_memory(MODEL)?;
    let mut input = vec![0.0; SIDE * SIDE];
    for frame in 0..count {
        eprintln!("stage decode");
        let mut reader = ImageReader::open(format!("frame-{:09}.png", frame + 1))?;
        reader.set_format(ImageFormat::Png);
        reader.no_limits();
        let source = reader.decode()?;
        if source.width() != width || source.height() != height {
            return Err("input shape".into());
        }
        eprintln!("stage infer");
        let output = upscale(&mut session, source.into_rgb8(), frame as usize, &mut input)?;
        eprintln!("stage encode");
        let mut file = BufWriter::new(File::create_new(format!("native-{frame:09}.png"))?);
        PngEncoder::new_with_quality(&mut file, CompressionType::Fast, FilterType::Adaptive)
            .write_image(
                output.as_raw(),
                output.width(),
                output.height(),
                image::ExtendedColorType::Rgb8,
            )?;
        file.flush()?;
        eprintln!("saved {frame}");
    }
    eprintln!("stage finalize");
    Ok(())
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reflect_without_repeating_edges() {
        assert_eq!(
            (0..10).map(|p| reflect(p, 4)).collect::<Vec<_>>(),
            [1, 2, 3, 2, 1, 0, 1, 2, 3, 2]
        );
        assert_eq!(reflect(123, 1), 0);
    }
    #[test]
    fn matches_high_quality_canvas_sampling() {
        let src = RgbImage::from_fn(7, 1, |x, _| image::Rgb([if x == 3 { 255 } else { 128 }; 3]));
        let out = color_base(&src).unwrap();
        assert_eq!(
            out.rows()
                .next()
                .unwrap()
                .map(|p| p.0[0])
                .collect::<Vec<_>>(),
            [
                128, 128, 128, 128, 128, 125, 124, 135, 172, 218, 241, 218, 172, 135, 124, 125,
                128, 128, 128, 128, 128
            ]
        );
    }
    #[test]
    fn luma_preserves_saturated_hue() {
        assert_eq!(restore([255, 0, 0], 1.0), [255; 3]);
        assert_eq!(restore([0, 255, 255], 0.0), [0; 3]);
        assert_eq!(restore([100; 3], 0.5), [128; 3]);
    }
}
