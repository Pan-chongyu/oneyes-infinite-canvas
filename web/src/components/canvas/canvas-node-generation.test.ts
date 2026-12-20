import assert from "node:assert/strict";
import { test } from "node:test";
import { CanvasNodeType as Type, type CanvasNodeData } from "@/types/canvas";

Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, window: {} });
const { buildNodeGenerationContext, buildSpeechInput } = await import("./canvas-node-generation");

function node(id: string, type: Type, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id, type, metadata, title: id, position: { x: 0, y: 0 }, width: 320, height: 200 };
}

function speech(prompt: string, links: string[], composed = false) {
    const nodes = [
        node("target", Type.Config, { generationMode: "audio", composerContent: composed ? prompt : undefined }),
        node("a", Type.Text, { content: "  第一行\n你好🌍 ", groupId: "group" }),
        node("b", Type.Text, { content: "第二行" }),
        node("pic", Type.Image, { groupId: "group", content: "example.png", prompt: "不朗读画面" }),
        node("group", Type.Group),
    ];
    const connections = links.map(fromNodeId => ({ id: fromNodeId, fromNodeId, toNodeId: "target" }));
    const input = buildSpeechInput("target", nodes, connections, prompt);
    assert.deepEqual(buildNodeGenerationContext("target", nodes, connections, prompt).speechInput, input);
    return input;
}

test("speech reads connected text once, in connection order, without prompt labels or media", () => {
    assert.deepEqual(speech("", ["b", "group", "a", "pic"]), { text: "第二行\n\n  第一行\n你好🌍 ", missingReferenceIds: [] });
    assert.equal(speech("  开头 ", ["a"]).text, "  开头 \n\n  第一行\n你好🌍 ");
    assert.equal(speech("", ["pic"]).text, "");
});

test("speech expands explicit text mentions in place and does not append unrelated connections", () => {
    assert.equal(speech(" @[node:b]，再说@[node:b]。\n", ["a", "b"], true).text, " 第二行，再说第二行。\n");
    assert.equal(speech("序章@[node:group]", ["a", "group"]).text, "序章  第一行\n你好🌍 ");
    assert.equal(speech(" 原文\n ", ["a"], true).text, " 原文\n ");
});

test("speech reports missing and non-text mentions without adding any fallback narration", () => {
    assert.deepEqual(speech("前@[node:gone]@[node:pic]后@[node:gone]", ["pic", "a"]), {
        text: "前后", missingReferenceIds: ["gone", "pic"],
    });
});

function compose(prompt: string, links: string[], generationMode: "video" | "image" | "text" = "video") {
    const nodes = [
        node("target", Type.Config, { generationMode, composerContent: prompt }),
        node("clip", Type.Video, { content: "blob:local-video", storageKey: "video.mp4", mimeType: "video/mp4", groupId: "group" }),
        node("other", Type.Video, { content: "blob:second-video", mimeType: "video/mp4" }),
        node("pic", Type.Image, { content: "blob:image", mimeType: "image/png", groupId: "group" }),
        node("sound", Type.Audio, { content: "blob:audio", mimeType: "audio/mpeg" }),
        node("notes", Type.Text, { content: "不要附加这段文字", groupId: "group" }),
        node("group", Type.Group),
    ];
    const connections = links.map(fromNodeId => ({ id: fromNodeId, fromNodeId, toNodeId: "target" }));
    return buildNodeGenerationContext("target", nodes, connections, prompt, generationMode === "video");
}

test("plain video prompt uses the wired original, including a saved local clip", () => {
    const context = compose("t台", ["clip"]);
    assert.equal(context.prompt, "t台");
    assert.equal(context.videoCount, 1);
    assert.equal(context.referenceVideos[0].id, "clip");
    assert.equal(context.referenceVideos[0].storageKey, "video.mp4");
    assert.deepEqual(context.missingReferenceIds, []);
    assert.equal(compose("文生视频", []).videoCount, 0);
});

test("plain video prompt includes grouped and direct media once without importing connected text", () => {
    const context = compose("  t台 @night  ", ["group", "clip", "sound", "notes", "pic"]);
    assert.equal(context.prompt, "  t台 @night  ");
    assert.deepEqual([context.videoCount, context.audioCount, context.imageCount, context.textCount], [1, 1, 1, 0]);
    assert.deepEqual(context.referenceVideos.map(item => item.id), ["clip"]);
});

test("explicit selections keep their order and missing mentions never select unrelated media", () => {
    const links = ["clip", "pic", "other", "sound", "notes"];
    const chosen = compose("@[node:other] @[node:clip] @[node:other]", links);
    assert.deepEqual(chosen.referenceVideos.map(item => item.id), ["other", "clip"]);
    assert.equal(chosen.imageCount + chosen.audioCount, 0);
    assert.equal(compose("@[node:notes]", links).videoCount, 0);
    const missing = compose("t台 @[node:removed]", links);
    assert.deepEqual(missing.missingReferenceIds, ["removed"]);
    assert.equal(missing.videoCount + missing.imageCount + missing.audioCount, 0);
    for (const mode of ["image", "text"] as const) {
        const result = compose("原文", links, mode);
        assert.equal(result.prompt, "原文");
        assert.equal(result.videoCount + result.imageCount + result.audioCount, 0);
    }
});
