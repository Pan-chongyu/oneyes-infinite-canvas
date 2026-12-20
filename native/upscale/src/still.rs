//! Offline image commands. Paths are fixed by the desktop job, and stdin is
//! exclusively a byte stream from a trusted workspace ticket.
use crate::Result;
use image::{
    ColorType, DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, RgbaImage,
    codecs::{
        jpeg::JpegDecoder,
        png::PngDecoder,
        webp::{WebPDecoder, WebPEncoder},
    },
    imageops::{FilterType, resize},
};
use std::io::{self, BufRead, Cursor, Read, Seek};

fn decode<D: ImageDecoder>(mut decoder: D) -> Result<RgbaImage> {
    // The renderer's colour-managed decoder handles profiled and high bit-depth inputs.
    if !matches!(
        decoder.color_type(),
        ColorType::Rgb8 | ColorType::Rgba8 | ColorType::L8 | ColorType::La8
    ) || decoder.icc_profile()?.is_some()
    {
        return Err("colour profile".into());
    }
    let orientation = decoder.orientation()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok(image.into_rgba8())
}

pub(crate) fn read<R: BufRead + Seek>(input: R) -> Result<RgbaImage> {
    let reader = ImageReader::new(input).with_guessed_format()?;
    match reader.format() {
        Some(ImageFormat::Jpeg) => decode(JpegDecoder::new(reader.into_inner())?),
        Some(ImageFormat::Png) => {
            let decoder = PngDecoder::new(reader.into_inner())?;
            if decoder.is_apng()? || decoder.gamma_value()?.is_some_and(|g| g != 0.45455) {
                return Err("managed PNG".into());
            }
            decode(decoder)
        }
        Some(ImageFormat::WebP) => {
            let decoder = WebPDecoder::new(reader.into_inner())?;
            if decoder.has_animation() {
                return Err("animation".into());
            }
            decode(decoder)
        }
        _ => Err("unsupported image".into()),
    }
}

fn thumbnail(mut image: RgbaImage, edge: u32) -> Option<RgbaImage> {
    let (w, h) = image.dimensions();
    let longest = w.max(h);
    if longest <= edge {
        return None;
    }
    let fit = |d: u32| {
        ((u64::from(d) * u64::from(edge) + u64::from(longest / 2)) / u64::from(longest)).max(1)
            as u32
    };
    // The image crate resizes associated colour channels. Do not let hidden RGB
    // in transparent pixels bleed into the subject.
    for p in image.pixels_mut() {
        let alpha = u16::from(p[3]);
        if alpha != 255 {
            for c in &mut p.0[..3] {
                *c = ((u16::from(*c) * alpha + 127) / 255) as u8;
            }
        }
    }
    let mut small = resize(&image, fit(w), fit(h), FilterType::Lanczos3);
    for p in small.pixels_mut() {
        let alpha = u16::from(p[3]);
        if alpha == 0 {
            p.0 = [0; 4];
        } else if alpha < 255 {
            for c in &mut p.0[..3] {
                *c = ((u16::from(*c) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
    }
    Some(small)
}

pub fn inspect(edge: Option<u32>) -> Result<()> {
    let mut bytes = Vec::new();
    io::stdin().lock().read_to_end(&mut bytes)?;
    let image = read(Cursor::new(bytes))?;
    if let Some(edge) = edge {
        if let Some(small) = thumbnail(image, edge) {
            WebPEncoder::new_lossless(io::stdout().lock()).write_image(
                small.as_raw(),
                small.width(),
                small.height(),
                ColorType::Rgba8.into(),
            )?;
        }
    } else {
        println!("{} {}", image.width(), image.height());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn preview_uses_associated_alpha_and_never_enlarges() {
        let source = RgbaImage::from_fn(1537, 17, |x, _| {
            if x % 2 == 0 {
                Rgba([255, 0, 0, 0])
            } else {
                Rgba([0, 255, 0, 255])
            }
        });
        let small = thumbnail(source, 768).unwrap();
        assert_eq!(small.dimensions(), (768, 8));
        let pixel = small.get_pixel(365, 4);
        assert_eq!(&pixel.0[..3], &[0, 255, 0]);
        assert!((126..=129).contains(&pixel[3]));
        assert!(thumbnail(small, 768).is_none());
        assert!(read(Cursor::new(b"not an image")).is_err());
    }
}
