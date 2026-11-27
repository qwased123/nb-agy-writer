import {randomBytes, timingSafeEqual} from "node:crypto";
import {rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import type {IncomingMessage, Server, ServerResponse} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";

import type {WorkspaceFiles} from "@notnotype/nb-plugin-sdk/files";

import {plugin} from "../shared/contracts";
import type {ApplyChapterResult, WorkspaceDirEntry} from "../shared/contracts";
import type {AcpMcpServerConfig} from "./acp-client";
import {
    executeNeuroBookWorldTool,
    listWorldMcpTools,
    NB_WORLD_TOOL_NAMES,
} from "./nb-world-tools";
import type {McpToolDef} from "./nb-world-tools";
import type {WorldBridgeClient} from "./world-bridge";

const SKIP_DIRS = new Set([".nbook", ".git", "node_modules", ".staging", "dist"]);
const RESERVED_PATH_SEGMENTS = new Set([".nbook", ".git"]);
const COUNTABLE_EXTS = [".md", ".markdown", ".txt"];
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 500;
const MAX_WORD_COUNT_FILES = 2000;
const MAX_PROJECT_DIRS = 300;

const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const WIN_ILLEGAL_SEGMENT_CHARS_RE = /[<>:"|?*\x00-\x1f]/;
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function sanitizeProjectRelativePath(rawPath: string): string | null {
    let cleaned = rawPath.trim().replace(/^project:\/\//i, "").replace(/\\/g, "/");
    if (!cleaned || WIN_DRIVE_PREFIX_RE.test(cleaned)) return null;
    cleaned = cleaned.replace(/^\/+/, "").replace(/^\.\//, "");
    if (!cleaned || WIN_DRIVE_PREFIX_RE.test(cleaned) || /[\x00-\x1f]/.test(cleaned)) return null;
    const segments = cleaned.split("/");
    if (
        segments.some(
            (s) => s === "" || s === "." || s === ".." || RESERVED_PATH_SEGMENTS.has(s.toLowerCase()),
        )
    ) {
        return null;
    }
    return segments.join("/");
}

/**
 * Validates that every path segment is safe to create on Windows as well as POSIX filesystems.
 * Returns a human-readable reason when invalid, or null when portable.
 */
export function validatePortableRelativePath(relPath: string): string | null {
    for (const seg of relPath.split("/")) {
        if (WIN_ILLEGAL_SEGMENT_CHARS_RE.test(seg)) {
            return `路径段“${seg}”包含 Windows 非法字符 (< > : " | ? *)，请改用全角符号（如“：”“？”）或其它字符`;
        }
        if (/[ .]$/.test(seg)) {
            return `路径段“${seg}”不能以空格或句点结尾（Windows 文件系统不支持）`;
        }
        if (WIN_RESERVED_DEVICE_RE.test(seg)) {
            return `路径段“${seg}”是 Windows 系统保留名称，请更换名称`;
        }
    }
    return null;
}

export function sanitizeOptionalProjectDir(rawPath?: string): string | null {
    if (rawPath === undefined || rawPath.trim() === "" || rawPath.trim() === "." || rawPath.trim() === "/") {
        return "";
    }
    return sanitizeProjectRelativePath(rawPath);
}

function toProjectAddress(relPath: string): string {
    return relPath ? `project://${relPath}` : "project://";
}

function countTextStats(text: string): {cjkChars: number; latinWords: number; nonWhitespaceChars: number} {
    const cjkMatches = text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g);
    const latinMatches = text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
    const nonWs = text.replace(/\s+/g, "").length;
    return {
        cjkChars: cjkMatches ? cjkMatches.length : 0,
        latinWords: latinMatches ? latinMatches.length : 0,
        nonWhitespaceChars: nonWs,
    };
}

export async function listProjectDirectories(
    files: WorkspaceFiles,
    signal?: AbortSignal,
): Promise<WorkspaceDirEntry[]> {
    const results: WorkspaceDirEntry[] = [{path: "", title: "作品根目录", folder: "root"}];
    const queue: Array<{readonly prefix: string; readonly depth: number; readonly labelPrefix: string}> = [
        {prefix: "", depth: 0, labelPrefix: ""},
    ];

    while (queue.length > 0 && results.length < MAX_PROJECT_DIRS) {
        const current = queue.shift()!;
        const listed = await files.list(toProjectAddress(current.prefix), signal ? {signal} : undefined);
        if (!listed.ok || "kind" in listed.value) continue;

        for (const entry of listed.value.entries) {
            if (results.length >= MAX_PROJECT_DIRS) break;
            if (entry.kind !== "directory") continue;
            if (SKIP_DIRS.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) continue;

            const relPath = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
            const displayName = entry.title?.trim() || entry.name;
            const label = current.labelPrefix ? `${current.labelPrefix} / ${displayName}` : displayName;
            results.push({
                path: relPath,
                title: label,
                folder: entry.folder ?? "plain",
            });
            if (current.depth < 3) {
                queue.push({prefix: relPath, depth: current.depth + 1, labelPrefix: label});
            }
        }
    }

    return results;
}

export async function applyContentToChapter(
    files: WorkspaceFiles,
    input: {
        readonly mode: "create" | "overwrite" | "append";
        readonly targetPath: string;
        readonly title?: string;
        readonly icon?: string;
        readonly content: string;
        readonly asContentFolder?: boolean;
        readonly before?: string;
    },
    signal?: AbortSignal,
): Promise<ApplyChapterResult> {
    const normalized = sanitizeProjectRelativePath(input.targetPath);
    if (!normalized) {
        throw new Error("INVALID_PATH:无效的作品内目标路径");
    }
    const callOpts = signal ? {signal} : undefined;
    const addr = toProjectAddress(normalized);

    if (input.mode === "create") {
        const portableErr = validatePortableRelativePath(normalized);
        if (portableErr) {
            throw new Error(`INVALID_PATH:${portableErr}`);
        }
        const displayPatch: {title?: string; icon?: string} = {};
        if (input.title?.trim()) displayPatch.title = input.title.trim();
        if (input.icon?.trim()) displayPatch.icon = input.icon.trim();
        const hasDisplayPatch = displayPatch.title !== undefined || displayPatch.icon !== undefined;

        await files.group({title: `AGY 新建章节：${input.title?.trim() || normalized}`}, async (scoped) => {
            if (input.asContentFolder) {
                const created = await scoped.createContent(addr, callOpts);
                if (!created.ok) {
                    throw new Error(`WRITE_FAILED:${created.detail || created.code}`);
                }
                if (hasDisplayPatch) {
                    const disp = await scoped.display(addr, displayPatch, callOpts);
                    if (!disp.ok) {
                        throw new Error(`WRITE_FAILED:${disp.detail || disp.code}`);
                    }
                }
                if (input.content.trim()) {
                    // Find body file if created by createContent, otherwise write index.md inside
                    const listed = await scoped.list(addr, callOpts);
                    const bodyEntry =
                        listed.ok && !("kind" in listed.value)
                            ? listed.value.entries.find((e) => e.kind === "file" && (e.body || e.role === "body"))
                            : undefined;
                    const bodyAddr = bodyEntry ? `${addr}/${bodyEntry.name}` : `${addr}/index.md`;
                    const written = await scoped.write(bodyAddr, input.content, {
                        expect: "any",
                        ...(callOpts ?? {}),
                    });
                    if (!written.ok) {
                        throw new Error(`WRITE_FAILED:${written.detail || written.code}`);
                    }
                }
            } else {
                const created = await scoped.create(addr, "file", {
                    ...(callOpts ?? {}),
                    ...(input.before ? {before: input.before} : {}),
                });
                if (!created.ok) {
                    throw new Error(`WRITE_FAILED:${created.detail || created.code}`);
                }
                if (hasDisplayPatch) {
                    const disp = await scoped.display(addr, displayPatch, callOpts);
                    if (!disp.ok) {
                        throw new Error(`WRITE_FAILED:${disp.detail || disp.code}`);
                    }
                }
                if (input.content.length > 0) {
                    const written = await scoped.write(addr, input.content, {
                        expect: "any",
                        ...(callOpts ?? {}),
                    });
                    if (!written.ok) {
                        throw new Error(`WRITE_FAILED:${written.detail || written.code}`);
                    }
                }
            }
        });
        return {
            path: normalized,
            mode: "create",
            charsWritten: input.content.length,
        };
    }

    if (input.mode === "append") {
        await files.group({title: `AGY 追加章节：${normalized}`}, async (scoped) => {
            const updated = await scoped.update(
                addr,
                (prev) => {
                    if (!prev.trim()) return input.content;
                    const sep = prev.endsWith("\n\n") ? "" : prev.endsWith("\n") ? "\n" : "\n\n";
                    return `${prev}${sep}${input.content}`;
                },
                callOpts,
            );
            if (!updated.ok) {
                throw new Error(`WRITE_FAILED:${updated.detail || updated.code}`);
            }
        });
        return {
            path: normalized,
            mode: "append",
            charsWritten: input.content.length,
        };
    }

    // overwrite
    await files.group({title: `AGY 写入章节：${normalized}`}, async (scoped) => {
        const written = await scoped.write(addr, input.content, {
            expect: "any",
            ...(callOpts ?? {}),
        });
        if (!written.ok) {
            throw new Error(`WRITE_FAILED:${written.detail || written.code}`);
        }
    });
    return {
        path: normalized,
        mode: "overwrite",
        charsWritten: input.content.length,
    };
}

export const NB_MCP_TOOLS: ReadonlyArray<McpToolDef> = [
    {
        name: "nb_list_tree",
        description:
            "列出 NeuroBook 作品目录树（含目录类型 content/binder/plain、显示标题、是否已列入目录清单 listed、正文标记 body）。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "相对作品根目录的子路径，留空列全书根目录"},
                maxDepth: {type: "integer", minimum: 1, maximum: 5, description: "最大递归深度，默认 3"},
            },
            additionalProperties: false,
        },
    },
    {
        name: "nb_create_chapter",
        description:
            "按 NeuroBook 目录清单规范新建章节文件或内容文件夹，自动同步书架目录树，不产生未列入项。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "相对路径，例如 chapters/第03章.md 或 卷一/第03章"},
                title: {type: "string", description: "可选：在目录树中显示的标题"},
                icon: {type: "string", description: "可选：目录图标名称"},
                content: {type: "string", description: "可选：写入的初始正文 Markdown"},
                asContentFolder: {
                    type: "boolean",
                    description: "可选：设为 true 时创建 NeuroBook 内容文件夹（createContent）",
                },
                before: {type: "string", description: "可选（新建文件时生效）：插在同目录哪个已有项名称之前"},
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_rename_item",
        description: "规范重命名作品中的章节文件或文件夹，并同步更新 NeuroBook 目录清单。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "原相对路径"},
                newName: {type: "string", description: "新文件名或文件夹名（不含斜杠）"},
            },
            required: ["path", "newName"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_reorder_items",
        description: "调整作品内指定目录中子项的显示顺序，同步更新目录清单。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                directory: {type: "string", description: "目标目录相对路径，留空表示作品根目录"},
                names: {
                    type: "array",
                    items: {type: "string"},
                    description: "该目录下按期望顺序排列的条目名称列表",
                },
            },
            required: ["names"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_update_display",
        description: "更新作品内章节或目录在书架中的显示标题（title）与图标（icon）。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "目标相对路径"},
                title: {type: ["string", "null"], description: "新显示标题，传 null 清除自定义标题"},
                icon: {type: ["string", "null"], description: "新图标，传 null 清除"},
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_include_or_drop",
        description: "将磁盘已有但未列入目录树的文件纳入清单（include），或从目录清单移出（drop，不删文件）。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "目标相对路径"},
                action: {type: "string", enum: ["include", "drop"], description: "include 收录，drop 移出"},
                before: {type: "string", description: "action=include 时可选：插入到哪个条目之前"},
            },
            required: ["path", "action"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_move_items",
        description: "将作品内的一个或多个章节/文件夹规范移动到目标路径，同步更新目录清单。",
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
        inputSchema: {
            type: "object",
            properties: {
                items: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: {
                            source: {type: "string", description: "源相对路径"},
                            target: {type: "string", description: "目标相对路径"},
                            before: {type: ["string", "null"], description: "可选：插在目标目录某项之前"},
                        },
                        required: ["source", "target"],
                        additionalProperties: false,
                    },
                },
            },
            required: ["items"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_word_count",
        description: "统计整部作品或指定目录/章节的中文字数、英文词数与非空字符数。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                path: {type: "string", description: "相对路径（文件或目录），留空统计全书"},
            },
            additionalProperties: false,
        },
    },
];

