import { test } from "node:test";
import { resolveImageRequestSize } from "./image-request-size";
import assert from "node:assert/strict";
import { finish8kDetail, guideDetail8k, guideFitsSource, imageUpscalePrompt, mergeUpscaleDetail, photoStages, reconstruct8kSample, reflectPixel, restoreLuminance, stageGuide, upscaleLabel, upscalePlan, upscaleStages, validateUpscaleSize } from "./image-upscale";

test("8K stops transferring a soft guide once its native resolution is reached", () => {
    const original = { width: 224, height: 126 };
    const { stages } = photoStages(original, "8k", "texture");
    const inputs = [original, ...stages.slice(0, -1)];
    const small = { width: 448, height: 252 };
    const large = { width: 3840, height: 2160 };
    assert.deepEqual(inputs.map((p, i) => stageGuide(small, p, i, "texture")), [small, undefined, undefined]);
    assert.ok(inputs.every((p, i) => stageGuide(large, p, i, "natural") === large));
    assert.equal(stageGuide(original, original, 0, "portrait"), original);
    assert.equal(stageGuide(stages[0], stages[0], 1, "portrait"), undefined);
    assert.equal(stageGuide(undefined, original, 0, "texture"), undefined);
    assert.equal(stageGuide(original, stages[0], 1, "graphic"), original);
});

test("output detail keeps source texture, rejects misplaced predictions and avoids ringing", () => {
    const predict = (y: number, mean: number, alpha = 255) => finish8kDetail(130, y, mean, 128, 130, 115, 150, alpha, "texture");
    assert.equal(predict(128, 128), 130);
    assert.equal(predict(140, 128, 0), 130);
    assert.ok(predict(136, 128) > 132);
    assert.ok(predict(206, 198) < 130.2);
    assert.equal(finish8kDetail(128, 171, 98, 128, 128, 128, 128, 255, "natural"), 128);
    assert.equal(finish8kDetail(220, 250, 100, 172, 113, 70, 220, 255, "texture"), 220);
    assert.equal(finish8kDetail(112, 180, 98, 120, 120, 100, 138, 255, "graphic"), 112);
    assert.throws(() => predict(NaN, 128));
});

test("8K photo texture is inferred once, with no overshoot in size or photo prior on lettering", () => {
    for (const [width, height] of [[320,180], [180,320], [487,17], [1920,1080], [1,1], [1,1919]]) {
        const plan = photoStages({ width, height }, "8k", "natural");
        assert.ok(plan.photo);
        assert.deepEqual(plan.stages[0], {width: width * 4, height: height * 4});
        assert.deepEqual(plan.stages.at(-1), upscalePlan({upscaleScale:"8k"}, {width, height}).final);
        assert.equal(plan.stages.filter(p => Math.max(p.width, p.height) >= 7680).length, 1);
    }
    assert.equal(photoStages({width: 1921, height: 1080}, "8k", "portrait").photo, false);
    assert.equal(photoStages({width: 128, height: 128}, "8k", "graphic").photo, false);
    assert.equal(photoStages({width: 256, height: 128}, 4, "texture").photo, false);
});

test("8K protects flat colour, transparent pixels and contours while recovering aligned fine contrast", () => {
    assert.equal(reconstruct8kSample(0, 96, 96, 96, 96, 255, "texture", true), 96);
    assert.equal(reconstruct8kSample(200, 96, 94, 80, 120, 0, "texture", true), 96);
    assert.throws(() => reconstruct8kSample(NaN, 96, 94, 80, 120, 255, "natural", true));
    assert.ok(reconstruct8kSample(255, 116, 96, 80, 120, 255, "texture", true) <= 124);
    const sample = (kind: "texture"|"natural"|"portrait"|"graphic", error = 0, alpha = 255, range = 24) =>
        guideDetail8k(120,120,120,range,138,120,error,0,alpha,kind);
    assert.ok(sample("texture") > sample("natural") && sample("natural") > sample("portrait"));
    assert.ok(sample("texture") > 132 && sample("texture", 220) < 121);
    assert.equal(sample("texture", 0, 0), 120);
    assert.equal(sample("texture", 0, 255, 0), 120);
    assert.equal(sample("graphic"), 120);
});

test("8K follows the decoded long side through progressive neural passes, never a fixed multiplier", () => {
    for (const [width, height, w, h] of [[320,180,7680,4320], [180,320,4320,7680], [512,512,7680,7680],
        [640,480,7680,5760], [37,53,5362,7680], [1,1,7680,7680], [1,7679,1,7680], [1000,1,7680,8]]) {
        const source = { width, height };
        const stages = upscaleStages(source, "8k");
        let last = source;
        for (const step of stages) {
            assert.ok(step.width >= last.width && step.height >= last.height);
            assert.ok(step.width <= 3 * last.width && step.height <= 3 * last.height);
            assert.notDeepEqual(step, last);
            last = step;
        }
        assert.deepEqual(last, {width: w, height: h});
        assert.deepEqual(upscalePlan({upscaleScale: "8k"}, source).final, last);
        assert.deepEqual(upscalePlan({upscaleMethod: "model", upscaleScale: "8k"}, source).final, last);
    }
    assert.equal(upscaleLabel("8k"), "8K");
    assert.throws(() => upscaleStages({width: 7680,height: 4320}, "8k"), /已达到/);
    assert.throws(() => upscaleStages({width: 512,height: 9000}, "8k"), /已达到/);
    assert.throws(() => upscaleStages({width: 0,height: 10}, "8k"), /无效/);
    assert.deepEqual(upscaleStages({width: 256,height: 128}, 4), [{width: 1024,height: 512}]);
});

test("8K is a local output target, independent of the paid reference size", () => {
    const source = { width: 320, height: 180 };
    const config = { upscaleMethod: "model", upscaleScale: "8k" } as const;
    assert.equal(resolveImageRequestSize(upscalePlan(config, source).size), "3840x2160");
    assert.equal(upscalePlan({ ...config, upscaleTier: "2k" }, source, true).size, "2k@16:9");
    const direct = upscalePlan({ ...config, upscaleSize: "2048x1152" }, source);
    assert.equal(direct.hybrid, false);
    assert.deepEqual(direct.final, { width: 2048, height: 1152 });
});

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
