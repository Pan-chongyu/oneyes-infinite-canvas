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
