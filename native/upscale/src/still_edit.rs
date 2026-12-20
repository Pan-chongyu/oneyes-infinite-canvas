//! Lossless reference preparation and pixel-aligned edits. One decode per job.
use crate::{Result, still};
use image::{
    ColorType, ImageEncoder, RgbaImage,
    codecs::{png::PngEncoder, webp::WebPEncoder},
    imageops::crop_imm,
};
use std::io::{self, Cursor, Read, Write};

fn png(image: &RgbaImage, out: impl Write) -> Result<()> {
    PngEncoder::new(out).write_image(
        image.as_raw(),
        image.width(),
        image.height(),
        ColorType::Rgba8.into(),
    )?;
    Ok(())
}

fn reference(image: &RgbaImage, webp: bool, mut out: impl Write) -> Result<()> {
    if webp {
        // Keep an encoder failure (including dimensions beyond WebP's range)
        // separate from an output failure. Never append a PNG to a partial WebP.
        let mut bytes = Vec::new();
        if WebPEncoder::new_lossless(&mut bytes)
            .write_image(
                image.as_raw(),
                image.width(),
                image.height(),
                ColorType::Rgba8.into(),
            )
            .is_ok()
        {
            out.write_all(&bytes)?;
            return Ok(());
        }
    }
    png(image, out)
}

fn fraction(s: &str) -> Result<f64> {
    let n = s.parse::<f64>()?;
    if !(0.0..=1.0).contains(&n) {
        return Err("invalid fraction".into());
    }
    Ok(n)
}

fn crop_axis(start: &str, span: &str, size: u32) -> Result<Vec<u32>> {
    let x = (fraction(start)? * f64::from(size)).floor() as u32;
    let width = (fraction(span)? * f64::from(size)).ceil() as u32;
    let end = x.checked_add(width).ok_or("invalid crop")?;
    if width == 0 || end > size {
        return Err("invalid crop".into());
    }
    Ok(vec![x, end])
}

// Explicit guides round to the nearest pixel. The original uniform grid
// uses integer division. Include the last pixel even for odd source sizes.
fn cuts(spec: &str, size: u32) -> Result<Vec<u32>> {
    if let Some(count) = spec.strip_prefix('n') {
        let count = count.parse::<u32>()?;
        if count == 0 || count > size || count > 12 {
            return Err("invalid grid".into());
        }
        return Ok((0..=count)
            .map(|i| (u64::from(i) * u64::from(size) / u64::from(count)) as u32)
            .collect());
    }
    let mut points = vec![0];
    for v in spec.split(',') {
        let pixel = (fraction(v)? * f64::from(size)).round() as u32;
        if pixel > 0 && pixel < size {
            points.push(pixel);
        }
    }
    points.push(size);
    points.sort_unstable();
    if points.len() > 13 || points.windows(2).any(|w| w[0] == w[1]) {
        return Err("invalid guides".into());
    }
    Ok(points)
}

fn process(image: &RgbaImage, args: &[String], mut out: impl Write) -> Result<()> {
    let (w, h) = image.dimensions();
    let (xs, ys) = match args {
        [op] if op == "webp" || op == "png" => return reference(image, op == "webp", out),
        [op, x, y, width, height] if op == "crop" => {
            (crop_axis(x, width, w)?, crop_axis(y, height, h)?)
        }
        [op, columns, rows] if op == "split" => (cuts(columns, w)?, cuts(rows, h)?),
        _ => return Err("invalid edit".into()),
    };
    // A row-major sequence of length-prefixed PNGs. Only one tile at a time
    // needs its own decoded pixels, even when the grid contains many pieces.
    let mut bytes = Vec::new();
    for y in ys.windows(2) {
        for x in xs.windows(2) {
            let tile = crop_imm(image, x[0], y[0], x[1] - x[0], y[1] - y[0]).to_image();
            bytes.clear();
            png(&tile, &mut bytes)?;
            out.write_all(&u64::try_from(bytes.len())?.to_be_bytes())?;
            out.write_all(&bytes)?;
        }
    }
    Ok(())
}

pub(crate) fn run(args: &[String]) -> Result<()> {
    let mut source = Vec::new();
    io::stdin().lock().read_to_end(&mut source)?;
    let image = still::read(Cursor::new(source))?;
    process(&image, args, io::stdout().lock())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn sample() -> RgbaImage {
        RgbaImage::from_fn(17, 11, |x, y| Rgba([x as u8, y as u8, 203, (x * 15) as u8]))
    }

    fn tiles(args: &[&str]) -> Vec<RgbaImage> {
        let mut bytes = vec![];
        process(
            &sample(),
            &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            &mut bytes,
        )
        .unwrap();
        let mut input = bytes.as_slice();
        let mut result = vec![];
        while !input.is_empty() {
            let size = u64::from_be_bytes(input[..8].try_into().unwrap()) as usize;
            result.push(still::read(Cursor::new(&input[8..8 + size])).unwrap());
            input = &input[8 + size..];
        }
        result
    }

    #[test]
    fn uneven_guides_reassemble_exact_pixels_in_reading_order() {
        let image = sample();
        for (spec, widths, heights) in [
            (["split", "n3", "n2"], [5, 6, 6], [5, 6]),
            (["split", "0.8,0.25", "0.5"], [4, 10, 3], [6, 5]),
        ] {
            let parts = tiles(&spec);
            assert_eq!(parts.len(), 6);
            for (i, part) in parts.iter().enumerate() {
                let (col, row) = (i % 3, i / 3);
                let expected = crop_imm(
                    &image,
                    widths[..col].iter().sum(),
                    heights[..row].iter().sum(),
                    widths[col],
                    heights[row],
                )
                .to_image();
                assert_eq!(part, &expected);
            }
        }
        assert_eq!(
            tiles(&["crop", "0.23", "0.2", "0.5", "0.4"]),
            [crop_imm(&image, 3, 2, 9, 5).to_image()]
        );
    }

    #[test]
    fn references_preserve_rgba_and_fall_back_losslessly() {
        let source = sample();
        for webp in [true, false] {
            let mut bytes = Vec::new();
            reference(&source, webp, &mut bytes).unwrap();
            assert!(if webp {
                bytes.starts_with(b"RIFF")
            } else {
                bytes.starts_with(b"\x89PNG")
            });
            assert_eq!(still::read(Cursor::new(bytes)).unwrap(), source);
        }
        let wide = RgbaImage::from_pixel(16385, 1, Rgba([2, 3, 7, 127]));
        let mut bytes = vec![];
        reference(&wide, true, &mut bytes).unwrap();
        assert!(bytes.starts_with(b"\x89PNG"));
        assert_eq!(still::read(Cursor::new(bytes)).unwrap(), wide);
    }

    #[test]
    fn invalid_geometry_never_produces_a_partial_grid() {
        for bad in ["NaN", "-1", "0.3,0.3", "n0", "n13", "n4294967295"] {
            assert!(cuts(bad, 17).is_err());
        }
        assert!(crop_axis("0.9", "0.5", 17).is_err());
        assert!(crop_axis("0", "0", 17).is_err());
    }
}
