//! Native still reconstruction. Only source, intermediate and final RGBA
//! pixels are image-sized. Network predictions are discarded after each tile.
use crate::{
    MODEL, Result,
    detail::Detail,
    prior::{self, TILE},
    sampling::{Sampler, Size, buffer, cross, lanczos, luma, neighbors, size, tint},
};
use image::{
    ImageEncoder, Rgba, RgbaImage,
    codecs::png::{CompressionType, FilterType, PngEncoder},
};
use ort::session::Session;
use std::{
    fs::File,
    io::{BufReader, BufWriter, Write},
};

const HD: usize = 7680;
const PHOTO_MODEL: &[u8] =
    include_bytes!("../../../web/public/models/realesr-general-wdn-x4v3.onnx");

fn stages((w, h): Size, scale: &str, detail: Detail) -> Result<(bool, Vec<Size>)> {
    if scale != "8k" {
        let n = match scale {
            "2" => 2,
            "3" => 3,
            "4" => 4,
            _ => return Err("scale".into()),
        };
        return Ok((
            false,
            vec![(
                w.checked_mul(n).ok_or("width")?,
                h.checked_mul(n).ok_or("height")?,
            )],
        ));
    }
    let edge = w.max(h);
    if edge >= HD || w == 0 || h == 0 {
        return Err("source size".into());
    }
    let photo = detail != Detail::Graphic && edge * 4 <= HD;
    let first = if photo { (w * 4, h * 4) } else { (w, h) };
    // Calculate the exact output relative to the original. Rounding locally
    // at each pass distorts odd aspect ratios.
    let mut target = ((w * HD + edge / 2) / edge, (h * HD + edge / 2) / edge);
    let mut plan = vec![target];
    while target.0 > first.0 * 3 || target.1 > first.1 * 3 {
        target = (
            target.0.div_ceil(3).max(first.0),
            target.1.div_ceil(3).max(first.1),
        );
        plan.push(target);
    }
    if photo && target != first {
        plan.push(first);
    }
    plan.reverse();
    Ok((photo, plan))
}

fn tiles((w, h): Size) -> usize {
    w.div_ceil(TILE) * h.div_ceil(TILE)
}

struct Progress {
    done: usize,
    total: usize,
}
impl Progress {
    fn completed(&mut self) {
        self.done += 1;
        eprintln!("tile {} {}", self.done, self.total);
    }
}

struct Stage<'a> {
    original: &'a RgbaImage,
    src: &'a RgbaImage,
    guide: Option<&'a RgbaImage>,
    target: Size,
    fine: bool,
    photo: bool,
    detail: Detail,
}

fn edge(origin: usize, source: usize, target: usize) -> usize {
    ((origin.min(source) as u64 * target as u64 + source as u64 / 2) / source as u64) as usize
}