export async function executeNeuroBookTool(
    files: WorkspaceFiles,
    name: string,
    rawArgs: unknown,
): Promise<{readonly content: Array<{readonly type: "text"; readonly text: string}>; readonly isError?: boolean}> {
    const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};

    const textOk = (payload: unknown) => ({
        content: [{type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2)}],
    });
    const textErr = (message: string) => ({
        content: [{type: "text" as const, text: message}],
        isError: true,
    });

    try {
        switch (name) {
            case "nb_list_tree": {
                const startDir = sanitizeOptionalProjectDir(typeof args.path === "string" ? args.path : undefined);
                if (startDir === null) return textErr("无效的目录路径");
                const maxDepth =
                    typeof args.maxDepth === "number" ? Math.min(5, Math.max(1, Math.floor(args.maxDepth))) : 3;

                interface TreeRow {
                    path: string;
                    kind: string;
                    folder?: string;
                    title?: string;
                    listed?: boolean;
                    body?: boolean;
                    role?: string;
                }
                const rows: TreeRow[] = [];
                let truncated = false;
                let rootListError: string | null = null;
                const walk = async (prefix: string, depth: number, isRootCall: boolean): Promise<void> => {
                    if (rows.length >= MAX_TREE_ENTRIES) {
                        truncated = true;
                        return;
                    }
                    const listed = await files.list(toProjectAddress(prefix));
                    if (!listed.ok) {
                        if (isRootCall && prefix) {
                            rootListError = `无法列出目录 ${prefix}: ${listed.detail || listed.code}`;
                        }
                        return;
                    }
                    if ("kind" in listed.value) {
                        if (isRootCall && prefix) {
                            rootListError = `目标路径 ${prefix} 是文件而非目录`;
                        }
                        return;
                    }
                    for (const entry of listed.value.entries) {
                        if (rows.length >= MAX_TREE_ENTRIES) {
                            truncated = true;
                            break;
                        }
                        if (
                            SKIP_DIRS.has(entry.name.toLowerCase()) ||
                            (entry.kind === "directory" && entry.name.startsWith("."))
                        ) {
                            continue;
                        }
                        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                        rows.push({
                            path: rel,
                            kind: entry.kind,
                            ...(entry.folder ? {folder: entry.folder} : {}),
                            ...(entry.title ? {title: entry.title} : {}),
                            ...(entry.listed !== undefined ? {listed: entry.listed} : {}),
                            ...(entry.body !== undefined ? {body: entry.body} : {}),
                            ...(entry.role ? {role: entry.role} : {}),
                        });
                        if (entry.kind === "directory" && depth < maxDepth) {
                            await walk(rel, depth + 1, false);
                        }
                    }
                };
                await walk(startDir, 1, true);
                if (rootListError) return textErr(rootListError);
                return textOk({root: startDir || ".", count: rows.length, truncated, entries: rows});
            }

            case "nb_create_chapter": {
                const rawPath = typeof args.path === "string" ? args.path : "";
                const path = sanitizeProjectRelativePath(rawPath);
                if (!path) return textErr("无效的章节路径");
                const title = typeof args.title === "string" ? args.title.trim() : undefined;
                const icon = typeof args.icon === "string" ? args.icon.trim() : undefined;
                const content = typeof args.content === "string" ? args.content : "";
                const asContentFolder = args.asContentFolder === true;
                const before = typeof args.before === "string" && args.before.trim() ? args.before.trim() : undefined;

                const result = await applyContentToChapter(files, {
                    mode: "create",
                    targetPath: path,
                    title,
                    icon,
                    content,
                    asContentFolder,
                    before,
                });
                return textOk({ok: true, ...result});
            }

            case "nb_rename_item": {
                const path = sanitizeProjectRelativePath(typeof args.path === "string" ? args.path : "");
                const newName = typeof args.newName === "string" ? args.newName.trim() : "";
                if (!path) return textErr("无效的原路径");
                if (!newName || newName.includes("/") || newName.includes("\\") || newName === "." || newName === "..") {
                    return textErr("新名称不合法（不能包含路径分隔符）");
                }
                if (RESERVED_PATH_SEGMENTS.has(newName.toLowerCase())) {
                    return textErr("不能重命名为内部保留目录名");
                }
                const portableErr = validatePortableRelativePath(newName);
                if (portableErr) return textErr(portableErr);
                const res = await files.group({title: `AGY 重命名：${path} → ${newName}`}, (scoped) =>
                    scoped.rename(toProjectAddress(path), newName),
                );
                if (!res.ok) return textErr(`重命名失败: ${res.detail || res.code}`);
                return textOk({ok: true, path, newName});
            }

            case "nb_reorder_items": {
                const dir = sanitizeOptionalProjectDir(typeof args.directory === "string" ? args.directory : undefined);
                if (dir === null) return textErr("无效的目标目录");
                if (!Array.isArray(args.names) || !args.names.every((n) => typeof n === "string" && n.trim())) {
                    return textErr("names 必须是非空字符串数组");
                }
                const names = (args.names as string[]).map((n) => n.trim());
                const res = await files.group({title: `AGY 调整目录顺序：${dir || "根目录"}`}, (scoped) =>
                    scoped.reorder(toProjectAddress(dir), names),
                );
                if (!res.ok) return textErr(`调整顺序失败: ${res.detail || res.code}`);
                return textOk({ok: true, directory: dir || ".", names});
            }

            case "nb_update_display": {
                const path = sanitizeProjectRelativePath(typeof args.path === "string" ? args.path : "");
                if (!path) return textErr("无效的目标路径");
                const display: {title?: string | null; icon?: string | null} = {};
                if (args.title === null || typeof args.title === "string") display.title = args.title;
                if (args.icon === null || typeof args.icon === "string") display.icon = args.icon;
                const res = await files.group({title: `AGY 更新显示信息：${path}`}, (scoped) =>
                    scoped.display(toProjectAddress(path), display),
                );
                if (!res.ok) return textErr(`更新显示信息失败: ${res.detail || res.code}`);
                return textOk({ok: true, path, display});
            }

            case "nb_include_or_drop": {
                const path = sanitizeProjectRelativePath(typeof args.path === "string" ? args.path : "");
                const action = args.action === "include" || args.action === "drop" ? args.action : null;
                if (!path || !action) return textErr("参数 path 或 action 无效");
                const before = typeof args.before === "string" && args.before.trim() ? args.before.trim() : undefined;
                const res = await files.group(
                    {title: `AGY ${action === "include" ? "收录到目录树" : "从目录树移出"}：${path}`},
                    (scoped) =>
                        action === "include"
                            ? scoped.include(toProjectAddress(path), before ? {before} : undefined)
                            : scoped.drop(toProjectAddress(path)),
                );
                if (!res.ok) return textErr(`操作失败: ${res.detail || res.code}`);
                return textOk({ok: true, path, action});
            }

            case "nb_move_items": {
                if (!Array.isArray(args.items) || args.items.length === 0) {
                    return textErr("items 不能为空");
                }
                const normalizedItems: Array<{source: string; target: string; before?: string | null}> = [];
                for (const raw of args.items) {
                    if (!raw || typeof raw !== "object") return textErr("items 包含非法项");
                    const r = raw as Record<string, unknown>;
                    const src = sanitizeProjectRelativePath(typeof r.source === "string" ? r.source : "");
                    const dst = sanitizeProjectRelativePath(typeof r.target === "string" ? r.target : "");
                    if (!src || !dst) return textErr("source 或 target 路径无效");
                    const portableErr = validatePortableRelativePath(dst);
                    if (portableErr) return textErr(portableErr);
                    normalizedItems.push({
                        source: toProjectAddress(src),
                        target: toProjectAddress(dst),
                        ...(r.before === null || typeof r.before === "string" ? {before: r.before} : {}),
                    });
                }
                const res = await files.group({title: `AGY 移动 ${String(normalizedItems.length)} 项`}, (scoped) =>
                    scoped.move(normalizedItems),
                );
                if (!res.ok) return textErr(`移动失败: ${res.detail || res.code}`);
                return textOk({ok: true, moved: normalizedItems.length, items: res.value.items});
            }

            case "nb_word_count": {
                const target = sanitizeOptionalProjectDir(typeof args.path === "string" ? args.path : undefined);
                if (target === null) return textErr("无效的路径");

                // Try reading directly as a file first when target is non-empty
                if (target) {
                    const direct = await files.read(toProjectAddress(target));
                    if (direct.ok) {
                        const stats = countTextStats(new TextDecoder().decode(direct.value.bytes));
                        return textOk({path: target, fileCount: 1, ...stats});
                    }
                }

                let totalCjk = 0;
                let totalLatin = 0;
                let totalNonWs = 0;
                let truncated = false;
                let rootListError: string | null = null;
                const fileStats: Array<{path: string; cjkChars: number; nonWhitespaceChars: number}> = [];

                const walkCount = async (prefix: string, depth: number, isRootCall: boolean): Promise<void> => {
                    if (fileStats.length >= MAX_WORD_COUNT_FILES) {
                        truncated = true;
                        return;
                    }
                    const listed = await files.list(toProjectAddress(prefix));
                    if (!listed.ok) {
                        if (isRootCall && prefix) {
                            rootListError = `路径不存在或无法读取: ${prefix} (${listed.detail || listed.code})`;
                        }
                        return;
                    }
                    if ("kind" in listed.value) return;
                    for (const entry of listed.value.entries) {
                        if (fileStats.length >= MAX_WORD_COUNT_FILES) {
                            truncated = true;
                            break;
                        }
                        if (
                            SKIP_DIRS.has(entry.name.toLowerCase()) ||
                            (entry.kind === "directory" && entry.name.startsWith("."))
                        ) {
                            continue;
                        }
                        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                        if (entry.kind === "directory" && depth < 5) {
                            await walkCount(rel, depth + 1, false);
                        } else if (
                            entry.kind === "file" &&
                            (entry.body || entry.role === "body" || COUNTABLE_EXTS.some((ext) => entry.name.toLowerCase().endsWith(ext)))
                        ) {
                            const readRes = await files.read(toProjectAddress(rel));
                            if (!readRes.ok) continue;
                            const stats = countTextStats(new TextDecoder().decode(readRes.value.bytes));
                            totalCjk += stats.cjkChars;
                            totalLatin += stats.latinWords;
                            totalNonWs += stats.nonWhitespaceChars;
                            fileStats.push({
                                path: rel,
                                cjkChars: stats.cjkChars,
                                nonWhitespaceChars: stats.nonWhitespaceChars,
                            });
                        }
                    }
                };
                await walkCount(target, 1, true);
                if (rootListError) return textErr(rootListError);
                return textOk({
                    scope: target || ".",
                    fileCount: fileStats.length,
                    truncated,
                    cjkChars: totalCjk,
                    latinWords: totalLatin,
                    nonWhitespaceChars: totalNonWs,
                    files: fileStats,
                });
            }

            default:
                return textErr(`未知工具: ${name}`);
        }
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textErr(msg.replace(/^(?:INVALID_PATH|WRITE_FAILED):/, ""));
    }
}

