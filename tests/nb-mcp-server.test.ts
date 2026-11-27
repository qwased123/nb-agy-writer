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
import {buildWritingSystemPrompt} from "../backend/prompt-builder";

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
        });

        assert.deepEqual(built.rulesLoaded, {userRules: true, bookRules: true});
        assert.match(built.prompt, /<user_rules source="user:\/\/AGENTS\.md">/);
        assert.match(built.prompt, /全书保持克制冷峻叙事/);
        assert.match(built.prompt, /<book_rules source="project:\/\/AGENTS\.md">/);
        assert.match(built.prompt, /主角名叫林渊/);
        assert.match(built.prompt, /<neurobook_tools>/);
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
});