impl Stage<'_> {
    fn reconstruct(&self, session: &mut Session, progress: &mut Progress) -> Result<RgbaImage> {
        let (iw, ih) = size(self.src);
        let (w, h) = self.target;
        let mut output = buffer(self.target)?;
        let source = Sampler::new(self.original, self.target);
        let base =
            (!std::ptr::eq(self.src, self.original)).then(|| Sampler::new(self.src, self.target));
        let reference = self.guide.map(|guide| Sampler::new(guide, self.target));
        let texture = self.fine
            && self.guide.is_some_and(|guide| {
                guide.width() > self.original.width() && guide.height() > self.original.height()
            });
        let halo = w.div_ceil(iw).max(h.div_ceil(ih));
        let radius = if self.fine { halo } else { halo.div_ceil(2) };
        let margin = if texture { halo * 3 } else { halo };
        for y in (0..ih).step_by(TILE) {
            let top = edge(y, ih, h);
            let bottom = edge(y + TILE, ih, h);
            for x in (0..iw).step_by(TILE) {
                let left = edge(x, iw, w);
                let right = edge(x + TILE, iw, w);
                let (width, height) = (right - left, bottom - top);
                let prediction = if self.photo {
                    prior::photo(session, self.src, (x, y), (width / 4, height / 4), 0)?
                } else {
                    prior::espcn(
                        session,
                        self.src,
                        (x, y),
                        (left, top),
                        (width, height),
                        self.target,
                    )?
                };
                let start = (left.saturating_sub(margin), top.saturating_sub(margin));
                let area = (
                    (right + margin).min(w) - start.0,
                    (bottom + margin).min(h) - start.1,
                );
                let pixels = source.area(start, area)?;
                let carry = base.as_ref().map(|s| s.area(start, area)).transpose()?;
                let current = carry.as_ref().unwrap_or(&pixels);
                let guide = reference
                    .as_ref()
                    .map(|s| s.area(start, area))
                    .transpose()?;
                for j in top..bottom {
                    for i in left..right {
                        let pos = (i - start.0, j - start.1);
                        let mut pixel = *pixels.get_pixel(pos.0 as u32, pos.1 as u32);
                        let local = cross(current, &pixels, pos, radius);
                        let predicted = prediction.get((i - left) as isize, (j - top) as isize);
                        let mut value =
                            local.reconstruct(predicted, self.detail, self.photo, self.fine);
                        if let Some(ref guide) = guide {
                            let mut sample = cross(guide, guide, pos, radius);
                            if texture {
                                value = local.texture(
                                    value,
                                    cross(current, &pixels, pos, margin),
                                    sample,
                                    cross(guide, guide, pos, margin),
                                    self.detail,
                                );
                            } else {
                                sample.alpha = guide.get_pixel(pos.0 as u32, pos.1 as u32)[3];
                                value = local.blend(value, sample, self.detail, self.fine);
                            }
                        }
                        tint(&mut pixel, value);
                        output.put_pixel(i as u32, j as u32, pixel);
                    }
                }
                progress.completed();
            }
        }
        if self.photo {
            anchor(&mut output, self.original);
        }
        Ok(output)
    }
}

// Compare the luminance of the downsampled photo with the original. Restore
// only the low-frequency error. Alpha transitions are excluded from the fit.
fn anchor(output: &mut RgbaImage, original: &RgbaImage) {
    let (w, h) = size(original);
    let mut residual = vec![0_f32; w * h];
    let taps = |src: usize, dst: usize| {
        (0..dst)
            .map(|p| lanczos(p, dst as f64 / src as f64, 0, src))
            .collect::<Vec<_>>()
    };
    let xs = taps(w * 4, w);
    let ys = taps(h * 4, h);
    for start in (0..h).step_by(TILE) {
        let end = (start + TILE).min(h);
        let iter = ys[start..end].iter().flatten().map(|a| a.0);
        let top = iter.clone().min().unwrap();
        let bottom = iter.max().unwrap();
        let mut rows = vec![0_f32; w * (bottom - top + 1)];
        for j in top..=bottom {
            for (i, taps) in xs.iter().enumerate() {
                let mut sum = 0.;
                for &(x, weight) in taps {
                    let p = output.get_pixel(x as u32, j as u32);
                    if p[3] != 255 {
                        sum = f64::NAN;
                        break;
                    }
                    sum += luma(p) * weight;
                }
                rows[(j - top) * w + i] = sum as f32;
            }
        }
        for j in start..end {
            for i in 0..w {
                let p = original.get_pixel(i as u32, j as u32);
                let reconstructed = ys[j]
                    .iter()
                    .map(|&(y, k)| rows[(y - top) * w + i] as f64 * k)
                    .sum::<f64>();
                if p[3] == 255 && reconstructed.is_finite() {
                    residual[j * w + i] = (luma(p) - reconstructed) as f32;
                }
            }
        }
    }
    let xs = taps(w, w * 4);
    let mut line = vec![0_f32; w];
    for (y, yt) in taps(h, h * 4).iter().enumerate() {
        for (i, v) in line.iter_mut().enumerate() {
            *v = yt
                .iter()
                .map(|&(j, k)| residual[j * w + i] as f64 * k)
                .sum::<f64>() as f32;
        }
        for (x, xt) in xs.iter().enumerate() {
            let p = output.get_pixel_mut(x as u32, y as u32);
            let delta = xt.iter().map(|&(i, k)| line[i] as f64 * k).sum::<f64>();
            let value = luma(p) + delta * f64::from(p[3]) / 255.;
            tint(p, value);
        }
    }
}

