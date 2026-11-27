import {isAbsolute, relative, resolve, win32} from "node:path";

import {AcpClient, spawnAcpTransport} from "./acp-client";
import type {
    AcpAvailableCommand,
    AcpConfigOption,
    AcpListSessionEntry,
    AcpMcpServerConfig,
    AcpPermissionRequestParams,
    AcpPromptBlock,
    AcpServerRequest,
    AcpSessionResult,
    AcpTransport,
} from "./acp-client";
import type {
    AvailableCommand,
    BookAgentRecord,
    ChatImageAttachment,
    ChatMessage,
    ConfigOptionValue,
    CustomSessionTitle,
    PendingPermission,
    QueuedMessage,
    RulesLoadedInfo,
    SessionSummary,
    ToolCallItem,
    ToolDiffItem,
    WriterMeta,
    WriterSnapshot,
    WriterStreamEvent,
} from "../shared/contracts";

export interface PluginRuntimeConfig {
    readonly defaultModel: string;
    readonly defaultMode: "default" | "accept-edits" | "auto" | "plan";
    readonly systemPrompt: string;
    readonly agyBinary: string;
}

export interface PersistenceAdapter {
    read(): Promise<BookAgentRecord | null>;
    save(next: BookAgentRecord): Promise<void>;
}

export interface SessionManagerDeps {
    readonly projectRoot: string;
    readonly persistence: PersistenceAdapter;
    readonly getConfig: () => PluginRuntimeConfig;
    readonly readWorkspaceFile: (relativePath: string) => Promise<string | null>;
    readonly readStickersPromptFallback?: () => Promise<string | null>;
    readonly detectRulesLoaded?: () => Promise<RulesLoadedInfo>;
    readonly buildSystemPrompt?: (input: {
        readonly customSystemPrompt: string;
        readonly stickersPrompt: string | null;
        readonly mcpEnabled: boolean;
    }) => Promise<{readonly prompt: string; readonly rulesLoaded: RulesLoadedInfo}>;
    readonly getMcpServers?: () => ReadonlyArray<AcpMcpServerConfig>;
    readonly isWorldToolsEnabled?: () => boolean;
    readonly spawnTransport?: (binary: string, cwd: string) => AcpTransport;
    readonly emitEvent: (event: WriterStreamEvent) => void;
    readonly logWarn: (event: string, message: string, data?: Record<string, unknown>) => void;
}

const MAX_ATTACH_CHARS = 48_000;
const MAX_SUMMARY_CHARS = 4_000;
const MAX_DIFF_TEXT_CHARS = 12_000;
const MAX_DIFFS_PER_TOOL = 4;
const MAX_SNAPSHOT_DIFF_BUDGET_CHARS = 320_000;
const MAX_STAGED_IMAGE_BYTES = 700 * 1024;
const MAX_STAGED_IMAGES = 16;
const MAX_QUEUED_MESSAGES = 12;
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

interface StagedImageEntry {
    readonly attachmentId: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly dataBase64: string;
    readonly byteSize: number;
}

interface InternalQueuedMessage {
    readonly queueId: string;
    readonly text: string;
    readonly attachedPaths: string[];
    readonly imageAttachments: ChatImageAttachment[];
    readonly createdAt: number;
}

const WIN_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_PATH_RE = /^\\\\[^\\]+\\[^\\]+/;

function stripPathWrappers(rawPath: string): string {
    let p = rawPath.trim();
    if (/^file:\/\/\//i.test(p)) {
        p = p.slice("file:///".length);
        // Preserve leading slash for POSIX `file:///home/...` while turning `file:///C:/...` into `C:/...`
        if (!WIN_ABS_PATH_RE.test(p)) {
            p = `/${p}`;
        }
    }
    if (p.startsWith("\\\\?\\UNC\\")) {
        p = `\\\\${p.slice("\\\\?\\UNC\\".length)}`;
    } else if (p.startsWith("\\\\?\\")) {
        p = p.slice("\\\\?\\".length);
    }
    if (/^\/[A-Za-z]:[\\/]/.test(p)) {
        p = p.slice(1);
    }
    return p;
}

function normalizeWindowsPathString(winPath: string): string {
    const normalized = win32.normalize(winPath).replace(/\\/g, "/");
    // Keep drive root as `c:/`, strip trailing slashes for subdirectories
    if (/^[A-Za-z]:\/$/.test(normalized)) {
        return normalized.toLowerCase();
    }
    return normalized.replace(/\/+$/, "").toLowerCase();
}

function normalizeCwdRaw(rawCwd: string): string {
    const unwrapped = stripPathWrappers(rawCwd);
    if (WIN_ABS_PATH_RE.test(unwrapped) || WIN_UNC_PATH_RE.test(unwrapped)) {
        return normalizeWindowsPathString(unwrapped);
    }
    const resolved = resolve(unwrapped);
    if (process.platform === "win32" || WIN_ABS_PATH_RE.test(resolved) || WIN_UNC_PATH_RE.test(resolved)) {
        return normalizeWindowsPathString(resolved);
    }
    return resolved;
}

export function normalizeCwdPath(rawCwd: string): string {
    let decoded = rawCwd;
    try {
        decoded = decodeURIComponent(rawCwd);
    } catch {
        decoded = rawCwd;
    }
    return normalizeCwdRaw(decoded);
}

export function isSameProjectRoot(rawCwd: string, projectRoot: string): boolean {
    const normProject = normalizeCwdRaw(projectRoot);
    if (normalizeCwdRaw(rawCwd) === normProject) return true;
    // Fallback: ACP may percent-encode UTF-8 segments in session/list `cwd`
    if (normalizeCwdPath(rawCwd) === normProject) return true;
    return normalizeCwdPath(rawCwd) === normalizeCwdPath(projectRoot);
}

function truncateText(value: string, maxChars = MAX_SUMMARY_CHARS): string {
    if (value.length <= maxChars) return value;
    return `${value.slice(0, maxChars)}\n…(truncated ${String(value.length - maxChars)} chars)`;
}

function truncateDiffText(value: string): string {
    if (value.length <= MAX_DIFF_TEXT_CHARS) return value;
    return `${value.slice(0, MAX_DIFF_TEXT_CHARS)}\n…(diff truncated, total ${String(value.length)} chars)`;
}

function extractChunkText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content.map(extractChunkText).join("");
    }
    if (content && typeof content === "object") {
        const rec = content as Record<string, unknown>;
        if (rec.type === "diff") return "";
        if (typeof rec.text === "string") return rec.text;
        if (rec.content !== undefined) return extractChunkText(rec.content);
    }
    return "";
}

function summarizeUnknown(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return truncateText(value.trim());
    try {
        return truncateText(JSON.stringify(value, null, 2));
    } catch {
        return truncateText(String(value));
    }
}

export function computeLineDiffStats(oldText: string, newText: string): {addedLines: number; removedLines: number} {
    if (oldText === newText) return {addedLines: 0, removedLines: 0};
    const oldLines = oldText.length === 0 ? [] : oldText.split(/\r?\n/);
    const newLines = newText.length === 0 ? [] : newText.split(/\r?\n/);

    let prefix = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
        prefix += 1;
    }

    let suffix = 0;
    while (
        suffix < oldLines.length - prefix &&
        suffix < newLines.length - prefix &&
        oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
        suffix += 1;
    }

    const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
    const newMid = newLines.slice(prefix, newLines.length - suffix);

    if (oldMid.length === 0) return {addedLines: newMid.length, removedLines: 0};
    if (newMid.length === 0) return {addedLines: 0, removedLines: oldMid.length};

    const counts = new Map<string, number>();
    for (const line of oldMid) {
        counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    let common = 0;
    for (const line of newMid) {
        const c = counts.get(line) ?? 0;
        if (c > 0) {
            counts.set(line, c - 1);
            common += 1;
        }
    }
    return {
        addedLines: Math.max(0, newMid.length - common),
        removedLines: Math.max(0, oldMid.length - common),
    };
}

