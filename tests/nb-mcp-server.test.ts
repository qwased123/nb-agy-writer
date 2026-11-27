import assert from "node:assert/strict";
import {existsSync} from "node:fs";
import {describe, it} from "node:test";

import type {WorkspaceFiles} from "@notnotype/nb-plugin-sdk/files";

import {
    applyContentToChapter,
    handleMcpRpcMessage,
    NB_MCP_TOOLS,
    startNeuroBookMcpBridge,
} from "../backend/nb-mcp-server";
import {NB_CANON_TOOLS, NB_PLOT_TOOLS} from "../backend/nb-world-tools";
import {buildWritingSystemPrompt} from "../backend/prompt-builder";
import type {WorldBridgeClient, WorldCallResult} from "../backend/world-bridge";

function createFakeWorkspaceFiles() {
    const fileContents = new Map<string, string>([
        ["user://AGENTS.md", "全书保持克制冷峻叙事。"],
        ["project://AGENTS.md", "主角名叫林渊，禁止改名。"],
        ["project://第1章.md", "# 第一章\n林渊推开木门，Hello world。"],
    ]);
    const calls: string[] = [];

    const okRes = <T,>(value: T) => Promise.resolve({ok: true as const, value});
    const failRes = (code: string, detail: string) =>
        Promise.resolve({ok: false as const, code, detail});

    const files = {
        read: async (addr: string) => {
            calls.push(`read:${addr}`);
            const text = fileContents.get(addr);
            if (text === undefined) return failRes("not-found", "missing");
            return okRes({bytes: new TextEncoder().encode(text), baseline: {hash: "h1"}});
        },
        readPath: async () => okRes({path: "/tmp/book", kind: "directory" as const}),
        list: async (addr: string) => {
            calls.push(`list:${addr}`);
            if (addr === "project://") {
                return okRes({
                    folder: "content" as const,
                    contentRoot: "",
                    entries: [
                        {name: "第1章.md", kind: "file" as const, title: "第一章", listed: true, body: true},
                        {name: "卷一", kind: "directory" as const, folder: "content" as const, title: "第一卷", listed: true},
                    ],
                });
            }
            return okRes({folder: "content" as const, contentRoot: "", entries: []});
        },
        write: async (addr: string, content: Uint8Array | string) => {
            calls.push(`write:${addr}`);
            const text = typeof content === "string" ? content : new TextDecoder().decode(content);
            fileContents.set(addr, text);
            return okRes({baseline: {hash: "h2"}});
        },
        update: async (addr: string, edit: (t: string) => string) => {
            calls.push(`update:${addr}`);
            const prev = fileContents.get(addr) ?? "";
            fileContents.set(addr, edit(prev));
            return okRes({baseline: {hash: "h3"}});
        },
        create: async (addr: string, kind: "file" | "directory") => {
            calls.push(`create:${kind}:${addr}`);
            if (kind === "file") fileContents.set(addr, "");
            return okRes({});
        },
        createContent: async (addr: string) => {
            calls.push(`createContent:${addr}`);
            return okRes({});
        },
        rename: async (addr: string, name: string) => {
            calls.push(`rename:${addr}:${name}`);
            return okRes({});
        },
        reorder: async (dir: string, names: ReadonlyArray<string>) => {
            calls.push(`reorder:${dir}:${names.join(",")}`);
            return okRes({});
        },
        display: async (addr: string, disp: {title?: string | null; icon?: string | null}) => {
            calls.push(`display:${addr}:${disp.title ?? ""}`);
            return okRes({});
        },
        include: async (addr: string) => {
            calls.push(`include:${addr}`);
            return okRes({});
        },
        drop: async (addr: string) => {
            calls.push(`drop:${addr}`);
            return okRes({});
        },
        move: async (items: ReadonlyArray<{source: string; target: string}>) => {
            calls.push(`move:${items.map((i) => `${i.source}->${i.target}`).join(";")}`);
            return okRes({items: items.map(() => ({status: "done" as const})), manifests: []});
        },
        group: async <T,>(info: {title: string}, run: (scoped: WorkspaceFiles) => Promise<T>) => {
            calls.push(`group:${info.title}`);
            return run(files as unknown as WorkspaceFiles);
        },
    } as unknown as WorkspaceFiles;

    return {files, fileContents, calls};
}