fn proxy(image: &RgbaImage) -> Result<RgbaImage> {
    let (w, h) = size(image);
    let mut grid = buffer((w.div_ceil(4), h.div_ceil(4)))?;
    for (x, y, pixel) in grid.enumerate_pixels_mut() {
        let mut sum = [0_u32; 3];
        let mut weight = 0;
        for dy in 0..4 {
            for dx in 0..4 {
                let p = image.get_pixel(
                    (x * 4 + dx).min(w as u32 - 1),
                    (y * 4 + dy).min(h as u32 - 1),
                );
                weight += u32::from(p[3]);
                for c in 0..3 {
                    sum[c] += u32::from(p[c]) * u32::from(p[3]);
                }
            }
        }
        if weight > 0 {
            let [r, g, b] = sum.map(|s| (s as f64 / weight as f64).round_ties_even() as u8);
            *pixel = Rgba([r, g, b, 255]);
        }
    }
    Ok(grid)
}

// Read only unmodified rows. Delay replacing each band's lower halo until
// it has been copied for the following band.
fn refine(
    output: &mut RgbaImage,
    session: &mut Session,
    detail: Detail,
    progress: &mut Progress,
) -> Result<()> {
    let grid = proxy(output)?;
    let (w, h) = size(output);
    let step = TILE * 4;
    let radius = 8;
    let mut carry = Vec::new();
    for y in (0..h).step_by(step) {
        let top = y.min(radius);
        let count = (h - y).min(step);
        let bottom = (y + count + radius).min(h);
        let mut strip = image::imageops::crop_imm(
            output,
            0,
            (y - top) as u32,
            w as u32,
            (bottom - y + top) as u32,
        )
        .to_image();
        if top > 0 {
            strip.as_mut()[..carry.len()].copy_from_slice(&carry);
        }
        if y + count < h {
            carry = strip.as_raw()[(top + count - radius) * w * 4..(top + count) * w * 4].to_vec();
        }
        for x in (0..w).step_by(step) {
            let width = (w - x).min(step);
            let pred = prior::photo(
                session,
                &grid,
                (x / 4, y / 4),
                (width.div_ceil(4), count.div_ceil(4)),
                1,
            )?;
            for j in 0..count {
                for i in 0..width {
                    let p = (x + i, top + j);
                    let base = cross(&strip, &strip, p, radius);
                    let mut fine = 0.;
                    let mut reference = 0.;
                    for (sx, sy) in neighbors(p, size(&strip), 3) {
                        fine += luma(strip.get_pixel(sx as u32, sy as u32));
                        reference += pred.get(sx as isize - x as isize, sy as isize - top as isize);
                    }
                    let value = base.finish(
                        fine * 0.25,
                        pred.get(i as isize, j as isize),
                        reference * 0.25,
                        detail,
                    );
                    if value != base.center {
                        tint(output.get_pixel_mut((x + i) as u32, (y + j) as u32), value);
                    }
                }
            }
            progress.completed();
        }
    }
    Ok(())
}