export function toDisplayPath(rawPath: string, projectRoot: string): string {
    const trimmed = stripPathWrappers(rawPath);
    if (!trimmed) return "";

    const unwrappedRoot = stripPathWrappers(projectRoot);
    // Handle Windows absolute/UNC paths cleanly even when running tests on POSIX
    if (
        (WIN_ABS_PATH_RE.test(trimmed) || WIN_UNC_PATH_RE.test(trimmed)) &&
        (WIN_ABS_PATH_RE.test(unwrappedRoot) || WIN_UNC_PATH_RE.test(unwrappedRoot))
    ) {
        const normRoot = win32.normalize(unwrappedRoot).replace(/\\/g, "/").replace(/\/+$/, "");
        const normTarget = win32.normalize(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
        if (normTarget.toLowerCase() === normRoot.toLowerCase()) {
            return ".";
        }
        if (normTarget.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
            return normTarget.slice(normRoot.length + 1);
        }
        return normTarget;
    }

    if (!isAbsolute(trimmed) && !WIN_ABS_PATH_RE.test(trimmed) && !WIN_UNC_PATH_RE.test(trimmed)) {
        return trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
    }
    const resolvedRoot = resolve(unwrappedRoot);
    const resolvedTarget = resolve(trimmed);
    const rel = relative(resolvedRoot, resolvedTarget);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        return rel.replace(/\\/g, "/");
    }
    return trimmed.replace(/\\/g, "/");
}

function extractPathFromRawInput(rawInput: unknown, projectRoot: string): string | null {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return null;
    const rec = rawInput as Record<string, unknown>;
    for (const key of ["Path", "TargetFile", "path", "file_path", "filePath", "AbsolutePath", "target_file"]) {
        const val = rec[key];
        if (typeof val === "string" && val.trim()) {
            return toDisplayPath(val, projectRoot);
        }
    }
    return null;
}

function extractLocations(
    rawLocations: unknown,
    rawInput: unknown,
    projectRoot: string,
): string[] {
    const seen = new Set<string>();
    const add = (p: string) => {
        const norm = toDisplayPath(p, projectRoot);
        if (norm) seen.add(norm);
    };
    if (Array.isArray(rawLocations)) {
        for (const loc of rawLocations) {
            if (typeof loc === "string") {
                add(loc);
            } else if (loc && typeof loc === "object") {
                const p = (loc as {path?: unknown}).path;
                if (typeof p === "string") add(p);
            }
        }
    }
    const fromInput = extractPathFromRawInput(rawInput, projectRoot);
    if (fromInput) add(fromInput);
    return [...seen];
}

function isWriteLikeTool(name: string, kind: string): boolean {
    const lowerKind = kind.toLowerCase();
    if (lowerKind === "edit" || lowerKind === "write" || lowerKind === "delete") return true;
    const lowerName = name.toLowerCase();
    return (
        lowerName.includes("edit") ||
        lowerName.includes("write") ||
        lowerName.includes("replace") ||
        lowerName.includes("patch") ||
        lowerName.includes("create")
    );
}

function buildDiffItem(path: string, oldText: string, newText: string, projectRoot: string): ToolDiffItem {
    const stats = computeLineDiffStats(oldText, newText);
    return {
        path: toDisplayPath(path, projectRoot) || "file",
        oldText: truncateDiffText(oldText),
        newText: truncateDiffText(newText),
        addedLines: stats.addedLines,
        removedLines: stats.removedLines,
    };
}

export function extractToolDiffs(
    content: unknown,
    rawInput: unknown,
    name: string,
    kind: string,
    projectRoot: string,
): ToolDiffItem[] {
    const diffs: ToolDiffItem[] = [];

    const inspectContentNode = (node: unknown): void => {
        if (diffs.length >= MAX_DIFFS_PER_TOOL || !node || typeof node !== "object") return;
        if (Array.isArray(node)) {
            for (const item of node) inspectContentNode(item);
            return;
        }
        const rec = node as Record<string, unknown>;
        if (rec.type === "diff" && typeof rec.newText === "string") {
            const path =
                typeof rec.path === "string" ? rec.path : extractPathFromRawInput(rawInput, projectRoot) ?? "file";
            const oldText = typeof rec.oldText === "string" ? rec.oldText : "";
            diffs.push(buildDiffItem(path, oldText, rec.newText, projectRoot));
        }
    };

    inspectContentNode(content);
    if (diffs.length > 0) return diffs;

    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return diffs;
    const rec = rawInput as Record<string, unknown>;
    const path = extractPathFromRawInput(rec, projectRoot);

    const pairs: Array<[string, string]> = [
        ["Target", "Replacement"],
        ["TargetContent", "ReplacementContent"],
        ["old_string", "new_string"],
        ["oldText", "newText"],
        ["old_text", "new_text"],
    ];
    for (const [oldKey, newKey] of pairs) {
        if (typeof rec[oldKey] === "string" && typeof rec[newKey] === "string") {
            diffs.push(buildDiffItem(path ?? name, rec[oldKey] as string, rec[newKey] as string, projectRoot));
            return diffs;
        }
    }

    if (Array.isArray(rec.ReplacementChunks)) {
        for (const chunk of rec.ReplacementChunks) {
            if (diffs.length >= MAX_DIFFS_PER_TOOL) break;
            if (!chunk || typeof chunk !== "object") continue;
            const c = chunk as Record<string, unknown>;
            if (typeof c.TargetContent === "string" && typeof c.ReplacementContent === "string") {
                diffs.push(buildDiffItem(path ?? name, c.TargetContent, c.ReplacementContent, projectRoot));
            }
        }
        if (diffs.length > 0) return diffs;
    }

    if (path && isWriteLikeTool(name, kind)) {
        for (const contentKey of ["Content", "CodeContent", "content", "text"]) {
            if (typeof rec[contentKey] === "string") {
                diffs.push(buildDiffItem(path, "", rec[contentKey] as string, projectRoot));
                return diffs;
            }
        }
    }

    return diffs;
}

function parseReplayedUserPrompt(rawText: string): {text: string; attachedPaths: string[]} {
    const attachedPaths: string[] = [];
    let remaining = rawText;
    const blockRe = /^\s*<attached_file\s+path="([^"]+)"(?:\s+[^>]*)?(?:\/>|>[\s\S]*?<\/attached_file>)\s*/;
    for (;;) {
        const m = blockRe.exec(remaining);
        if (!m) break;
        if (m[1]) attachedPaths.push(m[1]);
        remaining = remaining.slice(m[0].length);
    }
    return {
        text: remaining.trimStart() || rawText,
        attachedPaths,
    };
}

