import { test } from "node:test";
import assert from "node:assert/strict";
import { CanvasNodeType, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, window: {} });
const { defaultConfig } = await import("@/stores/use-config-store");
const { buildGenerationConfig, generationModePatch, generationModelPatch } = await import("./node-generation-config");

test("new nodes use the right workbench without overriding an explicit node size", () => {
    const config = { ...defaultConfig, size: "4k@16:9", videoSize: "9:16" };
    assert.equal(buildGenerationConfig(config, undefined, "image").size, "4k@16:9");
    assert.equal(buildGenerationConfig(config, undefined, "video").size, "9:16");
});

test("image resolution and video ratio survive mode switches, copies and serialization independently", () => {
    const config = { ...defaultConfig, size: "2k@1:1" };
    let node: CanvasNodeData = { id: "config", type: CanvasNodeType.Config, title: "生成配置", position: { x: 0, y: 0 }, width: 400, height: 260, metadata: { generationMode: "image", size: "4k@16:9" } };
    const select = (mode: CanvasGenerationMode) => { node = { ...node, metadata: { ...node.metadata, ...generationModePatch(config, node, mode) } }; };
    select("video");
    node.metadata = { ...node.metadata, size: "9:16", vquality: "1080" };
    assert.equal(buildGenerationConfig(config, node, "image").size, "4k@16:9", "an explicit image action cannot inherit active video size");
    select("text"); select("audio");
    node = JSON.parse(JSON.stringify(node));
    select("image");
    assert.equal(buildGenerationConfig(config, node, "image").size, "4k@16:9");
    // A subsequent edit of active `size` remains authoritative for agents and existing callers.
    node.metadata = { ...node.metadata, size: "2560x1440" };
    select("video");
    assert.equal(buildGenerationConfig(config, node, "video").size, "9:16");
    assert.equal(buildGenerationConfig(config, node, "video").vquality, "1080");
    select("image");
    assert.equal(buildGenerationConfig(config, node, "image").size, "2560x1440");
    assert.deepEqual(generationModePatch(config, node, "image"), {});
});

test("an existing video config never becomes the image resolution when no image settings were saved", () => {
    const config = { ...defaultConfig, size: "4k@1:1" };
    const node: CanvasNodeData = { id: "old-video", type: CanvasNodeType.Config, title: "视频配置", position: { x: 0, y: 0 }, width: 400, height: 260, metadata: { generationMode: "video", size: "9:16", vquality: "720" } };
    const patch = generationModePatch(config, node, "image");
    assert.equal(patch.size, "4k@1:1");
    assert.equal(patch.generationSizes?.video, "9:16");
    assert.equal(node.metadata?.size, "9:16", "source metadata must not be mutated");
});

test("all four modes remember their model and carry the matching settings through reload", () => {
    const modes = ["image", "video", "text", "audio"] as const;
    const choices = { image: "custom-image", video: "custom-video", text: "custom-text", audio: "custom-voice" };
    const config = { ...defaultConfig, channels: [{ ...defaultConfig.channels[0], models: modes.map(capability => ({ name: choices[capability], capability })) }] };
    const node: CanvasNodeData = { id: "config", type: CanvasNodeType.Config, title: "生成配置", position: { x: 0, y: 0 }, width: 340, height: 240, metadata: { generationMode: "image" } };
    const apply = (patch: ReturnType<typeof generationModePatch>) => { node.metadata = { ...node.metadata, ...patch }; };
    for (const mode of modes) {
        apply(generationModePatch(config, node, mode));
        apply(generationModelPatch(config, node, mode, "default::" + choices[mode]));
    }
    const restored: CanvasNodeData = JSON.parse(JSON.stringify(node));
    node.metadata = restored.metadata;
    for (const mode of modes) {
        assert.equal(buildGenerationConfig(config, node, mode).model, "default::" + choices[mode]);
        apply(generationModePatch(config, node, mode));
        assert.equal(node.metadata?.model, "default::" + choices[mode]);
        if (mode === "image") apply({ size: "4k@1:1", quality: "high", count: 2 });
        if (mode === "video") apply({ size: "9:16", vquality: "1080", seconds: "18", videoReferenceTask: "extend" });
        if (mode === "text") apply({ reasoningEffort: "high", textCount: 3 });
        if (mode === "audio") apply({ audioLanguage: "zh", audioFormat: "wav" });
    }
    const video = buildGenerationConfig(config, node, "video");
    assert.deepEqual([video.model, video.size, video.vquality, video.videoSeconds, video.videoReferenceTask], ["default::custom-video", "9:16", "1080", "18", "extend"]);
    const image = buildGenerationConfig(config, node, "image");
    assert.deepEqual([image.model, image.size, image.quality, image.count], ["default::custom-image", "4k@1:1", "high", "2"]);
    assert.equal(buildGenerationConfig(config, node, "text").reasoningEffort, "high");
    assert.equal(buildGenerationConfig(config, node, "audio").audioFormat, "wav");
    apply(generationModePatch(config, node, "video"));
    assert.equal(node.metadata?.model, "default::custom-video");
    assert.equal(node.metadata?.vquality, "1080");
    const retired = { ...config, channels: [] };
    assert.equal(buildGenerationConfig(retired, node, "video").model, "default::custom-video");
    const selected = generationModelPatch(config, node, "video", "default::another-video");
    assert.equal(selected.videoReferenceTask, "");
    assert.equal(selected.generationModels?.image, "default::custom-image");
});

test("explicit video models retain their exact ID even if discovery changes their type", () => {
    const model = "default::historical-model";
    const config = { ...defaultConfig, channels: [{ ...defaultConfig.channels[0], models: [{ name: "historical-model", capability: "text" as const }] }] };
    const node: CanvasNodeData = { id: "config", type: CanvasNodeType.Config, title: "历史配置", position: { x: 0, y: 0 }, width: 340, height: 240, metadata: { generationMode: "video", model, generationModels: { video: model }, size: "9:16" } };
    assert.equal(buildGenerationConfig(config, node, "video").model, model);
    node.metadata = { ...node.metadata, ...generationModePatch(config, node, "image") };
    assert.equal(generationModePatch(config, node, "video").model, model);
});

test("an older node with a carried video model uses the image default and restores its video settings", () => {
    const model = "default::old-video";
    const config = { ...defaultConfig, channels: [{ ...defaultConfig.channels[0], models: [{ name: "old-video", capability: "video" as const }] }] };
    const node: CanvasNodeData = { id: "legacy", type: CanvasNodeType.Config, title: "旧配置", position: { x: 0, y: 0 }, width: 340, height: 240,
        metadata: { generationMode: "image", model, size: "4k@1:1", generationSizes: { video: "9:16" }, vquality: "1080", seconds: "18" } };
    assert.equal(buildGenerationConfig(config, node, "image").model, config.imageModel);
    assert.equal(buildGenerationConfig(config, node, "video").model, model);
    const video = generationModePatch(config, node, "video");
    assert.deepEqual([video.model, video.size], [model, "9:16"]);
    node.metadata = { ...node.metadata, ...video };
    assert.equal(buildGenerationConfig(config, node, "image").size, "4k@1:1");
    assert.equal(buildGenerationConfig(config, node, "video").videoSeconds, "18");
});