pub fn run(args: &[String]) -> Result<()> {
    let [scale, mode, ultra, count] = args else {
        return Err("photo args".into());
    };
    let detail = Detail::parse(mode)?;
    let fine = scale == "8k" && detail != Detail::Graphic;
    let enhance = fine && ultra == "1";
    if !matches!(ultra.as_str(), "0" | "1") || !matches!(count.as_str(), "1" | "2") {
        return Err("photo args".into());
    }
    eprintln!("stage decode");
    let original = crate::still::read(BufReader::new(File::open("input-0")?))?;
    let guide = if count == "2" {
        Some(crate::still::read(BufReader::new(File::open("input-1")?))?)
    } else {
        None
    };
    let source = size(&original);
    let (photo, plan) = stages(source, scale, detail)?;
    let target = *plan.last().ok_or("no output")?;
    let mut total = tiles(source)
        + plan
            .iter()
            .take(plan.len() - 1)
            .map(|&s| tiles(s))
            .sum::<usize>();
    if enhance {
        total += tiles((target.0.div_ceil(4), target.1.div_ceil(4)));
    }
    let mut progress = Progress { done: 0, total };
    let runtime = crate::runtime()?;
    let build = |model: &[u8]| -> Result<Session> {
        Ok(Session::builder(&runtime)?
            .with_intra_threads(1)?
            .commit_from_memory(model)?)
    };
    let mut photo_model = if photo || enhance {
        Some(build(PHOTO_MODEL)?)
    } else {
        None
    };
    let mut espcn = if !photo || plan.len() > 1 {
        Some(build(MODEL)?)
    } else {
        None
    };
    let mut image = None;
    for (index, target) in plan.into_iter().enumerate() {
        let src = image.as_ref().unwrap_or(&original);
        let first = photo && index == 0;
        let reference = guide.as_ref().filter(|g| {
            index == 0
                || detail == Detail::Graphic
                || g.width() > src.width() && g.height() > src.height()
        });
        let session = if first {
            photo_model.as_mut()
        } else {
            espcn.as_mut()
        }
        .ok_or("missing session")?;
        eprintln!(
            "stage {}",
            if first {
                "photo"
            } else if reference.is_some() {
                "guide"
            } else {
                "infer"
            }
        );
        image = Some(
            Stage {
                original: &original,
                src,
                guide: reference,
                target,
                fine,
                photo: first,
                detail,
            }
            .reconstruct(session, &mut progress)?,
        );
    }
    drop(guide);
    drop(original);
    drop(espcn);
    let mut image = image.ok_or("missing image")?;
    if enhance {
        eprintln!("stage refine");
        refine(
            &mut image,
            photo_model.as_mut().ok_or("missing photo session")?,
            detail,
            &mut progress,
        )?;
    }
    drop(photo_model);
    if size(&image) != target || progress.done != progress.total {
        return Err("incomplete".into());
    }
    eprintln!("stage encode");
    let mut out = BufWriter::new(File::create_new("result.png")?);
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Adaptive)
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )?;
    out.flush()?;
    println!("{} {} {} {}", source.0, source.1, target.0, target.1);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn plan_preserves_orientation_and_exact_long_edge() {
        assert_eq!(
            stages((1920, 1080), "8k", Detail::Natural).unwrap(),
            (true, vec![(7680, 4320)])
        );
        let (photo, plan) = stages((17, 487), "8k", Detail::Texture).unwrap();
        assert!(photo);
        assert_eq!(plan.first(), Some(&(68, 1948)));
        assert_eq!(plan.last(), Some(&(268, 7680)));
        assert!(!stages((17, 487), "8k", Detail::Graphic).unwrap().0);
        assert_eq!(
            stages((218, 117), "3", Detail::Natural).unwrap().1,
            [(654, 351)]
        );
        assert!(stages((7680, 5000), "8k", Detail::Natural).is_err());
        assert!(stages((10, 8), "0", Detail::Texture).is_err());
    }
    #[test]
    fn odd_partial_tiles_cover_every_destination_column_once() {
        for (src, dst) in [(487, 1441), (1921, 2560), (2560, 7680), (212, 424), (1, 1)] {
            let widths: usize = (0..src)
                .step_by(TILE)
                .map(|p| edge(p + TILE, src, dst) - edge(p, src, dst))
                .sum();
            assert_eq!(widths, dst);
        }
    }
}
