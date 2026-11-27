import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {Value} from "typebox/value";

import {buildStickersPromptFromPacks} from "../backend/stickers-prompt";
import {AgySessionManager} from "../backend/session-manager";
import type {AcpTransport} from "../backend/acp-client";
import type {BookAgentRecord, WriterStreamEvent} from "../shared/contracts";
import {nativeStickersCatalogMirror, resolveStickerFromPacks} from "../web/native-stickers";

function createFakeTransport() {
    const lineListeners = new Set<(line: string) => void>();
    const closeListeners = new Set<(reason: string) => void>();
    const written: Array<Record<string, unknown>> = [];
    let closed = false;

    const transport: AcpTransport = {
        writeLine(line: string) {
            if (closed) throw new Error("closed");
            written.push(JSON.parse(line) as Record<string, unknown>);
        },
        close() {
            if (closed) return;
            closed = true;
            for (const fn of closeListeners) fn("closed");
        },
        onLine(fn) {
            lineListeners.add(fn);
        },
        onClose(fn) {
            closeListeners.add(fn);
        },
        stderrTail() {
            return "";
        },
    };

    const pushIncoming = (msg: unknown) => {
        const line = JSON.stringify(msg);
        for (const fn of lineListeners) fn(line);
    };

    return {transport, written, pushIncoming};
}

describe("stickers prompt & native resolution", () => {
    it("respects common flag, pack/sticker caps, and resolves packs like native gC", () => {
        const prompt = buildStickersPromptFromPacks(
            [
                {
                    id: "user.cat",
                    folder: "cat",
                    writing: "cat",
                    title: "小猫",
                    stickers: [
                        {name: "happy", description: "开心", common: true},
                        {name: "hidden", description: "不常用", common: false},
                    ],
                },
            ],
            "/tmp/user/stickers",
        );
        assert.ok(prompt);
        assert.match(prompt, /<stickers>/);
        assert.match(prompt, /:cat\/happy: — 开心/);
        assert.doesNotMatch(prompt, /:cat\/hidden:/);
        assert.match(prompt, /\/tmp\/user\/stickers/);

        const packs = [
            {
                id: "user.cat",
                folder: "cat",
                title: "小猫",
                source: "user" as const,
                writing: "cat",
                stickers: [{name: "happy", width: 128, height: 128, url: "/api/nbook.stickers/image/user.cat/happy.png?v=1"}],
            },
            {
                id: "plugin.cat",
                folder: "cat",
                title: "插件猫",
                source: "plugin" as const,
                writing: "plugin.cat",
                stickers: [{name: "happy", width: 128, height: 128, url: "/api/nbook.stickers/image/plugin.cat/happy.png?v=1"}],
            },
            {
                id: "builtin.lyra",
                folder: "lyra",
                title: "星璃",
                source: "builtin" as const,
                writing: "lyra",
                stickers: [{name: "wave", width: 128, height: 128, url: "/api/nbook.stickers/image/builtin.lyra/wave.webp?v=1"}],
            },
        ];

        // Short writing prefix resolves to ranked winner (`user` beats `plugin`); explicit id targets shadowed pack
        assert.equal(
            resolveStickerFromPacks(packs, {raw: ":cat/happy:", pack: "cat", name: "happy"})?.url,
            "/api/nbook.stickers/image/user.cat/happy.png?v=1",
        );
        assert.equal(
            resolveStickerFromPacks(packs, {raw: ":plugin.cat/happy:", pack: "plugin.cat", name: "happy"})?.url,
            "/api/nbook.stickers/image/plugin.cat/happy.png?v=1",
        );
        // Builtin pack resolves cleanly via writing name and bare name
        assert.equal(
            resolveStickerFromPacks(packs, {raw: ":lyra/wave:", pack: "lyra", name: "wave"})?.url,
            "/api/nbook.stickers/image/builtin.lyra/wave.webp?v=1",
        );
        assert.equal(
            resolveStickerFromPacks(packs, {raw: ":wave:", pack: null, name: "wave"})?.url,
            "/api/nbook.stickers/image/builtin.lyra/wave.webp?v=1",
        );
        // Bare name prefers higher-ranked source (`user` > `plugin`), and returns null when tied at same rank
        assert.equal(
            resolveStickerFromPacks(packs, {raw: ":happy:", pack: null, name: "happy"})?.url,
            "/api/nbook.stickers/image/user.cat/happy.png?v=1",
        );
        const tiedPlugins = [
            packs[1],
            {
                id: "plugin.other-cat",
                folder: "other-cat",
                title: "另一只插件猫",
                source: "plugin" as const,
                writing: "other-cat",
                stickers: [{name: "happy", width: 128, height: 128, url: "/api/nbook.stickers/image/plugin.other-cat/happy.png?v=1"}],
            },
        ];
        assert.equal(resolveStickerFromPacks(tiedPlugins, {raw: ":happy:", pack: null, name: "happy"}), null);

        // Catalog schema accepts NeuroBook 0.17.0 builtin/writing/shadowed summaries
        const packsSchema = nativeStickersCatalogMirror.methods.packs.output;
        assert.equal(
            Value.Check(packsSchema, [
                {
                    id: "builtin.lyra",
                    folder: "lyra",
                    source: "builtin",
                    title: "星璃",
                    status: "ok",
                    count: 15,
                    thumbnail: "/api/nbook.stickers/image/builtin.lyra/happy.webp?v=1",
                    unrecognized: 0,
                    unlisted: 0,
                    writing: "builtin.lyra",
                    shadowed: true,
                },
            ]),
            true,
        );
    });
});

