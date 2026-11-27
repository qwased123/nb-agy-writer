import assert from "node:assert/strict";
import {describe, it} from "node:test";

import {createAgyWriterStore} from "../web/writer-store";
import type {AgyWriterRemoteClient} from "../web/writer-store";
import type {WriterSnapshot, WriterStreamEvent} from "../shared/contracts";

function makeSnapshot(partial?: Partial<WriterSnapshot>): WriterSnapshot {
    return {
        revision: 1,
        meta: {
            connected: false,
            connecting: false,
            projectRoot: "/tmp/book",
            activeSessionId: null,
            sessionTitle: null,
            turnStatus: "idle",
            lastError: null,
            currentModelId: null,
            availableModels: [],
            currentModeId: null,
            availableModes: [],
            currentThoughtLevel: null,
            thoughtLevelOptions: [],
            availableCommands: [],
            usage: null,
            sessions: [],
        },
        messages: [],
        pendingPermission: null,
        ...partial,
    };
}

function createFakeRemote(initial: WriterSnapshot) {
    let listener: ((ev: WriterStreamEvent) => void) | null = null;
    let subscribeCalls = 0;
    let current = initial;
    let nextCall = "ok" as "ok" | "fail";

    const remote: AgyWriterRemoteClient = {
        getState: async () => ({ok: true, value: current}),
        connect: async () => {
            current = {
                ...current,
                revision: current.revision + 1,
                meta: {...current.meta, connected: true, activeSessionId: "s-1"},
            };
            return {ok: true, value: current};
        },
        newSession: async () => ({ok: true, value: current}),
        loadSession: async () => ({ok: true, value: current}),
        refreshSessions: async () => ({ok: true, value: []}),
        renameSession: async ({title}) => {
            current = {
                ...current,
                revision: current.revision + 1,
                meta: {...current.meta, sessionTitle: title},
            };
            return {ok: true, value: current};
        },
        setSessionArchived: async () => ({ok: true, value: current}),
        stageImage: async ({fileName, mimeType}) => ({
            ok: true,
            value: {attachmentId: "img-1", fileName, mimeType, byteSize: 128},
        }),
        removeStagedImage: async () => ({ok: true, value: {removed: true}}),
        sendPrompt: async ({text}) => {
            if (nextCall === "fail") {
                return {ok: false, code: "busy", detail: {reason: "正在生成中"}};
            }
            return {ok: true, value: {messageId: `m-${text.length}`, sessionId: "s-1"}};
        },
        cancelQueuedMessage: async () => ({ok: true, value: current}),
        popQueuedMessage: async () => ({
            ok: true,
            value: {
                found: true,
                text: "取出的排队内容",
                attachedPaths: ["第1章.md"],
                imageAttachments: [
                    {
                        attachmentId: "img-1",
                        fileName: "ref.png",
                        mimeType: "image/png",
                        byteSize: 128,
                        thumbDataUrl: "data:image/jpeg;base64,thumb",
                    },
                ],
                snapshot: current,
            },
        }),
        cancelTurn: async () => ({ok: true, value: {cancelled: true}}),
        replyPermission: async () => ({ok: true, value: {accepted: true}}),
        setModel: async () => ({ok: true, value: current}),
        setMode: async () => ({ok: true, value: current}),
        setConfigOption: async ({value}) => {
            current = {
                ...current,
                revision: current.revision + 1,
                meta: {...current.meta, currentThoughtLevel: value},
            };
            return {ok: true, value: current};
        },
        listWorkspaceFiles: async () => ({ok: true, value: [{path: "第1章.md", title: "第1章", folder: "content"}]}),
        listProjectDirectories: async () => ({ok: true, value: [{path: "", title: "作品根目录", folder: "root"}]}),
        applyToChapter: async ({mode, targetPath, content}) => ({
            ok: true,
            value: {path: targetPath, mode, charsWritten: content.length},
        }),
        readFilePreview: async ({path}) => ({
            ok: true,
            value: {path, content: "# 预览内容", truncated: false, totalChars: 6},
        }),
        subscribe: async (cb) => {
            subscribeCalls += 1;
            await new Promise((r) => setTimeout(r, 10));
            listener = cb;
            return {
                ok: true,
                value: {
                    release() {
                        listener = null;
                    },
                },
            };
        },
    };

    return {
        remote,
        emit: (ev: WriterStreamEvent) => listener?.(ev),
        getSubscribeCalls: () => subscribeCalls,
        setFailNextPrompt: (v: boolean) => {
            nextCall = v ? "fail" : "ok";
        },
    };
}

