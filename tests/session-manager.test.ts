import assert from "node:assert/strict";
import {resolve} from "node:path";
import {describe, it} from "node:test";

import {AcpClient, buildAcpSpawnSpec, resolveAgyBinary} from "../backend/acp-client";
import type {AcpTransport} from "../backend/acp-client";
import {sanitizeProjectRelativePath} from "../backend/plugin";
import {
    AgySessionManager,
    computeLineDiffStats,
    extractToolDiffs,
    isSameProjectRoot,
    normalizeCwdPath,
    toDisplayPath,
} from "../backend/session-manager";
import type {BookAgentRecord, WriterStreamEvent} from "../shared/contracts";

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
            for (const fn of closeListeners) fn("closed-by-caller");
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

    return {transport, written, pushIncoming, isClosed: () => closed};
}

function defaultHandlers() {
    return {
        onNotification: () => {},
        onRequest: () => {},
        onDisconnect: () => {},
    };
}

describe("normalizeCwdPath & sanitizeProjectRelativePath", () => {
    it("decodes URL-encoded UTF-8 segments and compares Windows paths case-insensitively", () => {
        const expectedPosixBook1 =
            process.platform === "win32"
                ? resolve("/workspace/小说/book1").replace(/\\/g, "/").toLowerCase()
                : "/workspace/小说/book1";
        assert.equal(normalizeCwdPath("/workspace/%E5%B0%8F%E8%AF%B4/book1"), expectedPosixBook1);
        assert.equal(normalizeCwdPath("/workspace/小说/book1/"), expectedPosixBook1);
        assert.equal(normalizeCwdPath("C:\\Users\\%E5%B0%8F%E8%AF%B4\\Book1\\"), "c:/users/小说/book1");
        assert.equal(isSameProjectRoot("C:\\Users\\Author\\Book\\", "c:/Users/Author/Book"), true);
        assert.equal(isSameProjectRoot("file:///C:/Users/Author/Book", "\\\\?\\C:\\Users\\Author\\Book\\"), true);
        assert.equal(isSameProjectRoot("/C:/Users/Author/Book", "C:\\Users\\Author\\sub\\..\\Book"), true);
        assert.equal(isSameProjectRoot("/workspace/100%20real/book", "/workspace/100%20real/book"), true);
        assert.equal(
            toDisplayPath("C:\\Users\\Author\\Book\\a\\..\\chapters\\ch01.md", "c:\\Users\\Author\\Book"),
            "chapters/ch01.md",
        );
    });

    it("resolves Windows agy binary safely without matching extensionless POSIX scripts and quotes cmd.exe paths", () => {
        const existing = new Set([
            "C:\\Users\\Alice\\.local\\bin\\agy",
            "C:\\Program Files\\Antigravity\\bin\\agy.cmd",
        ]);
        const winPath = resolveAgyBinary("agy", {
            platform: "win32",
            homeDir: "C:\\Users\\Alice",
            env: {Path: '"C:\\Program Files\\Antigravity\\bin";C:\\Windows\\System32'},
            fileExists: (p) => existing.has(p.replace(/\//g, "\\")),
        });
        assert.equal(winPath.replace(/\//g, "\\"), "C:\\Program Files\\Antigravity\\bin\\agy.cmd");

        // Strip surrounding quotes copied from Windows Explorer
        assert.equal(
            resolveAgyBinary('"C:\\Tools\\agy.exe"', {platform: "win32", fileExists: () => true}),
            "C:\\Tools\\agy.exe",
        );

        const spec = buildAcpSpawnSpec("C:\\Users\\John & Jane\\npm\\agy.cmd", "win32", "C:\\Windows\\System32\\cmd.exe");
        assert.equal(spec.windowsVerbatimArguments, true);
        assert.equal(spec.command, "C:\\Windows\\System32\\cmd.exe");
        assert.deepEqual(spec.args, ["/d", "/s", "/c", '""C:\\Users\\John & Jane\\npm\\agy.cmd" acp --stdio"']);
    });

    it("rejects traversal, drive prefixes, and case-insensitive reserved segments", () => {
        assert.equal(sanitizeProjectRelativePath("project://chapters/第1章.md"), "chapters/第1章.md");
        assert.equal(sanitizeProjectRelativePath("./outline.md"), "outline.md");
        assert.equal(sanitizeProjectRelativePath("../etc/passwd"), null);
        assert.equal(sanitizeProjectRelativePath("chapters/../../secret.md"), null);
        assert.equal(sanitizeProjectRelativePath(".git/config"), null);
        assert.equal(sanitizeProjectRelativePath(".GIT/config"), null);
        assert.equal(sanitizeProjectRelativePath(".nbook/storage.sqlite"), null);
        assert.equal(sanitizeProjectRelativePath(".NBOOK/storage.sqlite"), null);
        assert.equal(sanitizeProjectRelativePath("C:\\Users\\book\\ch1.md"), null);
        assert.equal(sanitizeProjectRelativePath(""), null);
    });
});

describe("diff extraction & stats", () => {
    it("computes added/removed line stats and extracts ACP diff blocks & rawInput fallback", () => {
        assert.deepEqual(computeLineDiffStats("a\nb\nc", "a\nb2\nc\nd"), {addedLines: 2, removedLines: 1});
        assert.deepEqual(computeLineDiffStats("", "line1\nline2"), {addedLines: 2, removedLines: 0});

        const fromContent = extractToolDiffs(
            [{type: "diff", path: "/workspace/books/test-book/第1章.md", oldText: "旧段落", newText: "新段落\n补写"}],
            undefined,
            "edit_file",
            "edit",
            "/workspace/books/test-book",
        );
        assert.equal(fromContent.length, 1);
        assert.equal(fromContent[0].path, "第1章.md");
        assert.equal(fromContent[0].addedLines, 2);
        assert.equal(fromContent[0].removedLines, 1);

        const fromRaw = extractToolDiffs(
            undefined,
            {Path: "/workspace/books/test-book/大纲.md", Target: "旧大纲", Replacement: "新大纲"},
            "edit_file",
            "edit",
            "/workspace/books/test-book",
        );
        assert.equal(fromRaw.length, 1);
        assert.equal(fromRaw[0].path, "大纲.md");
    });
});

describe("AcpClient", () => {
    it("correlates out-of-order responses and incoming permission requests", async () => {
        const fake = createFakeTransport();
        const requests: Array<{id: string | number; method: string}> = [];
        const client = new AcpClient(fake.transport, {
            ...defaultHandlers(),
            onRequest: (req) => requests.push({id: req.id, method: req.method}),
        });

        const p1 = client.request("initialize", {});
        const p2 = client.request("session/list", {});

        assert.equal(fake.written.length, 2);
        const id1 = fake.written[0].id as number;
        const id2 = fake.written[1].id as number;

        fake.pushIncoming({jsonrpc: "2.0", id: "srv-1", method: "session/request_permission", params: {}});
        assert.deepEqual(requests, [{id: "srv-1", method: "session/request_permission"}]);

        fake.pushIncoming({jsonrpc: "2.0", id: id2, result: {sessions: []}});
        fake.pushIncoming({jsonrpc: "2.0", id: id1, result: {protocolVersion: 1}});

        assert.deepEqual(await p2, {sessions: []});
        assert.deepEqual(await p1, {protocolVersion: 1});

        client.respond("srv-1", {outcome: {outcome: "selected", optionId: "allow"}});
        assert.deepEqual(fake.written[2], {
            jsonrpc: "2.0",
            id: "srv-1",
            result: {outcome: {outcome: "selected", optionId: "allow"}},
        });
    });

    it("rejects pending calls if disconnected or timed out", async () => {
        const fake = createFakeTransport();
        let reasonSeen = "";
        const client = new AcpClient(fake.transport, {
            ...defaultHandlers(),
            onDisconnect: (r) => {
                reasonSeen = r;
            },
        });
        await assert.rejects(client.request("initialize", {}, 25), /超时/);

        const pending = client.request("session/prompt", {});
        fake.transport.close();
        await assert.rejects(pending, /closed-by-caller/);
        assert.equal(reasonSeen, "closed-by-caller");
    });
});

describe("AgySessionManager", () => {
    function setupManager(savedInitial: BookAgentRecord | null = null) {
        let fake = createFakeTransport();
        let saved: BookAgentRecord | null = savedInitial;
        const events: WriterStreamEvent[] = [];
        const attachedContent = new Map<string, string>([["第1章.md", "# 第一章\n正文内容"]]);

        const manager = new AgySessionManager({
            projectRoot: "/workspace/书籍/测试书",
            persistence: {
                read: async () => saved,
                save: async (next) => {
                    saved = next;
                },
            },
            getConfig: () => ({
                defaultModel: "gemini-4-hydrogen-high",
                defaultMode: "plan",
                systemPrompt: "小说助手规范",
                agyBinary: "agy",
            }),
            readWorkspaceFile: async (rel) => attachedContent.get(rel) ?? null,
            spawnTransport: () => {
                fake = createFakeTransport();
                return fake.transport;
            },
            emitEvent: (ev) => events.push(ev),
            logWarn: () => {},
        });

        const autoResponder = async () => {
            for (const msg of [...fake.written]) {
                const id = msg.id as number | undefined;
                const method = msg.method as string | undefined;
                if (id === undefined || !method || (msg as {__replied?: boolean}).__replied) continue;
                (msg as {__replied?: boolean}).__replied = true;

                if (method === "initialize") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {protocolVersion: 1}});
                } else if (method === "session/list") {
                    fake.pushIncoming({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            sessions: [
                                {
                                    sessionId: "other-book",
                                    cwd: "/tmp/unrelated",
                                    title: "Other Book",
                                    updatedAt: "2026-11-19T01:00:00Z",
                                },
                                {
                                    sessionId: "book-old",
                                    cwd: "/workspace/%E4%B9%A6%E7%B1%8D/%E6%B5%8B%E8%AF%95%E4%B9%A6",
                                    title: "旧章节讨论",
                                    updatedAt: "2026-11-19T02:00:00Z",
                                },
                            ],
                        },
                    });
                } else if (method === "session/new") {
                    fake.pushIncoming({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            sessionId: "book-new",
                            models: {
                                currentModelId: "gemini-4-neon-high",
                                availableModels: [
                                    {modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)"},
                                    {modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)"},
                                ],
                            },
                            modes: {
                                currentModeId: "default",
                                availableModes: [
                                    {id: "default", name: "Default"},
                                    {id: "plan", name: "Plan"},
                                ],
                            },
                            configOptions: [
                                {
                                    id: "thought_level",
                                    name: "Reasoning",
                                    category: "thought_level",
                                    type: "select",
                                    currentValue: "high",
                                    options: [
                                        {value: "low", name: "Low"},
                                        {value: "high", name: "High"},
                                    ],
                                },
                            ],
                        },
                    });
                } else if (method === "session/load") {
                    const p = msg.params as {sessionId: string};
                    if (p.sessionId === "missing-session") {
                        fake.pushIncoming({jsonrpc: "2.0", id, error: {code: -32602, message: "not found"}});
                    } else {
                        fake.pushIncoming({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: p.sessionId,
                                update: {
                                    sessionUpdate: "user_message_chunk",
                                    content: {
                                        type: "text",
                                        text: '<attached_file path="第1章.md">\n# 第一章\n</attached_file>\n\n之前的问题',
                                    },
                                },
                            },
                        });
                        fake.pushIncoming({
                            jsonrpc: "2.0",
                            method: "session/update",
                            params: {
                                sessionId: p.sessionId,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: {type: "text", text: "之前的回答"},
                                },
                            },
                        });
                        fake.pushIncoming({
                            jsonrpc: "2.0",
                            id,
                            result: {
                                sessionId: p.sessionId,
                                models: {
                                    currentModelId: "gemini-4-neon-high",
                                    availableModels: [{modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)"}],
                                },
                                modes: {
                                    currentModeId: "default",
                                    availableModes: [{id: "default", name: "Default"}],
                                },
                            },
                        });
                    }
                } else if (method === "session/set_model" || method === "session/set_mode") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {}});
                } else if (method === "session/set_config_option") {
                    const p = msg.params as {configId: string; value: string};
                    fake.pushIncoming({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            configOptions: [
                                {
                                    id: p.configId,
                                    name: "Reasoning",
                                    category: "thought_level",
                                    type: "select",
                                    currentValue: p.value,
                                    options: [
                                        {value: "low", name: "Low"},
                                        {value: "high", name: "High"},
                                    ],
                                },
                            ],
                        },
                    });
                }
            }
        };

        return {manager, events, getFake: () => fake, getSaved: () => saved, autoResponder};
    }

    it("streams chunks, structured diffs, permission diff, commands, rename & archive", async () => {
        const {manager, events, getFake, getSaved, autoResponder} = setupManager();

        const interval = setInterval(() => void autoResponder(), 5);
        try {
            const snap = await manager.connect();
            assert.equal(snap.meta.connected, true);
            assert.equal(snap.meta.activeSessionId, "book-new");
            assert.equal(snap.meta.currentModelId, "gemini-4-hydrogen-high");
            assert.equal(snap.meta.currentModeId, "plan");
            assert.equal(snap.meta.currentThoughtLevel, "high");
            assert.equal(snap.meta.thoughtLevelOptions?.length, 2);

            await manager.setConfigOption("thought_level", "low");
            assert.equal(manager.getSnapshot().meta.currentThoughtLevel, "low");

            // Rename locks title against subsequent session_info_update
            await manager.renameSession("book-new", "第一卷润色");
            assert.equal(manager.getSnapshot().meta.sessionTitle, "第一卷润色");
            getFake().pushIncoming({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                    sessionId: "book-new",
                    update: {sessionUpdate: "session_info_update", title: "自动生成标题"},
                },
            });
            assert.equal(manager.getSnapshot().meta.sessionTitle, "第一卷润色");

            // Archive old session
            await manager.setSessionArchived("book-old", true);
            assert.equal(manager.getSnapshot().meta.sessions.find((s) => s.sessionId === "book-old")?.archived, true);
            assert.ok(getSaved()?.hiddenSessionIds?.includes("book-old"));

            // Receive available_commands_update
            getFake().pushIncoming({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                    sessionId: "book-new",
                    update: {
                        sessionUpdate: "available_commands_update",
                        availableCommands: [{name: "/compact", description: "Compact context"}],
                    },
                },
            });
            assert.equal(manager.getSnapshot().meta.availableCommands?.[0]?.name, "compact");

            const promptRes = await manager.sendPrompt("请帮我润色", ["第1章.md"]);
            assert.equal(promptRes.sessionId, "book-new");

            const afterSend = manager.getSnapshot();
            assert.equal(afterSend.messages[0].text, "请帮我润色");
            assert.deepEqual(afterSend.messages[0].attachedPaths, ["第1章.md"]);
            assert.equal(afterSend.messages[1].modelLabel, "Gemini 4 Hydrogen (High)");

            const promptMsg = getFake().written.find((m) => m.method === "session/prompt")!;
            const promptText = ((promptMsg.params as {prompt: Array<{text: string}>}).prompt)[0].text;
            assert.match(promptText, /<attached_file path="第1章.md">/);

            getFake().pushIncoming({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                    sessionId: "book-new",
                    update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "tc-1",
                        name: "edit_file",
                        title: "写入第一章",
                        kind: "edit",
                        status: "in_progress",
                        locations: [{path: "/workspace/书籍/测试书/第1章.md"}],
                        content: [{type: "diff", path: "/workspace/书籍/测试书/第1章.md", oldText: "旧句", newText: "新句\n再补"}],
                    },
                },
            });
            getFake().pushIncoming({
                jsonrpc: "2.0",
                id: "perm-99",
                method: "session/request_permission",
                params: {
                    sessionId: "book-new",
                    toolCall: {
                        toolCallId: "tc-1",
                        name: "edit_file",
                        title: "写入第一章",
                        kind: "edit",
                        rawInput: {Path: "/workspace/书籍/测试书/第1章.md", Target: "旧句", Replacement: "新句"},
                    },
                    options: [
                        {optionId: "allow", name: "Allow", kind: "allow_once"},
                        {optionId: "deny", name: "Deny", kind: "reject_once"},
                    ],
                },
            });

            const mid = manager.getSnapshot();
            assert.equal(mid.meta.turnStatus, "waiting_permission");
            assert.equal(mid.pendingPermission?.diff?.path, "第1章.md");
            assert.equal(mid.messages[1].toolCalls[0].diffs?.[0]?.addedLines, 2);

            await manager.replyPermission(mid.pendingPermission!.requestId, "allow");
            getFake().pushIncoming({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                    sessionId: "book-new",
                    update: {sessionUpdate: "agent_message_chunk", content: {type: "text", text: "润色完成。"}},
                },
            });
            getFake().pushIncoming({
                jsonrpc: "2.0",
                id: promptMsg.id,
                result: {stopReason: "end_turn"},
            });

            await new Promise((r) => setTimeout(r, 20));
            const finalSnap = manager.getSnapshot();
            assert.equal(finalSnap.meta.turnStatus, "idle");
            assert.equal(finalSnap.messages[1].text, "润色完成。");
            assert.ok(finalSnap.messages[1].durationMs !== undefined);
            assert.ok(events.some((e) => e.kind === "text_delta"));
        } finally {
            clearInterval(interval);
            manager.dispose();
        }
    });

    it("restores saved session with clean attachedPaths replay and skips archived session on startup", async () => {
        const {manager, autoResponder} = setupManager({
            activeSessionId: "book-old",
            preferredModelId: null,
            preferredModeId: null,
        });
        const interval = setInterval(() => void autoResponder(), 5);
        try {
            const snap = await manager.connect();
            assert.equal(snap.meta.activeSessionId, "book-old");
            assert.equal(snap.messages.length, 2);
            assert.equal(snap.messages[0].text, "之前的问题");
            assert.deepEqual(snap.messages[0].attachedPaths, ["第1章.md"]);
            assert.equal(snap.messages[1].text, "之前的回答");
        } finally {
            clearInterval(interval);
            manager.dispose();
        }

        // Archived activeSessionId should start fresh instead of auto-resuming archived session
        const archivedSetup = setupManager({
            activeSessionId: "book-old",
            preferredModelId: null,
            preferredModeId: null,
            hiddenSessionIds: ["book-old"],
        });
        const interval2 = setInterval(() => void archivedSetup.autoResponder(), 5);
        try {
            const snap2 = await archivedSetup.manager.connect();
            assert.equal(snap2.meta.activeSessionId, "book-new");
        } finally {
            clearInterval(interval2);
            archivedSetup.manager.dispose();
        }
    });

    it("does not deadlock if ACP disconnects mid-connect, cancels active turn on session switch, and refreshes rulesLoaded", async () => {
        // 1. Mid-connect disconnect must reject promptly (no self-deadlock on #connectPromise)
        let crashFake = createFakeTransport();
        const crashManager = new AgySessionManager({
            projectRoot: "/workspace/书籍/测试书",
            persistence: {
                read: async () => ({activeSessionId: "book-old", preferredModelId: null, preferredModeId: null}),
                save: async () => {},
            },
            getConfig: () => ({defaultModel: "", defaultMode: "default", systemPrompt: "", agyBinary: "agy"}),
            readWorkspaceFile: async () => null,
            spawnTransport: () => {
                crashFake = createFakeTransport();
                return crashFake.transport;
            },
            emitEvent: () => {},
            logWarn: () => {},
        });

        const crashTimer = setInterval(() => {
            for (const msg of [...crashFake.written]) {
                const id = msg.id as number | undefined;
                const method = msg.method as string | undefined;
                if (id === undefined || !method || (msg as {__replied?: boolean}).__replied) continue;
                (msg as {__replied?: boolean}).__replied = true;
                if (method === "initialize") {
                    crashFake.pushIncoming({jsonrpc: "2.0", id, result: {protocolVersion: 1}});
                } else if (method === "session/list") {
                    crashFake.pushIncoming({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            sessions: [{sessionId: "book-old", cwd: "/workspace/书籍/测试书", title: "Old"}],
                        },
                    });
                } else if (method === "session/load") {
                    // Simulate subprocess crash right during session/load
                    crashFake.transport.close();
                }
            }
        }, 5);

        try {
            await assert.rejects(crashManager.connect(), /已断开|closed/);
        } finally {
            clearInterval(crashTimer);
            crashManager.dispose();
        }

        // 2. Switching session while waiting permission cancels pending permission & refreshes rulesLoaded
        let fake = createFakeTransport();
        const mgr = new AgySessionManager({
            projectRoot: "/workspace/书籍/测试书",
            persistence: {read: async () => null, save: async () => {}},
            getConfig: () => ({defaultModel: "", defaultMode: "default", systemPrompt: "", agyBinary: "agy"}),
            readWorkspaceFile: async () => "正文含 </attached_file> 标签",
            detectRulesLoaded: async () => ({userRules: true, bookRules: true}),
            spawnTransport: () => {
                fake = createFakeTransport();
                return fake.transport;
            },
            emitEvent: () => {},
            logWarn: () => {},
        });

        const timer = setInterval(() => {
            for (const msg of [...fake.written]) {
                const id = msg.id as number | undefined;
                const method = msg.method as string | undefined;
                if (id === undefined || !method || (msg as {__replied?: boolean}).__replied) continue;
                if (method === "session/prompt") continue; // keep running
                (msg as {__replied?: boolean}).__replied = true;
                if (method === "initialize") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {protocolVersion: 1}});
                } else if (method === "session/list") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {sessions: []}});
                } else if (method === "session/new") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {sessionId: "s-run"}});
                } else if (method === "session/load") {
                    fake.pushIncoming({jsonrpc: "2.0", id, result: {sessionId: "s-loaded"}});
                }
            }
        }, 5);

        try {
            await mgr.connect();
            await mgr.sendPrompt("请看附件", ["ch1.md"]);

            // Verify </attached_file> inside file content is escaped so prompt boundary stays intact
            const promptReq = fake.written.find((m) => m.method === "session/prompt")!;
            const promptText = ((promptReq.params as {prompt: Array<{text: string}>}).prompt)[0].text;
            assert.equal((promptText.match(/<\/attached_file>/g) ?? []).length, 1);

            // Trigger permission request then switch session while waiting
            fake.pushIncoming({
                jsonrpc: "2.0",
                id: "perm-switch",
                method: "session/request_permission",
                params: {
                    sessionId: "s-run",
                    toolCall: {toolCallId: "tc-1", name: "edit_file", kind: "edit"},
                    options: [{optionId: "allow", name: "Allow", kind: "allow_once"}],
                },
            });
            assert.equal(mgr.getSnapshot().meta.turnStatus, "waiting_permission");

            const loadedSnap = await mgr.loadSession("s-loaded");
            assert.equal(loadedSnap.meta.activeSessionId, "s-loaded");
            assert.deepEqual(loadedSnap.meta.rulesLoaded, {userRules: true, bookRules: true});
            // Confirm cancelled response & session/cancel notification were sent for old turn
            assert.ok(
                fake.written.some(
                    (m) =>
                        m.id === "perm-switch" &&
                        ((m.result as {outcome?: {outcome?: string}})?.outcome?.outcome === "cancelled"),
                ),
            );
            assert.ok(fake.written.some((m) => m.method === "session/cancel"));
        } finally {
            clearInterval(timer);
            mgr.dispose();
        }
    });

    it("ignores delayed disconnect from old client on reconnect, supersedes hung connect, queues concurrent permissions, and prevents concurrent sendPrompt races", async () => {
        // 1. Delayed close on old transport must not tear down the newly connected client
        const transports: Array<{
            transport: AcpTransport;
            written: Array<Record<string, unknown>>;
            pushIncoming: (msg: unknown) => void;
            triggerAsyncClose: (reason: string) => void;
        }> = [];

        const makeDelayedTransport = () => {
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
                    // Simulate real OS subprocess: close does NOT fire synchronously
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
            const entry = {
                transport,
                written,
                pushIncoming: (msg: unknown) => {
                    const line = JSON.stringify(msg);
                    for (const fn of lineListeners) fn(line);
                },
                triggerAsyncClose: (reason: string) => {
                    if (closed) return;
                    closed = true;
                    for (const fn of closeListeners) fn(reason);
                },
            };
            transports.push(entry);
            return entry;
        };

        let hangFirstInit = true;
        let releaseRead: (() => void) | null = null;
        const mgr = new AgySessionManager({
            projectRoot: "/workspace/书籍/测试书",
            persistence: {read: async () => null, save: async () => {}},
            getConfig: () => ({defaultModel: "", defaultMode: "default", systemPrompt: "", agyBinary: "agy"}),
            readWorkspaceFile: async () =>
                new Promise<string>((resolve) => {
                    releaseRead = () => resolve("附件正文");
                }),
            spawnTransport: () => makeDelayedTransport().transport,
            emitEvent: () => {},
            logWarn: () => {},
        });

        const timer = setInterval(() => {
            for (let idx = 0; idx < transports.length; idx += 1) {
                const t = transports[idx];
                if (idx === 0 && hangFirstInit) continue; // keep first connect hung
                for (const msg of [...t.written]) {
                    const id = msg.id as number | undefined;
                    const method = msg.method as string | undefined;
                    if (id === undefined || !method || (msg as {__replied?: boolean}).__replied) continue;
                    if (method === "session/prompt") continue;
                    (msg as {__replied?: boolean}).__replied = true;
                    if (method === "initialize") {
                        t.pushIncoming({jsonrpc: "2.0", id, result: {protocolVersion: 1}});
                    } else if (method === "session/list") {
                        t.pushIncoming({jsonrpc: "2.0", id, result: {sessions: []}});
                    } else if (method === "session/new") {
                        t.pushIncoming({jsonrpc: "2.0", id, result: {sessionId: `s-${String(idx)}`}});
                    }
                }
            }
        }, 5);

        try {
            // Start hung connect(false), then supersede with connect(true)
            const hungAttempt = mgr.connect(false);
            const hungRejected = assert.rejects(hungAttempt, /closed/);
            await new Promise((r) => setTimeout(r, 20));
            const recovered = await mgr.connect(true);
            await hungRejected;
            assert.equal(recovered.meta.connected, true);
            assert.equal(recovered.meta.activeSessionId, "s-1");

            // Now fire delayed exit from old transport 0: must NOT disrupt active client 1!
            transports[0].triggerAsyncClose("exit code=null signal=SIGTERM");
            assert.equal(mgr.getSnapshot().meta.connected, true);
            assert.equal(mgr.getSnapshot().meta.lastError, null);

            // Concurrent sendPrompt while first call is awaiting readWorkspaceFile must be rejected as BUSY
            const firstSend = mgr.sendPrompt("第一条", ["ch1.md"]);
            await new Promise((r) => setTimeout(r, 10));
            await assert.rejects(mgr.sendPrompt("第二条"), /BUSY/);
            releaseRead!();
            await firstSend;

            // Concurrent permission requests must be queued rather than overwriting each other
            transports[1].pushIncoming({
                jsonrpc: "2.0",
                id: "perm-1",
                method: "session/request_permission",
                params: {
                    sessionId: "s-1",
                    toolCall: {toolCallId: "tc-1", name: "edit_file", kind: "edit"},
                    options: [{optionId: "allow", name: "Allow", kind: "allow_once"}],
                },
            });
            transports[1].pushIncoming({
                jsonrpc: "2.0",
                id: "perm-2",
                method: "session/request_permission",
                params: {
                    sessionId: "s-1",
                    toolCall: {toolCallId: "tc-2", name: "edit_file", kind: "edit"},
                    options: [{optionId: "allow", name: "Allow", kind: "allow_once"}],
                },
            });

            const snap1 = mgr.getSnapshot();
            assert.equal(snap1.pendingPermission?.toolCallId, "tc-1");
            await mgr.replyPermission(snap1.pendingPermission!.requestId, "allow");

            const snap2 = mgr.getSnapshot();
            assert.equal(snap2.meta.turnStatus, "waiting_permission");
            assert.equal(snap2.pendingPermission?.toolCallId, "tc-2");
            await mgr.replyPermission(snap2.pendingPermission!.requestId, "allow");

            const snap3 = mgr.getSnapshot();
            assert.equal(snap3.pendingPermission, null);
            assert.equal(snap3.meta.turnStatus, "running");
            assert.ok(transports[1].written.some((m) => m.id === "perm-1"));
            assert.ok(transports[1].written.some((m) => m.id === "perm-2"));
        } finally {
            hangFirstInit = false;
            clearInterval(timer);
            mgr.dispose();
        }
    });
});