const STDIO_BRIDGE_SCRIPT = `
import {createInterface} from "node:readline";

const url = process.env.NB_MCP_URL;
const token = process.env.NB_MCP_TOKEN;
const abortController = new AbortController();

process.stdout.on("error", () => {
    abortController.abort();
    process.exitCode = 0;
});

const rl = createInterface({input: process.stdin, crlfDelay: Infinity});

function sendJson(obj) {
    if (process.stdout.destroyed) return;
    process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
        msg = JSON.parse(trimmed);
    } catch {
        return;
    }
    const id = msg.id;
    const isNotification = id === undefined || id === null;
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "authorization": "Bearer " + token,
            },
            body: trimmed,
            signal: abortController.signal,
        });
        if (isNotification) return;
        const text = await res.text();
        if (text.trim() && !process.stdout.destroyed) {
            process.stdout.write(text.trim() + "\\n");
        }
    } catch (err) {
        if (!isNotification && !abortController.signal.aborted) {
            sendJson({
                jsonrpc: "2.0",
                id,
                error: {code: -32603, message: err instanceof Error ? err.message : String(err)},
            });
        }
    }
});

rl.on("close", () => {
    abortController.abort();
    process.exitCode = 0;
});
`;

export interface NeuroBookMcpHandle {
    readonly url: string;
    readonly acpConfig: AcpMcpServerConfig;
    dispose(): void;
}

function constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        req.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_HTTP_BODY_BYTES) {
                reject(new Error("Request body too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        req.on("error", reject);
    });
}

export async function handleMcpRpcMessage(
    files: WorkspaceFiles,
    rawMsg: Record<string, unknown>,
    worldBridge?: WorldBridgeClient | null,
): Promise<Record<string, unknown> | null> {
    const id = rawMsg.id;
    const method = typeof rawMsg.method === "string" ? rawMsg.method : "";
    const isNotification = id === undefined || id === null;

    if (isNotification) {
        return null;
    }

    if (method === "initialize") {
        const params = (rawMsg.params ?? {}) as {protocolVersion?: unknown};
        const protocolVersion =
            typeof params.protocolVersion === "string" && params.protocolVersion
                ? params.protocolVersion
                : "2024-11-05";
        return {
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion,
                capabilities: {
                    tools: {},
                },
                serverInfo: {
                    name: "neurobook-workspace",
                    version: plugin.version,
                },
            },
        };
    }

    if (method === "ping") {
        return {jsonrpc: "2.0", id, result: {}};
    }

    if (method === "tools/list") {
        if (worldBridge?.ensureProbed) {
            await worldBridge.ensureProbed(!worldBridge.canonAvailable);
        }
        return {
            jsonrpc: "2.0",
            id,
            result: {
                tools: [...NB_MCP_TOOLS, ...listWorldMcpTools(worldBridge)],
            },
        };
    }

    if (method === "tools/call") {
        const params = (rawMsg.params ?? {}) as {name?: unknown; arguments?: unknown};
        const toolName = typeof params.name === "string" ? params.name : "";
        let result;
        if (NB_WORLD_TOOL_NAMES.has(toolName)) {
            if (worldBridge?.ensureProbed) {
                await worldBridge.ensureProbed(!worldBridge.canonAvailable);
            }
            result = await executeNeuroBookWorldTool(worldBridge, toolName, params.arguments);
        } else {
            result = await executeNeuroBookTool(files, toolName, params.arguments);
        }
        return {
            jsonrpc: "2.0",
            id,
            result,
        };
    }

    // Important: agy MCP client probes `server/discover` before `initialize`;
    // returning -32601 causes immediate standard MCP fallback instead of waiting for timeout.
    return {
        jsonrpc: "2.0",
        id,
        error: {
            code: -32601,
            message: `Method not found: ${method}`,
        },
    };
}