describe("createAgyWriterStore", () => {
    it("connects lazily, streams deltas, renames sessions, previews files & loads draft", async () => {
        const fake = createFakeRemote(makeSnapshot());
        const store = createAgyWriterStore(fake.remote);

        // Deduplicate concurrent subscribe calls across ensureStarted + reconnect/newSession
        await Promise.all([store.ensureStarted(), store.newSession()]);
        assert.equal(fake.getSubscribeCalls(), 1);
        assert.equal(store.synced.value, true);
        assert.equal(store.meta.value.connected, true);
        assert.equal(store.meta.value.activeSessionId, "s-1");

        const renamed = await store.renameSession("s-1", "大纲讨论");
        assert.equal(renamed, true);
        assert.equal(store.meta.value.sessionTitle, "大纲讨论");

        await store.setConfigOption("thought_level", "medium");
        assert.equal(store.meta.value.currentThoughtLevel, "medium");

        const preview = await store.readFilePreview("第1章.md");
        assert.equal(preview?.content, "# 预览内容");

        fake.emit({
            kind: "message_upsert",
            revision: 10,
            message: {
                id: "m-1",
                role: "assistant",
                text: "起头",
                thoughts: "",
                toolCalls: [],
                streaming: true,
                stopReason: null,
                createdAt: 1,
            },
        });
        fake.emit({
            kind: "text_delta",
            revision: 11,
            messageId: "m-1",
            channel: "text",
            delta: "续写",
        });
        // stale revision ignored
        fake.emit({
            kind: "text_delta",
            revision: 2,
            messageId: "m-1",
            channel: "text",
            delta: "STALE",
        });

        assert.equal(store.messages.value.length, 1);
        assert.equal(store.messages.value[0].text, "起头续写");

        store.loadIntoDraft("请继续", ["第1章.md"]);
        fake.setFailNextPrompt(true);
        await store.sendPrompt();
        assert.equal(store.problem.value, "正在生成中");
        assert.equal(store.draftText.value, "请继续");
        assert.deepEqual(store.attachedPaths.value, ["第1章.md"]);

        fake.setFailNextPrompt(false);
        await store.sendPrompt();
        assert.equal(store.problem.value, null);
        assert.equal(store.draftText.value, "");
        assert.deepEqual(store.attachedPaths.value, []);

        // Dismissing backend meta.lastError works and re-surfaces when a new error occurs
        fake.emit({
            kind: "meta",
            revision: 20,
            meta: {...store.meta.value, lastError: "后端连接异常"},
        });
        assert.equal(store.activeProblem.value, "后端连接异常");
        store.clearProblem();
        assert.equal(store.activeProblem.value, null);

        fake.emit({
            kind: "meta",
            revision: 21,
            meta: {...store.meta.value, lastError: "新的错误"},
        });
        assert.equal(store.activeProblem.value, "新的错误");

        // Popping queued message restores image attachments into stagedImages
        const poppedOk = await store.popQueuedMessage("q-1");
        assert.equal(poppedOk, true);
        assert.equal(store.draftText.value, "取出的排队内容");
        assert.equal(store.stagedImages.value.length, 1);
        assert.equal(store.stagedImages.value[0].attachmentId, "img-1");

        store.dispose();
    });
});