describe("multimodal image staging, message queueing, and local slash commands", () => {
    it("stages images, dispatches ACP image blocks, queues busy prompts, and handles local slash commands", async () => {
        let fake = createFakeTransport();
        let saved: BookAgentRecord | null = null;
        const events: WriterStreamEvent[] = [];
        const promptResolvers: Array<() => void> = [];

        const manager = new AgySessionManager({
            projectRoot: "/workspace/书籍/测试书",
            persistence: {
                read: async () => saved,
                save: async (next) => {
                    saved = next;
                },
            },
            getConfig: () => ({
                defaultModel: "",
                defaultMode: "default",
                systemPrompt: "基础写作提示",
                agyBinary: "agy",
            }),
            readWorkspaceFile: async () => null,
            spawnTransport: () => {
                fake = createFakeTransport();
                return fake.transport;
            },
            emitEvent: (ev) => events.push(ev),
            logWarn: () => {},
        });

        const autoRespond = () => {
            for (const msg of [...fake.written]) {
                const id = msg.id as number | undefined;
                const method = msg.method as string | undefined;
                if (id === undefined || !method || (msg as {__replied?: boolean}).__replied) continue;
                if (method === "session/prompt") {
                    (msg as {__replied?: boolean}).__replied = true;
                    promptResolvers.push(() => {
                        fake.pushIncoming({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: "s-1",
                                update: {sessionUpdate: "agent_message_chunk", content: {type: "text", text: "收到"}},
                            },
                        });
                        fake.pushIncoming({jsonrpc: "2.0", id, result: {stopReason: "end_turn"}});
                    });
                    continue;
                }
                (msg as {__replied?: boolean}).__replied = true;
                if (method === "initialize") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {protocolVersion: 1}});
                } else if (method === "session/list") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {sessions: []}});
                } else if (method === "session/new") {
                    fake.pushIncoming({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            sessionId: "s-1",
                            models: {currentModelId: "m1", availableModels: [{modelId: "m1", name: "Model 1"}]},
                            modes: {
                                currentModeId: "default",
                                availableModes: [
                                    {id: "default", name: "Default"},
                                    {id: "plan", name: "Plan"},
                                ],
                            },
                        },
                    });
                } else if (method === "session/set_mode") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {}});
                }
            }
        };

        const timer = setInterval(autoRespond, 5);
        try {
            await manager.connect(false, "<stickers>\n:cat/happy:\n</stickers>");

            // Verify stickers prompt appended into session/new _meta
            const newReq = fake.written.find((m) => m.method === "session/new");
            const appended = ((newReq?.params as Record<string, unknown>)?._meta as {antigravity: {systemPrompt: {append: string}}})
                .antigravity.systemPrompt.append;
            assert.match(appended, /基础写作提示/);
            assert.match(appended, /:cat\/happy:/);

            // Local slash commands: /rename and /plan
            const renamed = await manager.sendPrompt("/rename 角色设定打磨");
            assert.equal(renamed.handledLocally, true);
            assert.equal(manager.getSnapshot().meta.sessionTitle, "角色设定打磨");

            const planRes = await manager.sendPrompt("/plan");
            assert.equal(planRes.handledLocally, true);
            assert.equal(manager.getSnapshot().meta.currentModeId, "plan");

            // Reject invalid MIME & oversize images
            assert.throws(
                () => manager.stageImage({dataBase64: "AAAA", mimeType: "image/svg+xml", fileName: "x.svg"}),
                /INVALID_IMAGE/,
            );
            assert.throws(
                () =>
                    manager.stageImage({
                        dataBase64: "A".repeat(1_000_000),
                        mimeType: "image/png",
                        fileName: "huge.png",
                    }),
                /TOO_LARGE/,
            );

            // Valid staged image -> multimodal ACP prompt
            const staged = manager.stageImage({
                dataBase64: Buffer.from("fake-png-bytes").toString("base64"),
                mimeType: "image/png",
                fileName: "scene.png",
            });
            await manager.sendPrompt("描述这张参考图", [], {
                imageAttachments: [{...staged, thumbDataUrl: "data:image/jpeg;base64,thumb"}],
            });

            await new Promise((r) => setTimeout(r, 15));
            const firstPromptReq = fake.written.find((m) => m.method === "session/prompt")!;
            const promptBlocks = (firstPromptReq.params as {prompt: Array<{type: string; mimeType?: string; text?: string}>}).prompt;
            assert.equal(promptBlocks.length, 2);
            assert.equal(promptBlocks[0].type, "image");
            assert.equal(promptBlocks[0].mimeType, "image/png");
            assert.equal(promptBlocks[1].type, "text");

            // While turn 1 is still running, queue a local slash command and an image message
            const stagedQueued = manager.stageImage({
                dataBase64: Buffer.from("queued-img").toString("base64"),
                mimeType: "image/png",
                fileName: "queued.png",
            });
            const qSlash = await manager.sendPrompt("/rename 排队改名成功", [], {queueIfBusy: true});
            const q1 = await manager.sendPrompt("排队第一条", [], {queueIfBusy: true});
            const q2 = await manager.sendPrompt("排队第二条", [], {
                queueIfBusy: true,
                imageAttachments: [{...stagedQueued, thumbDataUrl: "data:image/jpeg;base64,qthumb"}],
            });
            assert.equal(qSlash.queued, true);
            assert.equal(q1.queued, true);
            assert.equal(q2.queued, true);
            assert.equal(manager.getSnapshot().meta.queuedMessages?.length, 3);

            // Popping q2 preserves staged image attachment instead of destroying it
            const popped = manager.popQueuedMessage(q2.queueId!);
            assert.equal(popped.found, true);
            assert.equal(popped.text, "排队第二条");
            assert.equal(popped.imageAttachments.length, 1);
            assert.equal(popped.imageAttachments[0].attachmentId, stagedQueued.attachmentId);
            assert.equal(manager.getSnapshot().meta.queuedMessages?.length, 2);

            // Finish turn 1 -> queued /rename executes locally (NOT sent to LLM), then q1 auto-dispatches
            promptResolvers.shift()?.();
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(manager.getSnapshot().meta.sessionTitle, "排队改名成功");
            const promptCalls = fake.written.filter((m) => m.method === "session/prompt");
            assert.equal(promptCalls.length, 2);
            assert.equal(manager.getSnapshot().meta.queuedMessages?.length, 0);

            promptResolvers.shift()?.();
            await new Promise((r) => setTimeout(r, 20));
            assert.equal(manager.getSnapshot().meta.turnStatus, "idle");
            assert.equal(manager.getSnapshot().messages.length, 4);
            assert.ok(events.length > 0);
        } finally {
            clearInterval(timer);
            manager.dispose();
        }
    });
});