describe("prompt-builder", () => {
    it("injects user & book AGENTS.md rules, MCP guidance, and stickers slot", async () => {
        const {files} = createFakeWorkspaceFiles();
        const built = await buildWritingSystemPrompt({
            files,
            customSystemPrompt: "自定义提示",
            stickersPrompt: "<stickers>\n:cat/hi:\n</stickers>",
            mcpEnabled: true,
            worldToolsEnabled: true,
        });

        assert.deepEqual(built.rulesLoaded, {userRules: true, bookRules: true});
        assert.match(built.prompt, /<user_rules source="user:\/\/AGENTS\.md">/);
        assert.match(built.prompt, /全书保持克制冷峻叙事/);
        assert.match(built.prompt, /<book_rules source="project:\/\/AGENTS\.md">/);
        assert.match(built.prompt, /主角名叫林渊/);
        assert.match(built.prompt, /<neurobook_tools>/);
        assert.match(built.prompt, /<neurobook_world_tools>/);
        assert.match(built.prompt, /nb_canon_write/);
        assert.match(built.prompt, /:cat\/hi:/);
    });
});

describe("nb-mcp-server & applyContentToChapter", () => {
    it("handles server/discover fallback, lists 8 tools, executes tools with group, and blocks traversal", async () => {
        const {files, fileContents, calls} = createFakeWorkspaceFiles();

        const discover = await handleMcpRpcMessage(files, {jsonrpc: "2.0", id: 1, method: "server/discover"});
        assert.equal((discover?.error as {code: number}).code, -32601);

        const listRes = await handleMcpRpcMessage(files, {jsonrpc: "2.0", id: 2, method: "tools/list"});
        const listedTools = (listRes?.result as {tools: Array<{name: string; annotations?: {readOnlyHint?: boolean}}>}).tools;
        assert.equal(listedTools.length, NB_MCP_TOOLS.length);
        assert.equal(listedTools.find((t) => t.name === "nb_list_tree")?.annotations?.readOnlyHint, true);
        assert.equal(listedTools.find((t) => t.name === "nb_word_count")?.annotations?.readOnlyHint, true);

        const createRes = await handleMcpRpcMessage(files, {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
                name: "nb_create_chapter",
                arguments: {path: "第2章.md", title: "第二章 风起", icon: "i-lucide-book", content: "# 第二章\n夜雨骤降。"},
            },
        });
        assert.equal((createRes?.result as {isError?: boolean}).isError, undefined);
        assert.equal(fileContents.get("project://第2章.md"), "# 第二章\n夜雨骤降。");
        assert.equal(calls.filter((c) => c.startsWith("group:")).length, 1);
        assert.ok(calls.includes("create:file:project://第2章.md"));
        assert.ok(calls.includes("display:project://第2章.md:第二章 风起"));

        // Reject path traversal & reserved internal directories
        const badRes = await handleMcpRpcMessage(files, {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {name: "nb_create_chapter", arguments: {path: "../escape.md", content: "x"}},
        });
        assert.equal((badRes?.result as {isError?: boolean}).isError, true);

        const dotGitRes = await handleMcpRpcMessage(files, {
            jsonrpc: "2.0",
            id: 41,
            method: "tools/call",
            params: {name: "nb_create_chapter", arguments: {path: ".git/config", content: "x"}},
        });
        assert.equal((dotGitRes?.result as {isError?: boolean}).isError, true);

        // Word count & tree truncation metadata
        const treeRes = await handleMcpRpcMessage(files, {
            jsonrpc: "2.0",
            id: 42,
            method: "tools/call",
            params: {name: "nb_list_tree", arguments: {}},
        });
        const treeJson = JSON.parse(((treeRes?.result as {content: Array<{text: string}>}).content)[0].text);
        assert.equal(treeJson.truncated, false);

        // Word count
        const wcRes = await handleMcpRpcMessage(files, {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: {name: "nb_word_count", arguments: {path: "第1章.md"}},
        });
        const wcJson = JSON.parse(((wcRes?.result as {content: Array<{text: string}>}).content)[0].text);
        assert.equal(wcJson.cjkChars, 9);
        assert.equal(wcJson.latinWords, 2);

        // Append via applyContentToChapter
        const appended = await applyContentToChapter(files, {
            mode: "append",
            targetPath: "第1章.md",
            content: "补写一段。",
        });
        assert.equal(appended.mode, "append");
        assert.match(fileContents.get("project://第1章.md")!, /补写一段。$/);
    });

    it("enforces bearer auth on loopback HTTP server and cleans up bridge script on dispose", async () => {
        const {files} = createFakeWorkspaceFiles();
        const bridge = await startNeuroBookMcpBridge(files);
        const scriptPath = bridge.acpConfig.args[0];
        const token = bridge.acpConfig.env.find((e) => e.name === "NB_MCP_TOKEN")?.value ?? "";

        try {
            assert.ok(bridge.url.startsWith("http://127.0.0.1:"));
            assert.equal(existsSync(scriptPath), true);

            const unauth = await fetch(bridge.url, {
                method: "POST",
                headers: {"content-type": "application/json"},
                body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "ping"}),
            });
            assert.equal(unauth.status, 401);

            const authed = await fetch(bridge.url, {
                method: "POST",
                headers: {"content-type": "application/json", authorization: `Bearer ${token}`},
                body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/list"}),
            });
            assert.equal(authed.status, 200);
            const payload = (await authed.json()) as {result: {tools: unknown[]}};
            assert.equal(payload.result.tools.length, NB_MCP_TOOLS.length);
        } finally {
            bridge.dispose();
        }
        assert.equal(existsSync(scriptPath), false);
    });

    it("exposes and executes canon & plot MCP tools through WorldBridgeClient", async () => {
        const {files} = createFakeWorkspaceFiles();
        const canonCalls: Array<{method: string; params: Record<string, unknown>; isWrite: boolean}> = [];
        const plotCalls: Array<{method: string; params: Record<string, unknown>}> = [];

        const mockBridge: WorldBridgeClient = {
            canonAvailable: true,
            plotAvailable: true,
            async canonCall<T = unknown>(
                method: string,
                params: Record<string, unknown>,
                isWrite = false,
            ): Promise<WorldCallResult<T>> {
                canonCalls.push({method, params, isWrite});
                switch (method) {
                    case "chapters":
                        return {ok: true, value: {items: [{id: "ch1", index: 1, title: "第一章"}]} as T};
                    case "components":
                        return {
                            ok: true,
                            value: {
                                items: [
                                    {
                                        id: "nbook.canon.person",
                                        label: "人物",
                                        namespace: "character",
                                        fields: [
                                            {id: "性格", label: "性格", kind: "text"},
                                            {id: "状态", label: "状态", kind: "text"},
                                        ],
                                    },
                                    {
                                        id: "nbook.plot.foreshadow",
                                        label: "伏笔",
                                        namespace: "fs",
                                        fields: [
                                            {id: "种类", label: "种类", kind: "enum", options: ["setupPayoff", "mystery"]},
                                            {id: "重要程度", label: "重要程度", kind: "enum", options: ["main", "side", "minor"]},
                                        ],
                                    },
                                ],
                            } as T,
                        };
                    case "lines":
                        return {ok: true, value: {items: [{id: "main", name: "主线"}]} as T};
                    case "findEntries":
                        return {
                            ok: true,
                            value: {
                                version: 5,
                                inputDigest: "abcdef1234567890",
                                items: [{id: "e1", name: "林渊", kind: "人物", appeared: true}],
                            } as T,
                        };
                    case "entry":
                        return {
                            ok: true,
                            value: {
                                version: 5,
                                inputDigest: "abcdef1234567890",
                                view: {
                                    name: "林渊",
                                    summary: "主角",
                                    aliases: ["阿渊"],
                                    appeared: true,
                                    namespaces: {
                                        character: {
                                            fields: {
                                                性格: {value: "冷静"},
                                                状态: {value: "正常"},
                                            },
                                        },
                                    },
                                },
                                declarations: {
                                    character: [
                                        {id: "性格", label: "性格", kind: "text"},
                                        {id: "状态", label: "状态", kind: "text"},
                                    ],
                                },
                            } as T,
                        };
                    case "editEntries":
                        return {
                            ok: true,
                            value: {revision: "rev-6", version: 6, repeated: false} as T,
                        };
                    case "revision":
                        return {
                            ok: true,
                            value: {
                                revision: {
                                    idMap: {"tmp:fs1": "e2"},
                                    impact: {values: [], broken: [], pendingAdded: [], pendingResolved: []},
                                },
                            } as T,
                        };
                    default:
                        return {ok: false, failure: {code: "unknown-method", detail: method}};
                }
            },
            async plotCall<T = unknown>(
                method: string,
                params: Record<string, unknown>,
            ): Promise<WorldCallResult<T>> {
                plotCalls.push({method, params});
                return {ok: true, value: {version: 6, items: [{id: "e2", stage: "planted"}]} as T};
            },
        };

        const listRes = await handleMcpRpcMessage(files, {jsonrpc: "2.0", id: 10, method: "tools/list"}, mockBridge);
        const listedTools = (listRes?.result as {tools: Array<{name: string}>}).tools;
        assert.equal(listedTools.length, NB_MCP_TOOLS.length + NB_CANON_TOOLS.length + NB_PLOT_TOOLS.length);
        assert.ok(listedTools.some((t) => t.name === "nb_canon_write"));
        assert.ok(listedTools.some((t) => t.name === "nb_plot_query"));

        // Schema inspection
        const schemaRes = await handleMcpRpcMessage(
            files,
            {jsonrpc: "2.0", id: 11, method: "tools/call", params: {name: "nb_canon_schema", arguments: {}}},
            mockBridge,
        );
        const schemaText = (schemaRes?.result as {content: Array<{text: string}>}).content[0].text;
        assert.match(schemaText, /伏笔/);
        assert.match(schemaText, /第 1 章/);

        // Read entry and verify version stamp
        const readRes = await handleMcpRpcMessage(
            files,
            {jsonrpc: "2.0", id: 12, method: "tools/call", params: {name: "nb_canon_read", arguments: {entry: "林渊"}}},
            mockBridge,
        );
        const readText = (readRes?.result as {content: Array<{text: string}>}).content[0].text;
        assert.match(readText, /版本：5·abcdef123456/);
        assert.match(readText, /冷静/);

        // Create a plot foreshadow entry (no version needed for create-only batch)
        const createRes = await handleMcpRpcMessage(
            files,
            {
                jsonrpc: "2.0",
                id: 13,
                method: "tools/call",
                params: {
                    name: "nb_canon_write",
                    arguments: {
                        title: "新建青铜剑伏笔",
                        edits: [
                            {
                                op: "create",
                                key: "fs1",
                                name: "青铜剑上的裂纹",
                                kind: "伏笔",
                                components: ["伏笔"],
                                fields: {"伏笔.种类": "mystery", "伏笔.重要程度": "main"},
                                text: "第一章剑身暗现裂纹。",
                            },
                        ],
                    },
                },
            },
            mockBridge,
        );
        assert.equal((createRes?.result as {isError?: boolean}).isError, undefined);
        const createText = (createRes?.result as {content: Array<{text: string}>}).content[0].text;
        assert.match(createText, /已写入：修订 rev-6，版本 6/);
        assert.match(createText, /fs1 → e2/);

        const editCall = canonCalls.find((c) => c.method === "editEntries");
        assert.ok(editCall);
        assert.equal(editCall.isWrite, true);
        const sentInput = (editCall.params as {input: {ops: Array<{entry: {components: Array<{type: string; fields: Record<string, unknown>}>}}>}}).input;
        assert.equal(sentInput.ops[0].entry.components[0].type, "nbook.plot.foreshadow");
        assert.equal(sentInput.ops[0].entry.components[0].fields["种类"], "mystery");

        // Update existing entry with story intent & version stamp
        const storyRes = await handleMcpRpcMessage(
            files,
            {
                jsonrpc: "2.0",
                id: 14,
                method: "tools/call",
                params: {
                    name: "nb_canon_write",
                    arguments: {
                        title: "第一章林渊受伤",
                        version: "5·abcdef123456",
                        intent: "story",
                        at: {chapter: 1, edge: "end"},
                        edits: [{op: "set", entry: "林渊", field: "人物.状态", value: "左臂轻伤"}],
                    },
                },
            },
            mockBridge,
        );
        assert.equal((storyRes?.result as {isError?: boolean}).isError, undefined);

        // Plot ledger query
        const plotRes = await handleMcpRpcMessage(
            files,
            {jsonrpc: "2.0", id: 15, method: "tools/call", params: {name: "nb_plot_query", arguments: {kind: "ledger"}}},
            mockBridge,
        );
        assert.equal((plotRes?.result as {isError?: boolean}).isError, undefined);
        assert.equal(plotCalls[0].method, "ledger");
    });
});
