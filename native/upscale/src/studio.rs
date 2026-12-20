//! Lossless, job-local studio operations. Only fixed file names are opened.
use crate::{Result, runtime, still};
use ab_glyph::{Font, FontRef, ScaleFont, point};
use image::{
    ImageDecoder, ImageEncoder, ImageReader, RgbaImage,
    imageops::{FilterType, resize},
};
use ort::{session::Session, value::TensorRef};
use serde::Deserialize;
use std::{
    fs::{self, File},
    io::{BufReader, BufWriter, Write},
};
use tiny_skia::{BlendMode, FilterQuality, PixmapMut, PixmapPaint, PixmapRef, Transform};

#[derive(Deserialize)]
#[serde(tag = "tool", rename_all = "lowercase", deny_unknown_fields)]
enum Job {
    Cutout,
    Color {
        reference: bool,
        exposure: f64,
        contrast: f64,
        temperature: f64,
    },
    Compose {
        layers: Vec<Layer>,
    },
    Board {
        columns: u32,
        gap: u32,
        labels: bool,
        titles: Vec<String>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Layer {
    x: f32,
    y: f32,
    scale: f32,
    opacity: f32,
    blend: String,
}

// Delegate colour-managed, high-depth and animated inputs to the existing decoder.
#[derive(Debug)]
struct Compatibility;
impl std::fmt::Display for Compatibility {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("compatibility")
    }
}
impl std::error::Error for Compatibility {}

fn input(i: usize) -> Result<BufReader<File>> {
    Ok(BufReader::new(File::open(format!("input-{i}"))?))
}

fn read(i: usize) -> Result<RgbaImage> {
    Ok(still::read(input(i)?).map_err(|_| Compatibility)?)
}

fn mean(frame: &RgbaImage) -> [f64; 3] {
    let mut total = [0.0; 3];
    let mut weight = 0.0;
    for px in frame.pixels() {
        let a = f64::from(px[3]) / 255.0;
        for c in 0..3 {
            total[c] += f64::from(px[c]) * a;
        }
        weight += a;
    }
    if weight > 0.0 {
        total.map(|v| v / weight)
    } else {
        total
    }
}

fn color(
    frame: &mut RgbaImage,
    reference: Option<&RgbaImage>,
    exposure: f64,
    contrast: f64,
    temperature: f64,
) {
    let mut scale = [1.0; 3];
    if let Some(other) = reference {
        let (src, dst) = (mean(frame), mean(other));
        for c in 0..3 {
            if src[c] > 0.0 {
                scale[c] = dst[c] / src[c];
            }
        }
    }
    let gain = exposure.exp2();
    let offsets = [temperature, 0.0, -temperature];
    let tables: [[u8; 256]; 3] = std::array::from_fn(|c| {
        std::array::from_fn(|v| {
            ((v as f64 * scale[c] * gain - 127.5) * contrast + 127.5 + offsets[c]).round_ties_even()
                as u8
        })
    });
    for px in frame.pixels_mut() {
        for c in 0..3 {
            px[c] = tables[c][px[c] as usize];
        }
    }
}

fn premultiply(frame: &mut RgbaImage) {
    for px in frame.pixels_mut() {
        let a = u16::from(px[3]);
        if a != 255 {
            for c in 0..3 {
                px[c] = ((u16::from(px[c]) * a + 127) / 255) as u8;
            }
        }
    }
}

fn draw(dst: &mut RgbaImage, mut src: RgbaImage, layer: &Layer) -> Result<()> {
    let Layer {
        x,
        y,
        scale,
        opacity,
        ref blend,
    } = *layer;
    if ![x, y, scale, opacity].iter().all(|v| v.is_finite())
        || scale <= 0.0
        || !(0.0..=1.0).contains(&opacity)
    {
        return Err("invalid layer".into());
    }
    let paint = PixmapPaint {
        opacity,
        quality: FilterQuality::Bilinear,
        blend_mode: match blend.as_str() {
            "source-over" => BlendMode::SourceOver,
            "multiply" => BlendMode::Multiply,
            "screen" => BlendMode::Screen,
            _ => return Err("invalid blend".into()),
        },
    };
    premultiply(&mut src);
    let (w, h) = dst.dimensions();
    let mut target = PixmapMut::from_bytes(dst.as_mut(), w, h).ok_or(Compatibility)?;
    let source = PixmapRef::from_bytes(&src, src.width(), src.height()).ok_or(Compatibility)?;
    let transform = Transform::from_row(scale, 0.0, 0.0, scale, x, y);
    if !transform.is_valid() || !(src.width().max(src.height()) as f32 * scale).is_finite() {
        return Err(Compatibility.into());
    }
    target.draw_pixmap(0, 0, source, &paint, transform, None);
    Ok(())
}

fn blank(w: u32, h: u32, value: u8) -> Result<RgbaImage> {
    let len = (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or("image size")?;
    let mut data = Vec::new();
    data.try_reserve_exact(len)?;
    data.resize(len, value);
    RgbaImage::from_raw(w, h, data).ok_or_else(|| "image size".into())
}

fn compose(layers: Vec<Layer>) -> Result<RgbaImage> {
    let mut frames = (0..layers.len()).map(read);
    let first = frames.next().ok_or("no layers")??;
    let mut dst = blank(first.width(), first.height(), 0)?;
    draw(&mut dst, first, &layers[0])?;
    for (layer, frame) in layers[1..].iter().zip(frames) {
        draw(&mut dst, frame?, layer)?;
    }
    for px in dst.pixels_mut() {
        let a = u16::from(px[3]);
        if a > 0 && a < 255 {
            for c in 0..3 {
                px[c] = ((u16::from(px[c]) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    Ok(dst)
}

fn caption(
    canvas: &mut RgbaImage,
    font: &FontRef<'_>,
    text: &str,
    x: u32,
    y: u32,
    width: u32,
) -> Result<()> {
    let scaled = font.as_scaled(font.pt_to_px_scale(18.0).ok_or(Compatibility)?);
    let mut cursor = point(x as f32, (y + 16) as f32 + scaled.ascent());
    for ch in text.chars() {
        if cursor.x >= (x + width) as f32 {
            break;
        }
        let id = font.glyph_id(if ch.is_whitespace() { ' ' } else { ch });
        if id.0 == 0 {
            return Err(Compatibility.into());
        }
        let glyph = id.with_scale_and_position(scaled.scale(), cursor);
        if let Some(outline) = font.outline_glyph(glyph) {
            let min = outline.px_bounds().min;
            outline.draw(|dx, dy, alpha| {
                let (u, v) = (min.x as i64 + dx as i64, min.y as i64 + dy as i64);
                if (x as i64..(x + width) as i64).contains(&u)
                    && (y as i64..(y + 64) as i64).contains(&v)
                {
                    let grey = (255.0 - 221.0 * alpha).round() as u8;
                    canvas.put_pixel(u as u32, v as u32, image::Rgba([grey, grey, grey, 255]));
                }
            });
        }
        cursor.x += scaled.h_advance(id);
    }
    Ok(())
}

fn board(columns: u32, gap: u32, labels: bool, titles: &[String]) -> Result<RgbaImage> {
    if columns == 0 || titles.is_empty() {
        return Err("grid geometry".into());
    }
    let rows = u32::try_from(titles.len())?.div_ceil(columns);
    let mut w = 0;
    let mut h = 0;
    // Scan just the headers first. Decode only one source at a time.
    for i in 0..titles.len() {
        let mut decoder = ImageReader::new(input(i)?)
            .with_guessed_format()?
            .into_decoder()
            .map_err(|_| Compatibility)?;
        let (mut width, mut height) = decoder.dimensions();
        if decoder.orientation().map_err(|_| Compatibility)?.to_exif() >= 5 {
            std::mem::swap(&mut width, &mut height);
        }
        w = w.max(width);
        h = h.max(height);
    }
    let cell_h = h.checked_add(if labels { 64 } else { 0 }).ok_or("height")?;
    let extent = |cell: u32, n: u32| {
        cell.checked_add(gap)
            .and_then(|v| v.checked_mul(n))
            .and_then(|v| v.checked_add(gap))
            .ok_or("grid size")
    };
    let mut dst = blank(extent(w, columns)?, extent(cell_h, rows)?, 255)?;
    let bytes = if labels {
        fs::read(std::env::current_exe()?.with_file_name("NotoSansCJKsc-Regular.otf"))?
    } else {
        vec![]
    };
    let font = labels
        .then(|| FontRef::try_from_slice(&bytes))
        .transpose()?;
    for (i, title) in titles.iter().enumerate() {
        let (x, y) = (
            gap + (i as u32 % columns) * (w + gap),
            gap + (i as u32 / columns) * (cell_h + gap),
        );
        let src = read(i)?;
        if src.width() > w || src.height() > h {
            return Err(Compatibility.into());
        }
        let layer = Layer {
            x: x as f32 + (w - src.width()) as f32 / 2.0,
            y: y as f32 + (h - src.height()) as f32 / 2.0,
            scale: 1.0,
            opacity: 1.0,
            blend: "source-over".into(),
        };
        draw(&mut dst, src, &layer)?;
        if let Some(font) = font.as_ref() {
            caption(
                &mut dst,
                font,
                &format!("{}. {}", i + 1, title),
                x,
                y + h,
                w,
            )?;
        }
    }
    Ok(dst)
}

const MODEL: &[u8] = include_bytes!("../../../web/public/models/u2netp.onnx");

fn cutout(mut frame: RgbaImage) -> Result<RgbaImage> {
    const SIDE: usize = 320;
    const AREA: usize = SIDE * SIDE;
    let mut sample = blank(SIDE as u32, SIDE as u32, 0)?;
    let (w, h) = frame.dimensions();
    // Scale only the inference input, never the original pixels.
    let mut rgb = vec![0f32; 3 * AREA];
    let mut max = 0.0f32;
    // Opaque camera images need no second full-resolution RGBA allocation.
    let mut source = std::borrow::Cow::Borrowed(&frame);
    if frame.pixels().any(|p| p[3] != 255) {
        premultiply(source.to_mut());
    }
    let mut dst =
        PixmapMut::from_bytes(sample.as_mut(), SIDE as u32, SIDE as u32).ok_or(Compatibility)?;
    dst.draw_pixmap(
        0,
        0,
        PixmapRef::from_bytes(&source, w, h).ok_or(Compatibility)?,
        &PixmapPaint {
            quality: FilterQuality::Bilinear,
            ..Default::default()
        },
        Transform::from_scale(SIDE as f32 / w as f32, SIDE as f32 / h as f32),
        None,
    );
    drop(source);
    for (i, px) in sample.pixels().enumerate() {
        for c in 0..3 {
            let v = if px[3] > 0 {
                (f32::from(px[c]) * 255.0 / f32::from(px[3]))
                    .round()
                    .min(255.0)
            } else {
                0.0
            };
            max = max.max(v);
            rgb[c * AREA + i] = v;
        }
    }
    let normalization = if max > 0.0 { max } else { 255.0 };
    for (c, channel) in rgb.chunks_exact_mut(AREA).enumerate() {
        for v in channel {
            *v = (*v / normalization - [0.485, 0.456, 0.406][c]) / [0.229, 0.224, 0.225][c];
        }
    }
    let rt = runtime()?;
    let mut session = Session::builder(&rt)?
        .with_intra_threads(1)?
        .commit_from_memory(MODEL)?;
    eprintln!("stage infer");
    let tensor = TensorRef::from_array_view(([1, 3, SIDE, SIDE], &*rgb))?;
    let values = session.run(ort::inputs![tensor])?;
    let (_, data) = values[0].try_extract_tensor::<f32>()?;
    if data.len() != AREA || data.iter().any(|v| !v.is_finite()) {
        return Err("invalid mask".into());
    }
    let low = data.iter().copied().fold(f32::INFINITY, f32::min);
    let high = data.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let mask = image::GrayImage::from_fn(SIDE as u32, SIDE as u32, |x, y| {
        let p = data[y as usize * SIDE + x as usize];
        image::Luma([((if high > low {
            (p - low) / (high - low)
        } else {
            p
        }) * 255.0)
            .round() as u8])
    });
    let full = resize(&mask, w, h, FilterType::Triangle);
    for (px, &alpha) in frame.pixels_mut().zip(full.as_raw()) {
        px[3] = ((u16::from(px[3]) * u16::from(alpha) + 127) / 255) as u8;
    }
    Ok(frame)
}

fn execute(job: Job) -> Result<RgbaImage> {
    match job {
        Job::Cutout => cutout(read(0)?),
        Job::Board {
            columns,
            gap,
            labels,
            titles,
        } => board(columns, gap, labels, &titles),
        Job::Compose { layers } => compose(layers),
        Job::Color {
            reference,
            exposure,
            contrast,
            temperature,
        } => {
            if contrast < 0.0 {
                return Err("invalid contrast".into());
            }
            let mut frame = read(0)?;
            color(
                &mut frame,
                reference.then(|| read(1)).transpose()?.as_ref(),
                exposure,
                contrast,
                temperature,
            );
            Ok(frame)
        }
    }
}

pub fn run() -> Result<()> {
    let job = serde_json::from_reader(BufReader::new(File::open("studio.json")?))?;
    let frame = match execute(job) {
        Ok(frame) => frame,
        Err(e) if e.is::<Compatibility>() => {
            println!("compatibility");
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    eprintln!("stage encode");
    let mut out = BufWriter::new(File::create_new("result.png")?);
    image::codecs::png::PngEncoder::new(&mut out).write_image(
        &frame,
        frame.width(),
        frame.height(),
        image::ExtendedColorType::Rgba8,
    )?;
    out.flush()?;
    println!("{} {}", frame.width(), frame.height());
    Ok(())
}