function estimateBase64Bytes(base64: string): number {
    const clean = base64.replace(/\s+/g, "");
    const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export class AgySessionManager {
    #deps: SessionManagerDeps;
    #client: AcpClient | null = null;
    #connectPromise: Promise<WriterSnapshot> | null = null;
    #connectSeq = 0;
    #dispatching = false;
    #disposed = false;
    #revision = 1;
    #msgCounter = 0;
    #attachCounter = 0;
    #queueCounter = 0;

    #connected = false;
    #connecting = false;
    #activeSessionId: string | null = null;
    #loadingSessionId: string | null = null;
    #sessionTitle: string | null = null;
    #turnStatus: WriterMeta["turnStatus"] = "idle";
    #lastError: string | null = null;
    #currentModelId: string | null = null;
    #availableModels: Array<{readonly id: string; readonly name: string}> = [];
    #currentModeId: string | null = null;
    #availableModes: Array<{readonly id: string; readonly name: string; readonly description?: string}> = [];
    #currentThoughtLevel: string | null = null;
    #thoughtLevelOptions: ConfigOptionValue[] = [];
    #availableCommands: AvailableCommand[] = [];
    #usage: {readonly used: number; readonly size: number} | null = null;
    #rawSessions: AcpListSessionEntry[] = [];
    #sessions: SessionSummary[] = [];

    #messages: ChatMessage[] = [];
    #activeAssistantId: string | null = null;
    #activeTurnStartedAt = 0;
    #replayRole: "user" | "assistant" | null = null;
    #pendingPermissions: Array<{
        readonly rawId: string | number;
        readonly payload: PendingPermission;
    }> = [];

    #stagedImages = new Map<string, StagedImageEntry>();
    #queuedMessages: InternalQueuedMessage[] = [];
    #lastBrowserStickersPrompt: string | null = null;
    #rulesLoaded: RulesLoadedInfo = {userRules: false, bookRules: false};

    #savedRecord: BookAgentRecord = {
        activeSessionId: null,
        preferredModelId: null,
        preferredModeId: null,
        hiddenSessionIds: [],
        customTitles: [],
    };

    constructor(deps: SessionManagerDeps) {
        this.#deps = deps;
    }

    getSnapshot(): WriterSnapshot {
        // Keep newest diffs intact while trimming older diffs if total diff payload approaches WS frame limits
        let remainingDiffBudget = MAX_SNAPSHOT_DIFF_BUDGET_CHARS;
        const clonedMessages: ChatMessage[] = new Array(this.#messages.length);
        for (let i = this.#messages.length - 1; i >= 0; i -= 1) {
            const m = this.#messages[i];
            const toolCalls: ToolCallItem[] = new Array(m.toolCalls.length);
            for (let j = m.toolCalls.length - 1; j >= 0; j -= 1) {
                const t = m.toolCalls[j];
                let clonedDiffs: ToolDiffItem[] | undefined;
                if (t.diffs && t.diffs.length > 0) {
                    clonedDiffs = t.diffs.map((d) => {
                        const cost = d.oldText.length + d.newText.length;
                        if (remainingDiffBudget >= cost) {
                            remainingDiffBudget -= cost;
                            return {...d};
                        }
                        if (remainingDiffBudget > 1024) {
                            const half = Math.floor(remainingDiffBudget / 2);
                            remainingDiffBudget = 0;
                            return {
                                ...d,
                                oldText: truncateText(d.oldText, half),
                                newText: truncateText(d.newText, half),
                            };
                        }
                        remainingDiffBudget = 0;
                        return {
                            ...d,
                            oldText: "",
                            newText: "(历史修改对比已省略以控制传输体积)",
                        };
                    });
                }
                toolCalls[j] = {
                    ...t,
                    ...(t.locations ? {locations: [...t.locations]} : {}),
                    ...(clonedDiffs ? {diffs: clonedDiffs} : {}),
                };
            }
            clonedMessages[i] = {
                ...m,
                ...(m.attachedPaths ? {attachedPaths: [...m.attachedPaths]} : {}),
                ...(m.images ? {images: m.images.map((img) => ({...img}))} : {}),
                toolCalls,
            };
        }

        const activePerm = this.#pendingPermissions[0]?.payload ?? null;
        return {
            revision: this.#revision,
            meta: this.#buildMeta(),
            messages: clonedMessages,
            pendingPermission: activePerm
                ? {
                      ...activePerm,
                      ...(activePerm.diff ? {diff: {...activePerm.diff}} : {}),
                  }
                : null,
        };
    }

    #buildMeta(): WriterMeta {
        const queued: QueuedMessage[] = this.#queuedMessages.map((q) => ({
            queueId: q.queueId,
            text: q.text,
            attachedPaths: [...q.attachedPaths],
            imageCount: q.imageAttachments.length,
            createdAt: q.createdAt,
        }));
        const mcpEnabled = (this.#deps.getMcpServers?.().length ?? 0) > 0;
        const worldToolsEnabled = mcpEnabled && Boolean(this.#deps.isWorldToolsEnabled?.());
        return {
            connected: this.#connected,
            connecting: this.#connecting,
            projectRoot: this.#deps.projectRoot,
            activeSessionId: this.#activeSessionId,
            sessionTitle: this.#sessionTitle,
            turnStatus: this.#turnStatus,
            lastError: this.#lastError,
            currentModelId: this.#currentModelId,
            availableModels: [...this.#availableModels],
            currentModeId: this.#currentModeId,
            availableModes: [...this.#availableModes],
            currentThoughtLevel: this.#currentThoughtLevel,
            thoughtLevelOptions: [...this.#thoughtLevelOptions],
            availableCommands: [...this.#availableCommands],
            queuedMessages: queued,
            rulesLoaded: {...this.#rulesLoaded},
            mcpEnabled,
            worldToolsEnabled,
            usage: this.#usage ? {...this.#usage} : null,
            sessions: [...this.#sessions],
        };
    }

    #bumpRevision(): number {
        this.#revision += 1;
        return this.#revision;
    }

    #emitMeta(): void {
        const revision = this.#bumpRevision();
        this.#deps.emitEvent({
            kind: "meta",
            revision,
            meta: this.#buildMeta(),
        });
    }

    #emitSnapshot(): void {
        this.#bumpRevision();
        this.#deps.emitEvent({
            kind: "snapshot",
            snapshot: this.getSnapshot(),
        });
    }

    #nextMessageId(prefix: string): string {
        this.#msgCounter += 1;
        return `${prefix}-${String(Date.now())}-${String(this.#msgCounter)}`;
    }

    #customTitleMap(): Map<string, string> {
        const map = new Map<string, string>();
        for (const item of this.#savedRecord.customTitles ?? []) {
            if (item.sessionId && item.title.trim()) {
                map.set(item.sessionId, item.title.trim());
            }
        }
        return map;
    }

    #hiddenSessionSet(): Set<string> {
        return new Set(this.#savedRecord.hiddenSessionIds ?? []);
    }

    #currentModelLabel(): string | undefined {
        if (!this.#currentModelId) return undefined;
        const found = this.#availableModels.find((m) => m.id === this.#currentModelId);
        return found?.name ?? this.#currentModelId;
    }

    async #persistState(): Promise<void> {
        try {
            const next: BookAgentRecord = {
                activeSessionId: this.#activeSessionId,
                preferredModelId: this.#currentModelId ?? this.#savedRecord.preferredModelId,
                preferredModeId: this.#currentModeId ?? this.#savedRecord.preferredModeId,
                ...(this.#savedRecord.hiddenSessionIds && this.#savedRecord.hiddenSessionIds.length > 0
                    ? {hiddenSessionIds: [...this.#savedRecord.hiddenSessionIds]}
                    : {}),
                ...(this.#savedRecord.customTitles && this.#savedRecord.customTitles.length > 0
                    ? {customTitles: this.#savedRecord.customTitles.map((c) => ({...c}))}
                    : {}),
            };
            this.#savedRecord = next;
            await this.#deps.persistence.save(next);
        } catch (error) {
            this.#deps.logWarn("qwased123.agy-writer.persist-failed", "保存书籍会话状态失败", {
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async #composeSystemPrompt(stickersPromptOverride?: string): Promise<string> {
        const config = this.#deps.getConfig();
        let stickersPrompt = stickersPromptOverride?.trim() || this.#lastBrowserStickersPrompt?.trim() || "";
        if (!stickersPrompt && this.#deps.readStickersPromptFallback) {
            try {
                const fallback = await this.#deps.readStickersPromptFallback();
                if (fallback?.trim()) stickersPrompt = fallback.trim();
            } catch (error) {
                this.#deps.logWarn("qwased123.agy-writer.stickers-fallback-failed", "读取用户表情包提示词失败", {
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        const mcpEnabled = (this.#deps.getMcpServers?.().length ?? 0) > 0;
        if (this.#deps.buildSystemPrompt) {
            const built = await this.#deps.buildSystemPrompt({
                customSystemPrompt: config.systemPrompt,
                stickersPrompt: stickersPrompt || null,
                mcpEnabled,
            });
            this.#rulesLoaded = built.rulesLoaded;
            return built.prompt;
        }

        const sections: string[] = [];
        if (config.systemPrompt.trim()) sections.push(config.systemPrompt.trim());
        if (stickersPrompt) sections.push(stickersPrompt);
        return sections.join("\n\n");
    }

    async connect(force = false, stickersPrompt?: string): Promise<WriterSnapshot> {
        if (this.#disposed) throw new Error("会话管理器已停止");
        if (stickersPrompt !== undefined) {
            this.#lastBrowserStickersPrompt = stickersPrompt.trim() || null;
        }
        if (!force && this.#connected && this.#client && !this.#client.isClosed && this.#activeSessionId) {
            return this.getSnapshot();
        }
        if (force) {
            // Force reconnect must supersede any hung in-flight connect attempt
            this.#connectSeq += 1;
            this.#connectPromise = null;
            this.#teardownClient();
        } else if (this.#connectPromise) {
            return this.#connectPromise;
        }

        const seq = ++this.#connectSeq;
        const attempt = this.#doConnect(seq, force, stickersPrompt).finally(() => {
            if (this.#connectPromise === attempt) {
                this.#connectPromise = null;
            }
        });
        this.#connectPromise = attempt;
        return attempt;
    }

    async #doConnect(seq: number, force: boolean, stickersPrompt?: string): Promise<WriterSnapshot> {
        const isStale = (): boolean => this.#disposed || seq !== this.#connectSeq;

        if (force && this.#client) {
            this.#teardownClient();
        }

        const stored = await this.#deps.persistence.read();
        if (isStale()) return this.getSnapshot();
        if (stored) {
            this.#savedRecord = {
                activeSessionId: stored.activeSessionId,
                preferredModelId: stored.preferredModelId,
                preferredModeId: stored.preferredModeId,
                hiddenSessionIds: stored.hiddenSessionIds ? [...stored.hiddenSessionIds] : [],
                customTitles: stored.customTitles ? stored.customTitles.map((c) => ({...c})) : [],
            };
        }

        if (!this.#client || this.#client.isClosed) {
            this.#connecting = true;
            this.#lastError = null;
            this.#emitMeta();

            try {
                const config = this.#deps.getConfig();
                const factory = this.#deps.spawnTransport ?? spawnAcpTransport;
                const transport = factory(config.agyBinary, this.#deps.projectRoot);
                let client!: AcpClient;
                client = new AcpClient(transport, {
                    onNotification: (method, params) => {
                        if (this.#client !== client) return;
                        this.#handleNotification(method, params);
                    },
                    onRequest: (req) => {
                        if (this.#client !== client) {
                            try {
                                client.respond(req.id, {outcome: {outcome: "cancelled"}});
                            } catch {
                                // ignore stale client respond error
                            }
                            return;
                        }
                        this.#handleServerRequest(req);
                    },
                    onDisconnect: (reason) => {
                        if (this.#client !== client) return;
                        this.#handleDisconnect(reason);
                    },
                });
                this.#client = client;
                await client.initialize();
                if (isStale()) {
                    try {
                        client.close();
                    } catch {
                        // ignore
                    }
                    return this.getSnapshot();
                }
                this.#connected = true;
            } catch (error) {
                if (isStale()) {
                    throw error instanceof Error ? error : new Error(String(error));
                }
                this.#teardownClient();
                const msg = error instanceof Error ? error.message : String(error);
                this.#lastError = msg;
                this.#turnStatus = "error";
                this.#connecting = false;
                this.#emitMeta();
                throw new Error(msg);
            } finally {
                if (!isStale()) {
                    this.#connecting = false;
                }
            }
        }

        await this.#refreshSessionListQuiet();
        if (isStale()) return this.getSnapshot();

        const targetSession = this.#savedRecord.activeSessionId;
        const hidden = this.#hiddenSessionSet();
        if (
            targetSession &&
            !hidden.has(targetSession) &&
            this.#sessions.some((s) => s.sessionId === targetSession) &&
            this.#client &&
            !this.#client.isClosed
        ) {
            try {
                await this.#activateLoadedSession(targetSession, this.#client);
                return this.getSnapshot();
            } catch (error) {
                if (isStale()) return this.getSnapshot();
                this.#deps.logWarn("qwased123.agy-writer.resume-fallback", "恢复上次会话失败，改为新建会话", {
                    sessionId: targetSession,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        if (isStale()) return this.getSnapshot();
        if (!this.#client || this.#client.isClosed) {
            throw new Error(this.#lastError ?? "agy 进程在初始化会话前已断开");
        }
        return this.#createNewSessionOnClient(this.#client, stickersPrompt);
    }

    #cancelAllPendingPermissions(emitEvent: boolean): void {
        if (this.#pendingPermissions.length === 0) return;
        const pending = this.#pendingPermissions;
        this.#pendingPermissions = [];
        for (const item of pending) {
            try {
                this.#client?.respond(item.rawId, {outcome: {outcome: "cancelled"}});
            } catch {
                // ignore
            }
        }
        if (emitEvent) {
            this.#deps.emitEvent({
                kind: "permission",
                revision: this.#bumpRevision(),
                pendingPermission: null,
            });
        }
    }

    #cancelActiveTurnForSwitch(): void {
        this.#cancelAllPendingPermissions(false);
        if (
            (this.#turnStatus === "running" || this.#turnStatus === "waiting_permission") &&
            this.#activeSessionId &&
            this.#client &&
            !this.#client.isClosed
        ) {
            try {
                this.#client.cancel(this.#activeSessionId);
            } catch {
                // ignore
            }
        }
        this.#activeAssistantId = null;
        this.#activeTurnStartedAt = 0;
    }

    async newSession(stickersPrompt?: string): Promise<WriterSnapshot> {
        if (stickersPrompt !== undefined) {
            this.#lastBrowserStickersPrompt = stickersPrompt.trim() || null;
        }
        const client = await this.#ensureClientReady();
        return this.#createNewSessionOnClient(client, stickersPrompt);
    }

    async #createNewSessionOnClient(client: AcpClient, stickersPrompt?: string): Promise<WriterSnapshot> {
        this.#cancelActiveTurnForSwitch();
        const appendedPrompt = await this.#composeSystemPrompt(stickersPrompt);
        const mcpServers = this.#deps.getMcpServers?.() ?? [];
        const result = await client.newSession(this.#deps.projectRoot, appendedPrompt, mcpServers);

        this.#messages = [];
        this.#activeAssistantId = null;
        this.#activeTurnStartedAt = 0;
        this.#pendingPermissions = [];
        this.#queuedMessages = [];
        this.#stagedImages.clear();
        this.#usage = null;
        this.#lastError = null;
        this.#turnStatus = "idle";
        this.#applySessionResult(result, "新对话");

        await this.#applyPreferredModelAndMode(client);
        await this.#persistState();
        await this.#refreshSessionListQuiet();
        this.#emitSnapshot();
        return this.getSnapshot();
    }

    async loadSession(sessionId: string): Promise<WriterSnapshot> {
        const client = await this.#ensureClientReady();
        await this.#activateLoadedSession(sessionId, client);
        return this.getSnapshot();
    }

    async #activateLoadedSession(sessionId: string, existingClient?: AcpClient): Promise<void> {
        const client = existingClient ?? (await this.#ensureClientReady());
        this.#cancelActiveTurnForSwitch();
        this.#messages = [];
        this.#activeAssistantId = null;
        this.#activeTurnStartedAt = 0;
        this.#pendingPermissions = [];
        this.#queuedMessages = [];
        this.#stagedImages.clear();
        this.#usage = null;
        this.#lastError = null;
        this.#turnStatus = "idle";
        this.#loadingSessionId = sessionId;
        this.#replayRole = null;

        try {
            const mcpServers = this.#deps.getMcpServers?.() ?? [];
            const [result, detectedRules] = await Promise.all([
                client.loadSession(sessionId, this.#deps.projectRoot, mcpServers),
                this.#deps.detectRulesLoaded
                    ? this.#deps.detectRulesLoaded().catch(() => this.#rulesLoaded)
                    : Promise.resolve(this.#rulesLoaded),
            ]);
            this.#rulesLoaded = detectedRules;
            const fallbackTitle =
                this.#customTitleMap().get(sessionId) ??
                this.#sessions.find((s) => s.sessionId === sessionId)?.title ??
                "已恢复会话";
            this.#applySessionResult(result, fallbackTitle);
            this.#messages = this.#messages.map((msg) => {
                if (msg.role === "user") {
                    const parsed = parseReplayedUserPrompt(msg.text);
                    return {
                        ...msg,
                        text: parsed.text,
                        ...(parsed.attachedPaths.length > 0 ? {attachedPaths: parsed.attachedPaths} : {}),
                        streaming: false,
                    };
                }
                return {...msg, streaming: false};
            });
        } finally {
            this.#loadingSessionId = null;
            this.#replayRole = null;
        }

        await this.#persistState();
        await this.#refreshSessionListQuiet();
        this.#emitSnapshot();
    }

    async refreshSessions(): Promise<SessionSummary[]> {
        const client = await this.#ensureClientReady();
        const res = await client.listSessions(this.#deps.projectRoot);
        this.#rawSessions = [...(res.sessions ?? [])];
        this.#rebuildSessionSummaries();
        this.#emitMeta();
        return [...this.#sessions];
    }

    async renameSession(sessionId: string, rawTitle: string): Promise<WriterSnapshot> {
        const title = rawTitle.trim();
        if (!title) throw new Error("会话标题不能为空");
        const existing = (this.#savedRecord.customTitles ?? []).filter((c) => c.sessionId !== sessionId);
        const nextCustomTitles: CustomSessionTitle[] = [...existing, {sessionId, title}];
        this.#savedRecord = {...this.#savedRecord, customTitles: nextCustomTitles};
        if (this.#activeSessionId === sessionId) {
            this.#sessionTitle = title;
        }
        this.#rebuildSessionSummaries();
        await this.#persistState();
        this.#emitMeta();
        return this.getSnapshot();
    }

    async setSessionArchived(sessionId: string, archived: boolean): Promise<WriterSnapshot> {
        const hidden = this.#hiddenSessionSet();
        if (archived) {
            hidden.add(sessionId);
        } else {
            hidden.delete(sessionId);
        }
        this.#savedRecord = {...this.#savedRecord, hiddenSessionIds: [...hidden]};
        this.#rebuildSessionSummaries();
        await this.#persistState();
        this.#emitMeta();
        return this.getSnapshot();
    }

    stageImage(input: {
        readonly dataBase64: string;
        readonly mimeType: string;
        readonly fileName: string;
    }): ChatImageAttachment {
        const mime = input.mimeType.trim().toLowerCase();
        if (!ALLOWED_IMAGE_MIMES.has(mime)) {
            throw new Error(`INVALID_IMAGE:不支持的图片格式 ${mime}`);
        }
        const cleanBase64 = input.dataBase64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
        if (!cleanBase64) {
            throw new Error("INVALID_IMAGE:图片内容为空");
        }
        const byteSize = estimateBase64Bytes(cleanBase64);
        if (byteSize > MAX_STAGED_IMAGE_BYTES) {
            throw new Error(
                `TOO_LARGE:压缩后图片仍超过 ${String(Math.round(MAX_STAGED_IMAGE_BYTES / 1024))} KB 上限`,
            );
        }
        if (this.#stagedImages.size >= MAX_STAGED_IMAGES) {
            const pinnedIds = new Set<string>();
            for (const q of this.#queuedMessages) {
                for (const img of q.imageAttachments) {
                    pinnedIds.add(img.attachmentId);
                }
            }
            let evicted = false;
            for (const key of this.#stagedImages.keys()) {
                if (!pinnedIds.has(key)) {
                    this.#stagedImages.delete(key);
                    evicted = true;
                    break;
                }
            }
            if (!evicted) {
                throw new Error("TOO_LARGE:排队中的图片数量已达上限，请等待发送或取消部分排队消息");
            }
        }
        this.#attachCounter += 1;
        const attachmentId = `img-${String(Date.now())}-${String(this.#attachCounter)}`;
        const fileName = input.fileName.trim() || `image-${String(this.#attachCounter)}.png`;
        this.#stagedImages.set(attachmentId, {
            attachmentId,
            fileName,
            mimeType: mime,
            dataBase64: cleanBase64,
            byteSize,
        });
        return {
            attachmentId,
            fileName,
            mimeType: mime,
            byteSize,
        };
    }

    removeStagedImage(attachmentId: string): boolean {
        return this.#stagedImages.delete(attachmentId);
    }

    async sendPrompt(
        text: string,
        attachedPaths?: ReadonlyArray<string>,
        options?: {
            readonly imageAttachments?: ReadonlyArray<ChatImageAttachment>;
            readonly queueIfBusy?: boolean;
            readonly stickersPrompt?: string;
        },
    ): Promise<{
        readonly messageId: string;
        readonly sessionId: string;
        readonly queued?: boolean;
        readonly queueId?: string;
        readonly handledLocally?: boolean;
    }> {
        const trimmed = text.trim();
        const images = [...(options?.imageAttachments ?? [])];
        if (!trimmed && images.length === 0) {
            throw new Error("INVALID_INPUT:请输入内容或附带图片");
        }

        const cleanPaths = [...new Set((attachedPaths ?? []).map((p) => p.trim()).filter(Boolean))];

        const isTurnBusy =
            this.#dispatching || this.#turnStatus === "running" || this.#turnStatus === "waiting_permission";

        // Handle local slash commands when idle and without images/files
        if (trimmed.startsWith("/") && images.length === 0 && cleanPaths.length === 0 && !isTurnBusy) {
            const localHandled = await this.#tryHandleLocalSlashCommand(trimmed, options?.stickersPrompt);
            if (localHandled) {
                return {
                    messageId: "",
                    sessionId: this.#activeSessionId ?? "",
                    handledLocally: true,
                };
            }
        }

        if (isTurnBusy) {
            if (options?.queueIfBusy === true) {
                if (this.#queuedMessages.length >= MAX_QUEUED_MESSAGES) {
                    throw new Error("BUSY");
                }
                this.#queueCounter += 1;
                const queueId = `q-${String(Date.now())}-${String(this.#queueCounter)}`;
                this.#queuedMessages.push({
                    queueId,
                    text: trimmed,
                    attachedPaths: cleanPaths,
                    imageAttachments: images,
                    createdAt: Date.now(),
                });
                this.#emitMeta();
                return {
                    messageId: "",
                    sessionId: this.#activeSessionId ?? "",
                    queued: true,
                    queueId,
                };
            }
            throw new Error("BUSY");
        }

        this.#dispatching = true;
        try {
            if (!this.#connected || !this.#client || this.#client.isClosed || !this.#activeSessionId) {
                await this.connect(false, options?.stickersPrompt);
            }
            const client = this.#client;
            const sessionId = this.#activeSessionId;
            if (!client || client.isClosed || !sessionId) {
                throw new Error("ACP 会话未就绪");
            }

            return await this.#dispatchPromptNow(client, sessionId, trimmed, cleanPaths, images);
        } finally {
            this.#dispatching = false;
        }
    }

    async #tryHandleLocalSlashCommand(
        trimmed: string,
        stickersPrompt?: string,
    ): Promise<boolean> {
        const spaceIdx = trimmed.indexOf(" ");
        const cmd = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).toLowerCase();
        const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

        if (cmd === "new") {
            await this.newSession(stickersPrompt);
            return true;
        }
        if (cmd === "plan") {
            const planMode = this.#availableModes.find((m) => m.id === "plan");
            if (planMode) {
                await this.setMode(planMode.id);
                return true;
            }
            return false;
        }
        if (cmd === "mode" && arg) {
            const target = this.#availableModes.find(
                (m) => m.id.toLowerCase() === arg.toLowerCase() || m.name.toLowerCase() === arg.toLowerCase(),
            );
            if (!target) {
                throw new Error(`INVALID_INPUT:未找到执行模式 "${arg}"`);
            }
            await this.setMode(target.id);
            return true;
        }
        if (cmd === "rename" && arg) {
            if (!this.#activeSessionId) return false;
            await this.renameSession(this.#activeSessionId, arg);
            return true;
        }
        return false;
    }

    async #dispatchPromptNow(
        client: AcpClient,
        sessionId: string,
        text: string,
        cleanPaths: string[],
        images: ChatImageAttachment[],
    ): Promise<{readonly messageId: string; readonly sessionId: string}> {
        const effectiveText = text || "请查看我发送的图片。";
        const fullPromptText = await this.#composePromptWithAttachments(effectiveText, cleanPaths);

        // Guard against session switch / disconnect while reading attached workspace files
        if (this.#disposed || this.#client !== client || client.isClosed || this.#activeSessionId !== sessionId) {
            throw new Error("会话已切换或连接已断开，请重试");
        }

        const blocks: AcpPromptBlock[] = [];
        const resolvedImages: ChatImageAttachment[] = [];
        for (const img of images) {
            const staged = this.#stagedImages.get(img.attachmentId);
            if (!staged) continue;
            this.#stagedImages.delete(img.attachmentId);
            blocks.push({
                type: "image",
                data: staged.dataBase64,
                mimeType: staged.mimeType,
            });
            resolvedImages.push({
                attachmentId: staged.attachmentId,
                fileName: staged.fileName,
                mimeType: staged.mimeType,
                byteSize: staged.byteSize,
                ...(img.thumbDataUrl ? {thumbDataUrl: img.thumbDataUrl} : {}),
            });
        }
        if (!text && resolvedImages.length === 0 && cleanPaths.length === 0) {
            throw new Error("INVALID_INPUT:图片附件已失效，请重新添加后再发送");
        }
        blocks.push({type: "text", text: fullPromptText});

        const now = Date.now();
        const userMsg: ChatMessage = {
            id: this.#nextMessageId("user"),
            role: "user",
            text,
            thoughts: "",
            toolCalls: [],
            streaming: false,
            stopReason: null,
            createdAt: now,
            ...(cleanPaths.length > 0 ? {attachedPaths: cleanPaths} : {}),
            ...(resolvedImages.length > 0 ? {images: resolvedImages} : {}),
        };
        const assistantId = this.#nextMessageId("asst");
        const modelLabel = this.#currentModelLabel();
        const assistantMsg: ChatMessage = {
            id: assistantId,
            role: "assistant",
            text: "",
            thoughts: "",
            toolCalls: [],
            streaming: true,
            stopReason: null,
            createdAt: now,
            ...(modelLabel ? {modelLabel} : {}),
        };

        this.#messages.push(userMsg, assistantMsg);
        this.#activeAssistantId = assistantId;
        this.#activeTurnStartedAt = now;
        this.#turnStatus = "running";
        this.#lastError = null;

        this.#deps.emitEvent({kind: "message_upsert", revision: this.#bumpRevision(), message: userMsg});
        this.#deps.emitEvent({kind: "message_upsert", revision: this.#bumpRevision(), message: assistantMsg});
        this.#emitMeta();

        void this.#runPromptTurn(client, sessionId, assistantId, blocks);
        return {messageId: assistantId, sessionId};
    }

    cancelQueuedMessage(queueId: string): WriterSnapshot {
        const target = this.#queuedMessages.find((q) => q.queueId === queueId);
        if (target) {
            for (const img of target.imageAttachments) {
                this.#stagedImages.delete(img.attachmentId);
            }
            this.#queuedMessages = this.#queuedMessages.filter((q) => q.queueId !== queueId);
            this.#emitMeta();
        }
        return this.getSnapshot();
    }

    popQueuedMessage(queueId: string): {
        readonly found: boolean;
        readonly text: string;
        readonly attachedPaths: string[];
        readonly imageAttachments: ChatImageAttachment[];
        readonly snapshot: WriterSnapshot;
    } {
        const idx = this.#queuedMessages.findIndex((q) => q.queueId === queueId);
        if (idx === -1) {
            return {found: false, text: "", attachedPaths: [], imageAttachments: [], snapshot: this.getSnapshot()};
        }
        const [item] = this.#queuedMessages.splice(idx, 1);
        const retainedImages = item.imageAttachments
            .filter((img) => this.#stagedImages.has(img.attachmentId))
            .map((img) => ({...img}));
        this.#emitMeta();
        return {
            found: true,
            text: item.text,
            attachedPaths: [...item.attachedPaths],
            imageAttachments: retainedImages,
            snapshot: this.getSnapshot(),
        };
    }

    async #runPromptTurn(
        client: AcpClient,
        sessionId: string,
        assistantId: string,
        blocks: ReadonlyArray<AcpPromptBlock>,
    ): Promise<void> {
        let shouldDrainQueue = false;
        let isStillActiveTurn = false;
        try {
            const res = await client.prompt(sessionId, blocks);
            const target = this.#messages.find((m) => m.id === assistantId);
            const durationMs =
                this.#activeTurnStartedAt > 0 ? Math.max(0, Date.now() - this.#activeTurnStartedAt) : undefined;
            if (target) {
                const updated: ChatMessage = {
                    ...target,
                    streaming: false,
                    stopReason: res.stopReason ?? "end_turn",
                    ...(durationMs !== undefined ? {durationMs} : {}),
                };
                this.#replaceMessage(updated);
                this.#deps.emitEvent({
                    kind: "message_upsert",
                    revision: this.#bumpRevision(),
                    message: updated,
                });
            }
            if (this.#activeAssistantId === assistantId) {
                isStillActiveTurn = true;
                this.#activeAssistantId = null;
                this.#activeTurnStartedAt = 0;
                this.#cancelAllPendingPermissions(true);
                shouldDrainQueue = res.stopReason !== "cancelled" && this.#queuedMessages.length > 0;
                if (!shouldDrainQueue) {
                    this.#turnStatus = "idle";
                    this.#emitMeta();
                }
            }
            if (isStillActiveTurn && this.#client === client && !client.isClosed) {
                await this.#refreshSessionListQuiet();
                if (!shouldDrainQueue) {
                    this.#emitMeta();
                }
            }
        } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            const target = this.#messages.find((m) => m.id === assistantId);
            const durationMs =
                this.#activeTurnStartedAt > 0 ? Math.max(0, Date.now() - this.#activeTurnStartedAt) : undefined;
            if (target) {
                const updated: ChatMessage = {
                    ...target,
                    text: target.text || `[错误] ${errMsg}`,
                    streaming: false,
                    stopReason: "error",
                    ...(durationMs !== undefined ? {durationMs} : {}),
                };
                this.#replaceMessage(updated);
                this.#deps.emitEvent({
                    kind: "message_upsert",
                    revision: this.#bumpRevision(),
                    message: updated,
                });
            }
            if (this.#activeAssistantId === assistantId) {
                this.#activeAssistantId = null;
                this.#activeTurnStartedAt = 0;
                this.#cancelAllPendingPermissions(true);
                this.#lastError = errMsg;
                this.#turnStatus = "error";
                this.#emitMeta();
            }
        }

        if (shouldDrainQueue) {
            this.#dispatching = true;
            try {
                let dispatchedNext = false;
                while (
                    !this.#disposed &&
                    this.#queuedMessages.length > 0 &&
                    this.#client === client &&
                    !client.isClosed &&
                    this.#activeSessionId === sessionId
                ) {
                    const next = this.#queuedMessages.shift()!;
                    this.#emitMeta();
                    try {
                        if (
                            next.text.startsWith("/") &&
                            next.attachedPaths.length === 0 &&
                            next.imageAttachments.length === 0
                        ) {
                            const handledLocally = await this.#tryHandleLocalSlashCommand(next.text);
                            if (handledLocally) {
                                continue;
                            }
                        }
                        if (
                            this.#disposed ||
                            this.#client !== client ||
                            client.isClosed ||
                            this.#activeSessionId !== sessionId
                        ) {
                            break;
                        }
                        await this.#dispatchPromptNow(
                            client,
                            sessionId,
                            next.text,
                            next.attachedPaths,
                            next.imageAttachments,
                        );
                        dispatchedNext = true;
                        break;
                    } catch (error) {
                        const msg = error instanceof Error ? error.message : String(error);
                        if (msg.startsWith("INVALID_INPUT:")) {
                            // Skip invalidated queued item (e.g. evicted images) and continue draining
                            continue;
                        }
                        this.#lastError = msg;
                        this.#turnStatus = "error";
                        this.#emitMeta();
                        dispatchedNext = true;
                        break;
                    }
                }
                if (!dispatchedNext && !this.#disposed && this.#activeAssistantId === null && this.#turnStatus === "running") {
                    this.#turnStatus = "idle";
                    this.#emitMeta();
                }
            } finally {
                this.#dispatching = false;
            }
        }
    }

    async cancelTurn(): Promise<boolean> {
        if (!this.#client || this.#client.isClosed || !this.#activeSessionId) return false;
        this.#cancelAllPendingPermissions(true);
        this.#client.cancel(this.#activeSessionId);
        return true;
    }

    async replyPermission(requestId: string, optionId: string): Promise<boolean> {
        if (!this.#client || this.#client.isClosed) return false;
        const idx = this.#pendingPermissions.findIndex((p) => p.payload.requestId === requestId);
        if (idx === -1) {
            return false;
        }
        const [entry] = this.#pendingPermissions.splice(idx, 1);
        const nextPending = this.#pendingPermissions[0]?.payload ?? null;
        this.#turnStatus = nextPending ? "waiting_permission" : "running";
        this.#client.respond(entry.rawId, {
            outcome: {
                outcome: "selected",
                optionId,
            },
        });
        this.#deps.emitEvent({
            kind: "permission",
            revision: this.#bumpRevision(),
            pendingPermission: nextPending,
        });
        this.#emitMeta();
        return true;
    }

    async setModel(modelId: string): Promise<WriterSnapshot> {
        const client = await this.#ensureClientReady();
        const sessionId = this.#activeSessionId;
        if (!sessionId) throw new Error("无活动会话");
        await client.setModel(sessionId, modelId);
        this.#currentModelId = modelId;
        this.#savedRecord = {...this.#savedRecord, preferredModelId: modelId};
        await this.#persistState();
        this.#emitMeta();
        return this.getSnapshot();
    }

    async setMode(modeId: string): Promise<WriterSnapshot> {
        const client = await this.#ensureClientReady();
        const sessionId = this.#activeSessionId;
        if (!sessionId) throw new Error("无活动会话");
        await client.setMode(sessionId, modeId);
        this.#currentModeId = modeId;
        this.#savedRecord = {...this.#savedRecord, preferredModeId: modeId};
        await this.#persistState();
        this.#emitMeta();
        return this.getSnapshot();
    }

    async setConfigOption(configId: string, value: string): Promise<WriterSnapshot> {
        const client = await this.#ensureClientReady();
        const sessionId = this.#activeSessionId;
        if (!sessionId) throw new Error("无活动会话");
        const res = await client.setConfigOption(sessionId, configId, value);
        if (res && Array.isArray(res.configOptions)) {
            this.#syncConfigOptions(res.configOptions);
        } else if (configId === "thought_level") {
            this.#currentThoughtLevel = value;
        }
        await this.#persistState();
        this.#emitMeta();
        return this.getSnapshot();
    }

    dispose(): void {
        this.#disposed = true;
        this.#stagedImages.clear();
        this.#queuedMessages = [];
        this.#teardownClient();
    }

    async #ensureClientReady(): Promise<AcpClient> {
        if (!this.#client || this.#client.isClosed || !this.#connected) {
            await this.connect();
        }
        if (!this.#client || this.#client.isClosed) {
            throw new Error(this.#lastError ?? "无法连接到 agy ACP 服务");
        }
        return this.#client;
    }

    #teardownClient(): void {
        const oldClient = this.#client;
        // Clear reference first so async exit callbacks from oldClient are ignored
        this.#client = null;
        if (oldClient) {
            try {
                oldClient.close();
            } catch {
                // ignore
            }
        }
        this.#connected = false;
        this.#connecting = false;
        this.#pendingPermissions = [];
        this.#activeAssistantId = null;
        this.#activeTurnStartedAt = 0;
    }

    #applySessionResult(result: AcpSessionResult, fallbackTitle: string): void {
        this.#activeSessionId = result.sessionId;
        const customTitle = this.#customTitleMap().get(result.sessionId);
        this.#sessionTitle = customTitle ?? fallbackTitle;
        if (result.models) {
            this.#availableModels = result.models.availableModels.map((m) => ({
                id: m.modelId,
                name: m.name,
            }));
            this.#currentModelId = result.models.currentModelId;
        }
        if (result.modes) {
            this.#availableModes = result.modes.availableModes.map((m) => ({
                id: m.id,
                name: m.name,
                ...(m.description ? {description: m.description} : {}),
            }));
            this.#currentModeId = result.modes.currentModeId;
        }
        if (result.configOptions) {
            this.#syncConfigOptions(result.configOptions);
        }
    }

    async #applyPreferredModelAndMode(client: AcpClient): Promise<void> {
        const sessionId = this.#activeSessionId;
        if (!sessionId) return;
        const config = this.#deps.getConfig();

        const targetModel = this.#savedRecord.preferredModelId || config.defaultModel.trim();
        if (
            targetModel &&
            targetModel !== this.#currentModelId &&
            this.#availableModels.some((m) => m.id === targetModel)
        ) {
            try {
                await client.setModel(sessionId, targetModel);
                this.#currentModelId = targetModel;
            } catch (error) {
                this.#deps.logWarn("qwased123.agy-writer.set-model-failed", "应用默认模型失败", {
                    modelId: targetModel,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }

        const targetMode = this.#savedRecord.preferredModeId || config.defaultMode;
        if (
            targetMode &&
            targetMode !== this.#currentModeId &&
            this.#availableModes.some((m) => m.id === targetMode)
        ) {
            try {
                await client.setMode(sessionId, targetMode);
                this.#currentModeId = targetMode;
            } catch (error) {
                this.#deps.logWarn("qwased123.agy-writer.set-mode-failed", "应用默认模式失败", {
                    modeId: targetMode,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    async #refreshSessionListQuiet(): Promise<void> {
        if (!this.#client || this.#client.isClosed) return;
        try {
            const res = await this.#client.listSessions(this.#deps.projectRoot);
            this.#rawSessions = [...(res.sessions ?? [])];
            this.#rebuildSessionSummaries();
        } catch {
            // listSessions failure should not abort primary workflow
        }
    }

    #rebuildSessionSummaries(): void {
        const customMap = this.#customTitleMap();
        const hiddenSet = this.#hiddenSessionSet();

        this.#sessions = this.#rawSessions
            .filter((entry) => {
                if (!entry.cwd) return false;
                return isSameProjectRoot(entry.cwd, this.#deps.projectRoot);
            })
            .map((entry) => {
                const custom = customMap.get(entry.sessionId);
                const archived = hiddenSet.has(entry.sessionId);
                return {
                    sessionId: entry.sessionId,
                    title: custom ?? (entry.title?.trim() || entry.sessionId.slice(0, 8)),
                    updatedAt: entry.updatedAt ?? "",
                    ...(archived ? {archived: true} : {}),
                    ...(custom ? {customTitle: true} : {}),
                };
            })
            .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
            .slice(0, 80);

        if (this.#activeSessionId) {
            const customActive = customMap.get(this.#activeSessionId);
            if (customActive) {
                this.#sessionTitle = customActive;
            } else {
                const current = this.#sessions.find((s) => s.sessionId === this.#activeSessionId);
                if (current && current.title) {
                    this.#sessionTitle = current.title;
                }
            }
        }
    }

    async #composePromptWithAttachments(text: string, paths: ReadonlyArray<string>): Promise<string> {
        if (paths.length === 0) return text;
        const blocks: string[] = [];
        for (const relPath of paths) {
            const safeAttrPath = relPath.replace(/"/g, "&quot;");
            try {
                const content = await this.#deps.readWorkspaceFile(relPath);
                if (content === null) {
                    blocks.push(`<attached_file path="${safeAttrPath}" note="无法读取原文，如需查看请使用读取工具"/>`);
                } else {
                    const safeContent = content.replace(/<\/attached_file\s*>/gi, "</attached_file\u200b>");
                    if (safeContent.length > MAX_ATTACH_CHARS) {
                        blocks.push(
                            `<attached_file path="${safeAttrPath}" truncated="true" total_chars="${String(content.length)}">\n${safeContent.slice(0, MAX_ATTACH_CHARS)}\n</attached_file>`,
                        );
                    } else {
                        blocks.push(`<attached_file path="${safeAttrPath}">\n${safeContent}\n</attached_file>`);
                    }
                }
            } catch {
                blocks.push(`<attached_file path="${safeAttrPath}" note="读取异常，如需查看请用工具"/>`);
            }
        }
        return `${blocks.join("\n\n")}\n\n${text}`;
    }

    #handleServerRequest(req: AcpServerRequest): void {
        if (req.method !== "session/request_permission") {
            this.#client?.respondError(req.id, -32601, `Unsupported client method: ${req.method}`);
            return;
        }
        const params = req.params as AcpPermissionRequestParams | undefined;
        if (!params || (params.sessionId !== this.#activeSessionId && this.#activeSessionId !== null)) {
            this.#client?.respond(req.id, {outcome: {outcome: "cancelled"}});
            return;
        }
        const toolCall = params.toolCall ?? {};
        const name = toolCall.name ?? "tool";
        const kind = toolCall.kind ?? "other";
        const extractedDiffs = extractToolDiffs(toolCall.content, toolCall.rawInput, name, kind, this.#deps.projectRoot);
        const pending: PendingPermission = {
            requestId: `${String(req.id)}-${String(Date.now())}`,
            sessionId: params.sessionId,
            toolCallId: toolCall.toolCallId ?? "unknown",
            name,
            title: toolCall.title ?? name ?? "操作确认",
            kind,
            rawInputJson: summarizeUnknown(toolCall.rawInput),
            ...(extractedDiffs[0] ? {diff: extractedDiffs[0]} : {}),
            options: (params.options ?? []).map((o) => ({
                optionId: o.optionId,
                name: o.name,
                kind: o.kind,
            })),
        };
        const wasEmpty = this.#pendingPermissions.length === 0;
        this.#pendingPermissions.push({rawId: req.id, payload: pending});
        this.#turnStatus = "waiting_permission";
        if (wasEmpty) {
            this.#deps.emitEvent({
                kind: "permission",
                revision: this.#bumpRevision(),
                pendingPermission: pending,
            });
            this.#emitMeta();
        }
    }

    #handleNotification(method: string, params: unknown): void {
        if (method !== "session/update") return;
        const p = params as {readonly sessionId?: string; readonly update?: Record<string, unknown>} | undefined;
        if (!p || !p.update) return;

        const targetSid = this.#loadingSessionId ?? this.#activeSessionId;
        if (targetSid && p.sessionId && p.sessionId !== targetSid) return;

        const update = p.update;
        const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

        switch (kind) {
            case "user_message_chunk": {
                if (!this.#loadingSessionId) break;
                const delta = extractChunkText(update.content);
                if (!delta) break;
                this.#appendReplayMessage("user", "text", delta);
                break;
            }
            case "agent_message_chunk": {
                const delta = extractChunkText(update.content);
                if (!delta) break;
                if (this.#loadingSessionId) {
                    this.#appendReplayMessage("assistant", "text", delta);
                    break;
                }
                const targetId = this.#activeAssistantId;
                if (!targetId) break;
                const msg = this.#messages.find((m) => m.id === targetId);
                if (!msg) break;
                this.#replaceMessage({...msg, text: msg.text + delta});
                this.#deps.emitEvent({
                    kind: "text_delta",
                    revision: this.#bumpRevision(),
                    messageId: targetId,
                    channel: "text",
                    delta,
                });
                break;
            }
            case "agent_thought_chunk": {
                const delta = extractChunkText(update.content);
                if (!delta) break;
                if (this.#loadingSessionId) {
                    this.#appendReplayMessage("assistant", "thought", delta);
                    break;
                }
                const targetId = this.#activeAssistantId;
                if (!targetId) break;
                const msg = this.#messages.find((m) => m.id === targetId);
                if (!msg) break;
                this.#replaceMessage({...msg, thoughts: msg.thoughts + delta});
                this.#deps.emitEvent({
                    kind: "text_delta",
                    revision: this.#bumpRevision(),
                    messageId: targetId,
                    channel: "thought",
                    delta,
                });
                break;
            }
            case "tool_call":
            case "tool_call_update": {
                const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
                if (!toolCallId) break;
                const targetId = this.#loadingSessionId
                    ? this.#ensureReplayAssistant()
                    : this.#activeAssistantId;
                if (!targetId) break;
                const msg = this.#messages.find((m) => m.id === targetId);
                if (!msg) break;

                const existing = msg.toolCalls.find((t) => t.toolCallId === toolCallId);
                const toolName = typeof update.name === "string" ? update.name : existing?.name ?? "tool";
                const toolKind = typeof update.kind === "string" ? update.kind : existing?.kind ?? "other";
                const status = typeof update.status === "string" ? update.status : existing?.status ?? "pending";
                const now = Date.now();
                const isDoneStatus = status !== "pending" && status !== "in_progress";

                const newLocations = extractLocations(update.locations, update.rawInput, this.#deps.projectRoot);
                const locations =
                    newLocations.length > 0
                        ? [...new Set([...(existing?.locations ?? []), ...newLocations])]
                        : existing?.locations;

                const extractedDiffs = extractToolDiffs(
                    update.content,
                    update.rawInput,
                    toolName,
                    toolKind,
                    this.#deps.projectRoot,
                );
                const diffs = extractedDiffs.length > 0 ? extractedDiffs : existing?.diffs;

                const nextOutput =
                    update.rawOutput !== undefined
                        ? summarizeUnknown(update.rawOutput)
                        : update.content !== undefined
                          ? truncateText(extractChunkText(update.content))
                          : "";

                const nextItem: ToolCallItem = {
                    toolCallId,
                    name: toolName,
                    title: typeof update.title === "string" ? update.title : existing?.title ?? "工具调用",
                    kind: toolKind,
                    status,
                    inputSummary:
                        update.rawInput !== undefined ? summarizeUnknown(update.rawInput) : existing?.inputSummary ?? "",
                    outputSummary: nextOutput || existing?.outputSummary || "",
                    ...(locations && locations.length > 0 ? {locations} : {}),
                    ...(diffs && diffs.length > 0 ? {diffs} : {}),
                    startedAt: existing?.startedAt ?? now,
                    ...(isDoneStatus ? {finishedAt: existing?.finishedAt ?? now} : {}),
                };

                const nextToolCalls = existing
                    ? msg.toolCalls.map((t) => (t.toolCallId === toolCallId ? nextItem : t))
                    : [...msg.toolCalls, nextItem];
                this.#replaceMessage({...msg, toolCalls: nextToolCalls});

                if (!this.#loadingSessionId) {
                    this.#deps.emitEvent({
                        kind: "tool_update",
                        revision: this.#bumpRevision(),
                        messageId: targetId,
                        toolCall: nextItem,
                    });
                }
                break;
            }
            case "session_info_update": {
                if (typeof update.title === "string" && update.title.trim()) {
                    const nextTitle = update.title.trim();
                    const activeId = this.#activeSessionId;
                    const locked = activeId ? this.#customTitleMap().has(activeId) : false;
                    if (!locked) {
                        this.#sessionTitle = nextTitle;
                        if (activeId) {
                            const idx = this.#sessions.findIndex((s) => s.sessionId === activeId);
                            if (idx >= 0) {
                                const updated = {...this.#sessions[idx], title: nextTitle};
                                this.#sessions = [
                                    ...this.#sessions.slice(0, idx),
                                    updated,
                                    ...this.#sessions.slice(idx + 1),
                                ];
                            }
                        }
                        if (!this.#loadingSessionId) this.#emitMeta();
                    }
                }
                break;
            }
            case "usage_update": {
                const used = typeof update.used === "number" ? update.used : null;
                const size = typeof update.size === "number" ? update.size : null;
                if (used !== null && size !== null) {
                    this.#usage = {used, size};
                    if (!this.#loadingSessionId) this.#emitMeta();
                }
                break;
            }
            case "current_mode_update": {
                if (typeof update.currentModeId === "string") {
                    this.#currentModeId = update.currentModeId;
                    if (!this.#loadingSessionId) this.#emitMeta();
                }
                break;
            }
            case "available_commands_update": {
                if (Array.isArray(update.availableCommands)) {
                    this.#availableCommands = (update.availableCommands as AcpAvailableCommand[])
                        .filter((c) => c && typeof c.name === "string" && c.name.trim().length > 0)
                        .map((c) => ({
                            name: c.name.trim().replace(/^\//, ""),
                            description: typeof c.description === "string" ? c.description.trim() : "",
                            ...(c.input?.hint ? {inputHint: c.input.hint} : {}),
                        }));
                    if (!this.#loadingSessionId) this.#emitMeta();
                }
                break;
            }
            case "config_option_update": {
                if (Array.isArray(update.configOptions)) {
                    this.#syncConfigOptions(update.configOptions as AcpConfigOption[]);
                    if (!this.#loadingSessionId) this.#emitMeta();
                }
                break;
            }
        }
    }

    #syncConfigOptions(options: ReadonlyArray<AcpConfigOption>): void {
        const modeOpt = options.find((o) => o.id === "mode");
        if (modeOpt && typeof modeOpt.currentValue === "string") {
            this.#currentModeId = modeOpt.currentValue;
        }
        const thoughtOpt = options.find((o) => o.id === "thought_level" || o.category === "thought_level");
        if (thoughtOpt) {
            this.#currentThoughtLevel = thoughtOpt.currentValue;
            this.#thoughtLevelOptions = (thoughtOpt.options ?? []).map((opt) => ({
                value: opt.value,
                name: opt.name,
                ...(opt.description ? {description: opt.description} : {}),
            }));
        }
        const modelOpt = options.find((o) => o.id === "model");
        if (modelOpt && thoughtOpt) {
            const candidate = `${modelOpt.currentValue}-${thoughtOpt.currentValue}`;
            if (this.#availableModels.some((m) => m.id === candidate)) {
                this.#currentModelId = candidate;
            } else if (this.#availableModels.some((m) => m.id === modelOpt.currentValue)) {
                this.#currentModelId = modelOpt.currentValue;
            }
        }
    }

    #appendReplayMessage(role: "user" | "assistant", channel: "text" | "thought", delta: string): void {
        const last = this.#messages.at(-1);
        if (last && last.role === role && this.#replayRole === role) {
            this.#replaceMessage({
                ...last,
                ...(channel === "text" ? {text: last.text + delta} : {thoughts: last.thoughts + delta}),
            });
            return;
        }
        this.#replayRole = role;
        this.#messages.push({
            id: this.#nextMessageId(role === "user" ? "user" : "asst"),
            role,
            text: channel === "text" ? delta : "",
            thoughts: channel === "thought" ? delta : "",
            toolCalls: [],
            streaming: false,
            stopReason: role === "assistant" ? "end_turn" : null,
            createdAt: Date.now(),
        });
    }

    #ensureReplayAssistant(): string {
        const last = this.#messages.at(-1);
        if (last && last.role === "assistant") {
            this.#replayRole = "assistant";
            return last.id;
        }
        const id = this.#nextMessageId("asst");
        this.#replayRole = "assistant";
        this.#messages.push({
            id,
            role: "assistant",
            text: "",
            thoughts: "",
            toolCalls: [],
            streaming: false,
            stopReason: "end_turn",
            createdAt: Date.now(),
        });
        return id;
    }

    #replaceMessage(updated: ChatMessage): void {
        const idx = this.#messages.findIndex((m) => m.id === updated.id);
        if (idx >= 0) {
            this.#messages[idx] = updated;
        }
    }

    #handleDisconnect(reason: string): void {
        this.#client = null;
        this.#connected = false;
        this.#connecting = false;
        if (this.#pendingPermissions.length > 0) {
            this.#pendingPermissions = [];
            this.#deps.emitEvent({
                kind: "permission",
                revision: this.#bumpRevision(),
                pendingPermission: null,
            });
        }
        if (this.#activeAssistantId) {
            const msg = this.#messages.find((m) => m.id === this.#activeAssistantId);
            if (msg) {
                const updated: ChatMessage = {...msg, streaming: false, stopReason: "disconnected"};
                this.#replaceMessage(updated);
                this.#deps.emitEvent({
                    kind: "message_upsert",
                    revision: this.#bumpRevision(),
                    message: updated,
                });
            }
            this.#activeAssistantId = null;
            this.#activeTurnStartedAt = 0;
        }
        if (!this.#disposed) {
            this.#lastError = `agy 进程已断开: ${reason}`;
            this.#turnStatus = "error";
            this.#emitMeta();
        }
    }
}