export async function startNeuroBookMcpBridge(
    files: WorkspaceFiles,
    worldBridge?: WorldBridgeClient | null,
): Promise<NeuroBookMcpHandle> {
    const token = randomBytes(32).toString("hex");
    const expectedAuth = `Bearer ${token}`;

    const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== "POST" || req.url !== "/mcp") {
            res.writeHead(404).end();
            return;
        }
        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (!constantTimeEquals(authHeader, expectedAuth)) {
            res.writeHead(401).end();
            return;
        }

        try {
            const rawBody = await readRequestBody(req);
            const parsed = JSON.parse(rawBody) as Record<string, unknown>;
            const reply = await handleMcpRpcMessage(files, parsed, worldBridge);
            if (reply === null) {
                res.writeHead(204).end();
                return;
            }
            const body = JSON.stringify(reply);
            res.writeHead(200, {"content-type": "application/json"});
            res.end(body);
        } catch (error) {
            if (!res.headersSent && !res.writableEnded) {
                try {
                    res.writeHead(400, {"content-type": "application/json"});
                    res.end(
                        JSON.stringify({
                            jsonrpc: "2.0",
                            id: null,
                            error: {code: -32700, message: error instanceof Error ? error.message : String(error)},
                        }),
                    );
                } catch {
                    // socket already destroyed
                }
            }
        }
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
        server.close();
        throw new Error("无法绑定 NeuroBook MCP 回环端口");
    }

    const url = `http://127.0.0.1:${String(address.port)}/mcp`;
    const bridgeScriptPath = join(
        tmpdir(),
        `nb-agy-mcp-${String(process.pid)}-${randomBytes(8).toString("hex")}.mjs`,
    );
    writeFileSync(bridgeScriptPath, STDIO_BRIDGE_SCRIPT, {mode: 0o700, flag: "wx"});

    const acpConfig: AcpMcpServerConfig = {
        name: "neurobook",
        command: process.execPath,
        args: [bridgeScriptPath],
        env: [
            {name: "NB_MCP_URL", value: url},
            {name: "NB_MCP_TOKEN", value: token},
        ],
    };

    let disposed = false;
    return {
        url,
        acpConfig,
        dispose(): void {
            if (disposed) return;
            disposed = true;
            try {
                server.closeAllConnections?.();
                server.close();
            } catch {
                // ignore
            }
            const tryRemoveScript = (): boolean => {
                try {
                    rmSync(bridgeScriptPath, {force: true});
                    return true;
                } catch {
                    return false;
                }
            };
            // On Windows, a child MCP bridge process may still hold the file handle briefly on stop
            if (!tryRemoveScript()) {
                for (const delay of [400, 1500]) {
                    const retryTimer = setTimeout(() => {
                        tryRemoveScript();
                    }, delay);
                    retryTimer.unref?.();
                }
            }
        },
    };
}
