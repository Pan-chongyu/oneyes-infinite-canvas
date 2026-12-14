import { test } from "node:test";
import { resolveImageRequestSize } from "./image-request-size";
import assert from "node:assert/strict";
import { guideFitsSource, imageUpscalePrompt, mergeUpscaleDetail, reflectPixel, restoreLuminance, upscalePlan, validateUpscaleSize } from "./image-upscale";

test("hybrid dimensions use the original aspect, independent of the model guide and legacy direct mode", () => {
    const source = { width: 1920, height: 1080 };
    for (const scale of [2,3,4] as const) {
        const plan = upscalePlan({ upscaleMethod: "model", upscaleScale: scale }, source);
        assert.deepEqual(plan.final, { width: 1920 * scale, height: 1080 * scale });
        assert.equal(plan.hybrid, true);
        assert.equal(resolveImageRequestSize(plan.size), "3840x2160");
        assert.equal(upscalePlan({ upscaleScale: scale }, source).size, "");
    }
    const original = { width: 1600, height: 1008 };
    assert.equal(resolveImageRequestSize(upscalePlan({ upscaleMethod: "model" }, original).size), "3632x2288");
    assert.equal(upscalePlan({ upscaleMethod: "model" }, original, true).size, "4k@auto");
    assert.equal(upscalePlan({ upscaleMethod: "model", upscaleTier: "2k" }, { width: 1080, height: 1920 }, true).size, "2k@9:16");
    const old = upscalePlan({ upscaleMethod: "model", upscaleSize: "4096x2304" }, source);
    assert.equal(old.hybrid, false);
    assert.equal(old.size, "4096x2304");
    assert.equal(guideFitsSource(original, { width: 3632, height: 2288 }), true);
    assert.equal(guideFitsSource(source, { width: 1672, height: 941 }), true);
    assert.equal(guideFitsSource(source, { width: 941, height: 1672 }), false);
    assert.equal(guideFitsSource(source, { width: 1024, height: 1024 }), false);
});

test("high-frequency transfer preserves flats and alpha, and discounts inconsistent shapes", () => {
    const texture = { center: 145, mean: 126, dx: 16, dy: 0, alpha: 255 };
    const mix = (patch = texture, range = 50, alpha = 255) => mergeUpscaleDetail(126,126,126,range,alpha,"texture",patch,16,0);
    assert.ok(mix() > 130 && mix() < texture.center);
    assert.equal(mix(texture,0),126);
    assert.equal(mix(texture,50,0),126);
    assert.equal(mix({ ...texture, alpha: 0 }),126);
    assert.ok(Math.abs(mix({ ...texture, dx: -156 }) - 126) < 1);
    assert.ok(Math.abs(mix({ ...texture, mean: 215 }) - 126) < 1);
    assert.ok(mergeUpscaleDetail(126,126,126,50,255,"graphic",texture,16,0) < mix());
    assert.equal(mergeUpscaleDetail(60,185,185,0,255,"natural"),185);
    assert.match(imageUpscalePrompt("4K", "", "portrait"), /发际线/);
    assert.match(imageUpscalePrompt("2K", "", "graphic"), /笔画/);
});

test("super resolution reflects borders and preserves a one-pixel source", () => {
    assert.deepEqual(Array.from({ length: 9 }, (_, i) => reflectPixel(i - 3, 4)), [3, 2, 1, 0, 1, 2, 3, 2, 1]);
    assert.equal(reflectPixel(-300, 1), 0);
    assert.equal(reflectPixel(300, 1), 0);
});

test("luminance enhancement fits saturated colors without hue clipping or alpha changes", () => {
    const pixels = new Uint8ClampedArray([0, 0, 0, 91]);
    restoreLuminance(200, 255, 0, 0, pixels, 0);
    assert.equal(pixels[0], 255);
    assert.equal(pixels[1], pixels[2]);
    assert.ok(Math.abs(.299 * pixels[0] + .587 * pixels[1] + .114 * pixels[2] - 200) < .5);
    assert.equal(pixels[3], 91);
    restoreLuminance(128, 128, 128, 128, pixels, 0);
    assert.deepEqual([...pixels], [128, 128, 128, 91]);
    assert.throws(() => restoreLuminance(NaN, 0, 0, 0, pixels, 0), /无效像素/);
});

test("model upscale preserves explicit target pixels and rejects only missing or smaller targets", () => {
    assert.deepEqual(validateUpscaleSize("2048x1536", { width: 1024, height: 768 }), { width: 2048, height: 1536 });
    assert.deepEqual(validateUpscaleSize("1001x1001", { width: 200, height: 200 }), { width: 1001, height: 1001 });
    assert.deepEqual(validateUpscaleSize("4096x4096", { width: 200, height: 200 }), { width: 4096, height: 4096 });
    assert.throws(() => validateUpscaleSize("auto", { width: 10, height: 10 }), /明确/);
    assert.throws(() => validateUpscaleSize("1024x1024", { width: 1200, height: 1200 }), /小于原图/);
    assert.match(imageUpscalePrompt({ width: 2048, height: 1536 }, "保持文字"), /2048×1536/);
    assert.match(imageUpscalePrompt({ width: 2048, height: 1536 }, "保持文字"), /用户的细节要求：保持文字/);
});
