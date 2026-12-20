//! Luminance reconstruction shared by both native still-image passes.
//! Keep colours and coverage from the original. A guide only contributes
//! spatially aligned detail. See web/src/lib/image-upscale.ts.
use crate::Result;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Detail {
    Natural,
    Texture,
    Portrait,
    Graphic,
}

impl Detail {
    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "natural" => Ok(Self::Natural),
            "texture" => Ok(Self::Texture),
            "portrait" => Ok(Self::Portrait),
            "graphic" => Ok(Self::Graphic),
            _ => Err("invalid detail".into()),
        }
    }

    fn weight(self, natural: f64, texture: f64, portrait: f64, graphic: f64) -> f64 {
        match self {
            Self::Natural => natural,
            Self::Texture => texture,
            Self::Portrait => portrait,
            Self::Graphic => graphic,
        }
    }
}

/// Neighbours are always read from an immutable resampling, including at tile edges.
#[derive(Clone, Copy)]
pub struct Cross {
    pub center: f64,
    pub sides: [f64; 4],
    pub alpha: u8,
}

impl Cross {
    pub fn mean(self) -> f64 {
        self.sides.iter().sum::<f64>() / 4.0
    }

    pub fn bounds(self) -> (f64, f64) {
        self.sides
            .iter()
            .fold((self.center, self.center), |(lo, hi), &sample| {
                (lo.min(sample), hi.max(sample))
            })
    }

    fn gradient_error(self, guide: Self) -> f64 {
        let [l, r, u, d] = self.sides;
        let [a, b, t, v] = guide.sides;
        ((b - a) - (r - l)).abs() + ((v - t) - (d - u)).abs()
    }

    pub fn reconstruct(self, prediction: f64, detail: Detail, photo: bool, fine: bool) -> f64 {
        let (low, high) = self.bounds();
        let range = high - low;
        let coverage = f64::from(self.alpha) / 255.;
        if range == 0. || self.alpha == 0 {
            return self.center;
        }
        if !fine {
            let limit = range * 0.48;
            return self.center
                + (prediction - self.center).clamp(-limit, limit) * coverage * range
                    / (range + 12.);
        }
        let confidence = range / (range + if photo { 3. } else { 6. });
        let headroom = 4_f64.min(range * 0.06);
        let estimate = prediction.clamp(low - headroom, high + headroom);
        let influence = detail.weight(0.94, 1., 0.78, 0.);
        let band = self.center - self.mean();
        let correction = if !photo && (estimate - self.center) * band <= 0. {
            band * detail.weight(0.35, 0.55, 0.18, 0.) * confidence
        } else {
            0.
        };
        let bounded =
            (self.center + (estimate - self.center) * confidence * influence + correction)
                .clamp(low - headroom, high + headroom);
        self.center + (bounded - self.center) * coverage
    }

    pub fn blend(self, local: f64, guide: Self, detail: Detail, fine: bool) -> f64 {
        let (lo, hi) = self.bounds();
        let range = hi - lo;
        if range == 0. || self.alpha == 0 || guide.alpha == 0 {
            return local;
        }
        let mean = self.mean();
        let activity = range / (range + 12.);
        let mismatch = (guide.mean() - mean).abs() + self.gradient_error(guide);
        let agreement = 1. / (1. + (mismatch / (12. + range * 0.22)).powi(2));
        let residual = guide.center - guide.mean() - (local - mean);
        let bound = 24_f64.min(range * 0.4);
        let weight = detail.weight(0.5, 0.78, 0.33, 0.16)
            * (if fine { activity.sqrt() } else { activity })
            * agreement
            * f64::from(self.alpha)
            * f64::from(guide.alpha)
            / (255. * 255.);
        local + residual.clamp(-bound, bound) * weight
    }

    pub fn texture(
        self,
        local: f64,
        broad: Self,
        guide: Self,
        coarse_guide: Self,
        detail: Detail,
    ) -> f64 {
        let (lo, hi) = self.bounds();
        let (a, b) = broad.bounds();
        let range = hi.max(b) - lo.min(a);
        let alpha = self.alpha.min(guide.alpha);
        if range == 0. || alpha == 0 {
            return local;
        }
        let coarse = (broad.mean() + self.mean()) * 0.5;
        let reference = (guide.mean() + coarse_guide.mean()) * 0.5;
        let mismatch = (coarse - reference).abs() + broad.gradient_error(coarse_guide) * 0.5;
        let trust = 1. / (1. + (mismatch / (18. + 0.28 * range)).powi(2));
        let bound = 28_f64.min(range);
        let delta = (guide.center - reference - (self.center - coarse)).clamp(-bound, bound);
        local
            + delta * trust * detail.weight(0.78, 0.94, 0.48, 0.) * f64::from(alpha) / 255. * range
                / (range + 4.)
    }

    pub fn finish(self, near: f64, predicted: f64, predicted_mean: f64, detail: Detail) -> f64 {
        let (lo, hi) = self.bounds();
        let (lo, hi) = (lo.min(near), hi.max(near));
        let range = hi - lo;
        if range == 0. || self.alpha == 0 {
            return self.center;
        }
        let band = predicted - predicted_mean;
        let existing = self.center - near;
        let trust = 1. / (1. + ((predicted_mean - near) / (4. + range * 0.13)).powi(2));
        let extra = if existing * band < 0. {
            band / (1. + existing.abs() * 2.)
        } else {
            band - band.signum() * existing.abs().min(band.abs())
        };
        let gain =
            detail.weight(0.74, 1., 0.42, 0.) * f64::from(self.alpha) / 255. * range / (range + 4.);
        let local_contrast = (self.center - self.mean()) * 0.72 / (1. + range / 32.);
        let limit = 10_f64.min(range * 0.36);
        (self.center + ((extra * trust * 1.55 + local_contrast) * gain).clamp(-limit, limit))
            .clamp(lo, hi)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn flat_and_transparent_regions_ignore_the_prior_and_guidance() {
        let flat = Cross {
            center: 87.,
            sides: [87.; 4],
            alpha: 255,
        };
        let transparent = Cross {
            sides: [10., 110., 0., 200.],
            alpha: 0,
            ..flat
        };
        for base in [flat, transparent] {
            assert_eq!(base.reconstruct(255., Detail::Texture, true, true), 87.);
            assert_eq!(base.blend(87., flat, Detail::Texture, true), 87.);
            assert_eq!(base.finish(87., 210., 1., Detail::Natural), 87.);
        }
    }
}
