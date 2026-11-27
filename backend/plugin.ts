import {diagnosticsKey, eventSource, fail, ok, provideRemote} from "@notnotype/nb-plugin-sdk";
import {workspaceFilesKey} from "@notnotype/nb-plugin-sdk/files";
import type {WorkspaceFiles} from "@notnotype/nb-plugin-sdk/files";
import {settingsKey} from "@notnotype/nb-plugin-sdk/settings";
import {storageKey} from "@notnotype/nb-plugin-sdk/storage";
import type {RecordHandle} from "@notnotype/nb-plugin-sdk/storage";

import {
    agyBinarySetting,
    agyWorldBridgeContract,
    agyWriterContract,
    bookAgentRecord,
    defaultModeSetting,
    defaultModelSetting,
    plugin,
    systemPromptSetting,
} from "../shared/contracts";
import type {
    BookAgentRecord,
    WorkspaceFileEntry,
    WriterStreamEvent,
} from "../shared/contracts";
import {
    applyContentToChapter,
    listProjectDirectories,
    sanitizeProjectRelativePath,
    startNeuroBookMcpBridge,
} from "./nb-mcp-server";
import type {NeuroBookMcpHandle} from "./nb-mcp-server";
import {buildWritingSystemPrompt, detectRulesLoaded} from "./prompt-builder";
import {AgySessionManager} from "./session-manager";
import type {PersistenceAdapter, PluginRuntimeConfig} from "./session-manager";
import {scanUserStickersPrompt} from "./stickers-prompt";
import {agyServerBridgeEntry, currentProjectKey, unwrapBridgeResult} from "./world-bridge";
import type {WorldBridgeClient} from "./world-bridge";

export {sanitizeProjectRelativePath};

const SKIP_DIRS = new Set([".nbook", ".git", "node_modules", ".staging", "dist"]);
const ATTACHABLE_EXTS = [".md", ".markdown", ".txt", ".json", ".yaml", ".yml"];
const MAX_PREVIEW_CHARS = 128_000;

function isAttachableFile(name: string, role?: string, body?: boolean): boolean {
    if (body === true || role === "body") return true;
    const lower = name.toLowerCase();
    return ATTACHABLE_EXTS.some((ext) => lower.endsWith(ext));
}

const MAX_LISTED_FILES = 1000;

async function listBookTextFiles(files: WorkspaceFiles, signal?: AbortSignal): Promise<WorkspaceFileEntry[]> {
    const results: WorkspaceFileEntry[] = [];
    const queue: Array<{readonly prefix: string; readonly depth: number; readonly labelPrefix: string}> = [
        {prefix: "", depth: 0, labelPrefix: ""},
    ];

    while (queue.length > 0 && results.length < MAX_LISTED_FILES) {
        const current = queue.shift()!;
        const addr = current.prefix ? `project://${current.prefix}` : "project://";
        const listed = await files.list(addr, signal ? {signal} : undefined);
        if (!listed.ok || "kind" in listed.value) continue;

        for (const entry of listed.value.entries) {
            if (results.length >= MAX_LISTED_FILES) break;
            if (SKIP_DIRS.has(entry.name.toLowerCase())) continue;
            if (entry.name.startsWith(".") && entry.kind === "directory") continue;

            const relPath = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
            const displayName = entry.title?.trim() || entry.name;
            const label = current.labelPrefix ? `${current.labelPrefix} / ${displayName}` : displayName;

            if (entry.kind === "directory") {
                if (current.depth < 4) {
                    queue.push({prefix: relPath, depth: current.depth + 1, labelPrefix: label});
                }
            } else if (entry.kind === "file" && isAttachableFile(entry.name, entry.role, entry.body)) {
                results.push({
                    path: relPath,
                    title: label,
                    folder: listed.value.folder,
                });
            }
        }
    }

    return results;
}

function createPersistenceAdapter(handle: RecordHandle<BookAgentRecord>): PersistenceAdapter {
    const empty: BookAgentRecord = {
        activeSessionId: null,
        preferredModelId: null,
        preferredModeId: null,
    };
    return {
        async read(): Promise<BookAgentRecord | null> {
            const snap = await handle.read();
            switch (snap.status) {
                case "ok":
                    return snap.value;
                case "missing":
                    return null;
                case "corrupt":
                case "unsupported-version":
                    await handle.reset(empty, {expect: snap.revision});
                    return empty;
                case "error":
                    return null;
            }
        },
        async save(next: BookAgentRecord): Promise<void> {
            const res = await handle.update(() => next);
            if (!res.ok && (res.code === "corrupt" || res.code === "unsupported-version")) {
                await handle.reset(next, {expect: res.revision});
            }
        },
    };
}

export const agyBackendPlugin = plugin.definition([
    plugin.entry({
        location: "project",
        dependencies: [
            {key: workspaceFilesKey},
            {key: storageKey},
            {key: settingsKey},
            {key: diagnosticsKey},
            {key: currentProjectKey, required: false},
        ],
        remoteProvides: [agyWriterContract],
        activate: async (context) => {
            const files = context.services.require(workspaceFilesKey);
            const storage = context.services.require(storageKey);
            const settings = context.services.require(settingsKey);
            const diagnostics = context.services.require(diagnosticsKey);

            const rootPath = await files.readPath("project://", {signal: context.signal});
            if (!rootPath.ok || rootPath.value.kind !== "directory") {
                throw new Error(
                    `无法获取当前作品根目录: ${rootPath.ok ? rootPath.value.kind : `${rootPath.code}: ${rootPath.detail}`}`,
                );
            }

            const opened = await storage.open(bookAgentRecord);
            if (!opened.ok) {
                throw new Error(`无法打开书籍私有存储: ${opened.detail}`);
            }

            let worldBridge: WorldBridgeClient | null = null;
            try {
                const resolvedProject = await context.services.resolve(currentProjectKey);
                if (resolvedProject.status === "resolved" && resolvedProject.instance.id) {
                    const projectId = resolvedProject.instance.id;
                    const bridgeRemote = context.remote.use(agyWorldBridgeContract).at("server");
                    let canonAvailable = false;
                    let plotAvailable = false;
                    let lastConfirmedProbeAt = 0;
                    let inflightProbe: Promise<void> | null = null;

                    const ensureProbed = async (force = false): Promise<void> => {
                        if (canonAvailable && plotAvailable) return;
                        const now = Date.now();
                        if (!force && lastConfirmedProbeAt > 0 && now - lastConfirmedProbeAt < 3000) return;
                        if (inflightProbe) return inflightProbe;
                        inflightProbe = (async () => {
                            try {
                                const probed = await bridgeRemote.probe({projectId}, {signal: context.signal, timeout: 3000});
                                if (probed.ok) {
                                    canonAvailable = probed.value.canonAvailable;
                                    plotAvailable = probed.value.plotAvailable;
                                    lastConfirmedProbeAt = Date.now();
                                }
                            } catch {
                                // transient failure: do not set cooldown so next tools/list retries immediately
                            } finally {
                                inflightProbe = null;
                            }
                        })();
                        return inflightProbe;
                    };

                    worldBridge = {
                        get canonAvailable() {
                            return canonAvailable;
                        },
                        get plotAvailable() {
                            return plotAvailable;
                        },
                        ensureProbed,
                        canonCall: async <T = unknown>(
                            method: string,
                            params: Record<string, unknown>,
                            isWrite = false,
                        ) => {
                            const res = isWrite
                                ? await bridgeRemote.canonWrite({projectId, method, params}, {signal: context.signal})
                                : await bridgeRemote.canonRead({projectId, method, params}, {signal: context.signal});
                            return unwrapBridgeResult<T>(res);
                        },
                        plotCall: async <T = unknown>(method: string, params: Record<string, unknown>) => {
                            const res = await bridgeRemote.plotRead(
                                {projectId, method, params},
                                {signal: context.signal},
                            );
                            return unwrapBridgeResult<T>(res);
                        },
                    };
                    await ensureProbed();
                }
            } catch (error) {
                diagnostics.record({
                    level: "warn",
                    event: "qwased123.agy-writer.world-bridge-unavailable",
                    message: "初始化设定/剧情工具桥接失败，降级为仅目录树工具模式",
                    data: {error: error instanceof Error ? error.message : String(error)},
                    source: {plugin: plugin.id, entry: "project"},
                });
            }

            let mcpBridge: NeuroBookMcpHandle | null = null;
            try {
                mcpBridge = await startNeuroBookMcpBridge(files, worldBridge);
            } catch (error) {
                diagnostics.record({
                    level: "warn",
                    event: "qwased123.agy-writer.mcp-start-failed",
                    message: "启动 NeuroBook 回环 MCP 工具桥失败，降级为普通对话模式",
                    data: {error: error instanceof Error ? error.message : String(error)},
                    source: {plugin: plugin.id, entry: "project"},
                });
            }

            const changed = eventSource<WriterStreamEvent>();
            const getConfig = (): PluginRuntimeConfig => ({
                defaultModel: settings.get(defaultModelSetting),
                defaultMode: settings.get(defaultModeSetting),
                systemPrompt: settings.get(systemPromptSetting),
                agyBinary: settings.get(agyBinarySetting),
            });

            const manager = new AgySessionManager({
                projectRoot: rootPath.value.path,
                persistence: createPersistenceAdapter(opened.handle),
                getConfig,
                readWorkspaceFile: async (relativePath: string) => {
                    const normalized = sanitizeProjectRelativePath(relativePath);
                    if (!normalized) return null;
                    const readRes = await files.read(`project://${normalized}`);
                    if (!readRes.ok) return null;
                    return new TextDecoder().decode(readRes.value.bytes);
                },
                readStickersPromptFallback: () => scanUserStickersPrompt(files, context.signal),
                detectRulesLoaded: () => detectRulesLoaded(files, context.signal),
                buildSystemPrompt: async ({customSystemPrompt, stickersPrompt, mcpEnabled}) => {
                    await worldBridge?.ensureProbed?.(!worldBridge.canonAvailable);
                    return buildWritingSystemPrompt({
                        files,
                        customSystemPrompt,
                        stickersPrompt,
                        mcpEnabled,
                        worldToolsEnabled: Boolean(worldBridge?.canonAvailable),
                        signal: context.signal,
                    });
                },
                getMcpServers: () => (mcpBridge ? [mcpBridge.acpConfig] : []),
                isWorldToolsEnabled: () => Boolean(worldBridge?.canonAvailable),
                emitEvent: (event) => {
                    changed.emit(event);
                },
                logWarn: (event, message, data) => {
                    diagnostics.record({
                        level: "warn",
                        event,
                        message,
                        ...(data ? {data} : {}),
                        source: {plugin: plugin.id, entry: "project"},
                    });
                },
            });

            context.onStop(() => {
                manager.dispose();
                mcpBridge?.dispose();
                mcpBridge = null;
            });

            return {
                remote: [
                    provideRemote(agyWriterContract, () => ({
                        methods: {
                            getState: async () => {
                                try {
                                    return ok(manager.getSnapshot());
                                } catch (error) {
                                    return fail("backend-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            connect: async ({force, stickersPrompt}) => {
                                try {
                                    const snapshot = await manager.connect(force === true, stickersPrompt);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            newSession: async ({stickersPrompt}) => {
                                try {
                                    const snapshot = await manager.newSession(stickersPrompt);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            loadSession: async ({sessionId}) => {
                                try {
                                    const snapshot = await manager.loadSession(sessionId);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            refreshSessions: async () => {
                                try {
                                    const list = await manager.refreshSessions();
                                    return ok(list);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            renameSession: async ({sessionId, title}) => {
                                try {
                                    const snapshot = await manager.renameSession(sessionId, title);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("backend-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            setSessionArchived: async ({sessionId, archived}) => {
                                try {
                                    const snapshot = await manager.setSessionArchived(sessionId, archived);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("backend-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            stageImage: async ({dataBase64, mimeType, fileName}) => {
                                try {
                                    const staged = manager.stageImage({dataBase64, mimeType, fileName});
                                    return ok(staged);
                                } catch (error) {
                                    const msg = error instanceof Error ? error.message : String(error);
                                    if (msg.startsWith("TOO_LARGE:")) {
                                        return fail("too-large", {reason: msg.slice("TOO_LARGE:".length)});
                                    }
                                    return fail("invalid-image", {
                                        reason: msg.startsWith("INVALID_IMAGE:") ? msg.slice("INVALID_IMAGE:".length) : msg,
                                    });
                                }
                            },
                            removeStagedImage: async ({attachmentId}) => {
                                return ok({removed: manager.removeStagedImage(attachmentId)});
                            },
                            sendPrompt: async ({text, attachedPaths, imageAttachments, queueIfBusy, stickersPrompt}) => {
                                try {
                                    const res = await manager.sendPrompt(text, attachedPaths, {
                                        imageAttachments,
                                        queueIfBusy,
                                        stickersPrompt,
                                    });
                                    return ok(res);
                                } catch (error) {
                                    const reason = error instanceof Error ? error.message : String(error);
                                    if (reason === "BUSY") {
                                        return fail("busy", {reason: "上一轮回复还在进行或等待授权，请先等待或停止"});
                                    }
                                    if (reason.startsWith("INVALID_INPUT:")) {
                                        return fail("bad-prompt", {reason: reason.slice("INVALID_INPUT:".length)});
                                    }
                                    return fail("acp-error", {reason});
                                }
                            },
                            cancelQueuedMessage: async ({queueId}) => {
                                return ok(manager.cancelQueuedMessage(queueId));
                            },
                            popQueuedMessage: async ({queueId}) => {
                                return ok(manager.popQueuedMessage(queueId));
                            },
                            cancelTurn: async () => {
                                const cancelled = await manager.cancelTurn();
                                return ok({cancelled});
                            },
                            replyPermission: async ({requestId, optionId}) => {
                                const accepted = await manager.replyPermission(requestId, optionId);
                                if (!accepted) {
                                    return fail("stale-request", {reason: "该权限请求已过期或已完成"});
                                }
                                return ok({accepted: true});
                            },
                            setModel: async ({modelId}) => {
                                try {
                                    const snapshot = await manager.setModel(modelId);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            setMode: async ({modeId}) => {
                                try {
                                    const snapshot = await manager.setMode(modeId);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            setConfigOption: async ({configId, value}) => {
                                try {
                                    const snapshot = await manager.setConfigOption(configId, value);
                                    return ok(snapshot);
                                } catch (error) {
                                    return fail("acp-error", {
                                        reason: error instanceof Error ? error.message : String(error),
                                    });
                                }
                            },
                            listWorkspaceFiles: async (_input, {signal}) => {
                                const entries = await listBookTextFiles(files, signal);
                                return ok(entries);
                            },
                            listProjectDirectories: async (_input, {signal}) => {
                                const dirs = await listProjectDirectories(files, signal);
                                return ok(dirs);
                            },
                            applyToChapter: async ({mode, targetPath, title, content, asContentFolder}, {signal}) => {
                                try {
                                    const result = await applyContentToChapter(
                                        files,
                                        {mode, targetPath, title, content, asContentFolder},
                                        signal,
                                    );
                                    return ok(result);
                                } catch (error) {
                                    const msg = error instanceof Error ? error.message : String(error);
                                    if (msg.startsWith("INVALID_PATH:")) {
                                        return fail("invalid-path", {reason: msg.slice("INVALID_PATH:".length)});
                                    }
                                    return fail("write-failed", {
                                        reason: msg.startsWith("WRITE_FAILED:") ? msg.slice("WRITE_FAILED:".length) : msg,
                                    });
                                }
                            },
                            readFilePreview: async ({path}, {signal}) => {
                                const normalized = sanitizeProjectRelativePath(path);
                                if (!normalized) {
                                    return fail("invalid-path", {reason: "无效的作品内文件路径"});
                                }
                                const readRes = await files.read(`project://${normalized}`, {signal});
                                if (!readRes.ok) {
                                    return fail("read-failed", {reason: `无法读取文件: ${readRes.detail || readRes.code}`});
                                }
                                const fullText = new TextDecoder().decode(readRes.value.bytes);
                                const truncated = fullText.length > MAX_PREVIEW_CHARS;
                                return ok({
                                    path: normalized,
                                    content: truncated ? fullText.slice(0, MAX_PREVIEW_CHARS) : fullText,
                                    truncated,
                                    totalChars: fullText.length,
                                });
                            },
                        },
                        events: {changed},
                    })),
                ],
            };
        },
    }),
    agyServerBridgeEntry,
]);
