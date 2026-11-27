import {spawn} from "node:child_process";
import {statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";

export interface AcpModelInfo {
    readonly modelId: string;
    readonly name: string;
}

export interface AcpModeInfo {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
}

export interface AcpConfigOptionValue {
    readonly value: string;
    readonly name: string;
    readonly description?: string;
}

export interface AcpConfigOption {
    readonly id: string;
    readonly name: string;
    readonly category?: string;
    readonly type: string;
    readonly currentValue: string;
    readonly options: ReadonlyArray<AcpConfigOptionValue>;
}

export interface AcpSessionResult {
    readonly sessionId: string;
    readonly models?: {
        readonly availableModels: ReadonlyArray<AcpModelInfo>;
        readonly currentModelId: string;
    };
    readonly modes?: {
        readonly availableModes: ReadonlyArray<AcpModeInfo>;
        readonly currentModeId: string;
    };
    readonly configOptions?: ReadonlyArray<AcpConfigOption>;
}

export interface AcpListSessionEntry {
    readonly sessionId: string;
    readonly cwd?: string;
    readonly title?: string;
    readonly updatedAt?: string;
}

export type AcpPromptBlock =
    | {readonly type: "text"; readonly text: string}
    | {readonly type: "image"; readonly data: string; readonly mimeType: string};

export interface AcpMcpEnvVar {
    readonly name: string;
    readonly value: string;
}

export interface AcpMcpServerConfig {
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: ReadonlyArray<AcpMcpEnvVar>;
}

export interface AcpAvailableCommand {
    readonly name: string;
    readonly description?: string;
    readonly input?: {
        readonly hint?: string;
    };
}

export interface AcpToolCallLocation {
    readonly path?: string;
    readonly line?: number;
}

export interface AcpPermissionOption {
    readonly optionId: string;
    readonly name: string;
    readonly kind: string;
}

export interface AcpPermissionRequestParams {
    readonly sessionId: string;
    readonly toolCall: {
        readonly toolCallId?: string;
        readonly name?: string;
        readonly title?: string;
        readonly kind?: string;
        readonly status?: string;
        readonly rawInput?: unknown;
        readonly locations?: ReadonlyArray<AcpToolCallLocation>;
        readonly content?: unknown;
    };
    readonly options: ReadonlyArray<AcpPermissionOption>;
}

export interface AcpServerRequest {
    readonly id: string | number;
    readonly method: string;
    readonly params: unknown;
}

export interface AcpTransport {
    writeLine(line: string): void;
    close(): void;
    onLine(listener: (line: string) => void): void;
    onClose(listener: (reason: string) => void): void;
    stderrTail(): string;
}

const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_SESSION_TIMEOUT_MS = 60_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 20_000;

function isExistingFile(filePath: string): boolean {
    try {
        return statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function stripSurroundingQuotes(value: string): string {
    const trimmed = value.trim();
    if (
        trimmed.length >= 2 &&
        ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
        return trimmed.slice(1, -1).trim();
    }
    return trimmed;
}

function getEnvPathValue(env: NodeJS.ProcessEnv = process.env): string {
    if (typeof env.PATH === "string" && env.PATH) return env.PATH;
    for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === "path" && typeof v === "string") return v;
    }
    return "";
}

export function resolveAgyBinary(
    configured?: string,
    opts?: {
        readonly platform?: NodeJS.Platform;
        readonly env?: NodeJS.ProcessEnv;
        readonly homeDir?: string;
        readonly fileExists?: (p: string) => boolean;
    },
): string {
    const candidate = stripSurroundingQuotes(configured ?? "") || "agy";
    const platform = opts?.platform ?? process.platform;
    const isWin = platform === "win32";
    const fileExists = opts?.fileExists ?? isExistingFile;
    const home = opts?.homeDir ?? homedir();

    if (candidate === "agy") {
        const localDir = join(home, ".local", "bin");
        // On Windows, never match an extensionless POSIX script `agy` in ~/.local/bin
        const localCandidates = isWin
            ? [join(localDir, "agy.exe"), join(localDir, "agy.cmd"), join(localDir, "agy.bat")]
            : [join(localDir, "agy")];
        for (const p of localCandidates) {
            if (fileExists(p)) return p;
        }
    }

    if (isWin && !/\.(?:exe|cmd|bat|com)$/i.test(candidate)) {
        if (/[\\/]/.test(candidate)) {
            if (fileExists(candidate)) return candidate;
            for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
                const withExt = `${candidate}${ext}`;
                if (fileExists(withExt)) return withExt;
            }
            return candidate;
        }
        const rawPath = getEnvPathValue(opts?.env ?? process.env);
        const pathEntries = rawPath
            .split(";")
            .map((entry) => stripSurroundingQuotes(entry))
            .filter(Boolean);
        for (const dir of pathEntries) {
            for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
                const full = join(dir, `${candidate}${ext}`);
                if (fileExists(full)) return full;
            }
        }
    }
    return candidate;
}

export function buildAcpSpawnSpec(
    resolvedBinary: string,
    platform: NodeJS.Platform = process.platform,
    comSpec?: string,
): {
    readonly command: string;
    readonly args: string[];
    readonly windowsVerbatimArguments: boolean;
} {
    const isWinBatch = platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBinary);
    if (isWinBatch) {
        // Wrap the whole command line in outer quotes for `cmd.exe /d /s /c` so paths
        // with spaces or special characters like `&`, `(`, `)` are preserved verbatim.
        const safePath = resolvedBinary.replace(/"/g, "");
        return {
            command: comSpec || "cmd.exe",
            args: ["/d", "/s", "/c", `""${safePath}" acp --stdio"`],
            windowsVerbatimArguments: true,
        };
    }
    return {
        command: resolvedBinary,
        args: ["acp", "--stdio"],
        windowsVerbatimArguments: false,
    };
}

function terminateChildProcess(proc: ReturnType<typeof spawn>, force: boolean): void {
    const pid = proc.pid;
    if (process.platform === "win32") {
        if (pid !== undefined) {
            try {
                // Kill the full process tree (cmd.exe -> agy -> MCP bridge) on Windows
                const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                    stdio: "ignore",
                    windowsHide: true,
                });
                killer.unref?.();
                killer.on("error", () => {
                    try {
                        proc.kill();
                    } catch {
                        // ignore
                    }
                });
                return;
            } catch {
                // fall through to proc.kill
            }
        }
        try {
            proc.kill();
        } catch {
            // ignore
        }
        return;
    }

    try {
        proc.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
        // ignore already exited child
    }
}

export function spawnAcpTransport(binary: string, cwd: string): AcpTransport {
    const resolved = resolveAgyBinary(binary);
    const childEnv: NodeJS.ProcessEnv = {...process.env};
    for (const key of Object.keys(childEnv)) {
        const lower = key.toLowerCase();
        if (lower === "nb_mcp_token" || lower === "nb_mcp_url") {
            delete childEnv[key];
        }
    }

    const spec = buildAcpSpawnSpec(resolved, process.platform, process.env.ComSpec);
    const proc = spawn(spec.command, spec.args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv,
        windowsHide: true,
        ...(spec.windowsVerbatimArguments ? {windowsVerbatimArguments: true} : {}),
    });

    const lineListeners = new Set<(line: string) => void>();
    const closeListeners = new Set<(reason: string) => void>();
    let buffer = "";
    let stderrText = "";
    let closed = false;
    let closing = false;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = (): void => {
        if (graceTimer !== null) {
            clearTimeout(graceTimer);
            graceTimer = null;
        }
        if (killTimer !== null) {
            clearTimeout(killTimer);
            killTimer = null;
        }
    };

    const flushLineBuffer = (flushRemainder: boolean): void => {
        for (;;) {
            const newlineIdx = buffer.indexOf("\n");
            if (newlineIdx === -1) break;
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line.length === 0) continue;
            for (const listener of lineListeners) listener(line);
        }
        if (flushRemainder) {
            const rest = buffer.trim();
            buffer = "";
            if (rest.length > 0) {
                for (const listener of lineListeners) listener(rest);
            }
        }
    };

    const notifyClose = (reason: string): void => {
        if (closed) return;
        closed = true;
        clearTimers();
        flushLineBuffer(true);
        for (const listener of closeListeners) listener(reason);
    };

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        flushLineBuffer(false);
    });
    proc.stdout.on("end", () => {
        flushLineBuffer(true);
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
        stderrText = (stderrText + chunk).slice(-4096);
    });

    proc.stdin.on("error", (err) => {
        if (!closing) {
            notifyClose(`stdin-error: ${err.message}`);
        }
    });

    proc.on("error", (err) => {
        notifyClose(`spawn-error: ${err.message}`);
    });

    // Listen to `close` instead of `exit` so buffered stdout/stderr chunks are fully drained
    proc.on("close", (code, signal) => {
        const suffix = stderrText.trim() ? ` (${stderrText.trim()})` : "";
        notifyClose(`exit code=${String(code)} signal=${String(signal)}${suffix}`);
    });

    return {
        writeLine(line: string): void {
            if (closed || proc.stdin.destroyed) {
                throw new Error("ACP stdin is closed");
            }
            proc.stdin.write(`${line}\n`);
        },
        close(): void {
            if (closed || closing) return;
            closing = true;
            try {
                proc.stdin.end();
            } catch {
                // ignore stdin close errors during teardown
            }
            // Give child a brief window to exit cleanly on stdin EOF before signalling/killing
            graceTimer = setTimeout(() => {
                graceTimer = null;
                if (closed) return;
                terminateChildProcess(proc, false);
                killTimer = setTimeout(() => {
                    killTimer = null;
                    if (!closed) {
                        terminateChildProcess(proc, true);
                    }
                }, 1500);
                killTimer.unref?.();
            }, 350);
            graceTimer.unref?.();
        },
        onLine(listener): void {
            lineListeners.add(listener);
        },
        onClose(listener): void {
            closeListeners.add(listener);
        },
        stderrTail(): string {
            return stderrText.trim();
        },
    };
}

export interface AcpClientHandlers {
    onNotification(method: string, params: unknown): void;
    onRequest(request: AcpServerRequest): void;
    onDisconnect(reason: string): void;
}

export class AcpClient {
    #transport: AcpTransport;
    #handlers: AcpClientHandlers;
    #nextId = 1;
    #closed = false;
    #pending = new Map<
        number,
        {
            readonly method: string;
            readonly resolve: (value: unknown) => void;
            readonly reject: (reason: Error) => void;
            readonly timer: ReturnType<typeof setTimeout> | null;
        }
    >();

    constructor(transport: AcpTransport, handlers: AcpClientHandlers) {
        this.#transport = transport;
        this.#handlers = handlers;

        this.#transport.onLine((line) => this.#handleLine(line));
        this.#transport.onClose((reason) => {
            this.#closed = true;
            for (const entry of this.#pending.values()) {
                if (entry.timer !== null) clearTimeout(entry.timer);
                entry.reject(new Error(`ACP disconnected during ${entry.method}: ${reason}`));
            }
            this.#pending.clear();
            this.#handlers.onDisconnect(reason);
        });
    }

    get isClosed(): boolean {
        return this.#closed;
    }

    #handleLine(line: string): void {
        let parsed: Record<string, unknown>;
        try {
            const raw = JSON.parse(line);
            if (typeof raw !== "object" || raw === null) return;
            parsed = raw as Record<string, unknown>;
        } catch {
            return;
        }

        const hasId = parsed.id !== undefined && parsed.id !== null;
        const method = typeof parsed.method === "string" ? parsed.method : null;

        if (hasId && method !== null) {
            this.#handlers.onRequest({
                id: parsed.id as string | number,
                method,
                params: parsed.params,
            });
            return;
        }

        if (hasId) {
            const numericId = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
            const entry = this.#pending.get(numericId);
            if (entry === undefined) return;
            this.#pending.delete(numericId);
            if (entry.timer !== null) clearTimeout(entry.timer);
            const errorObj = parsed.error as {code?: unknown; message?: unknown} | undefined;
            if (errorObj && typeof errorObj === "object") {
                const msg = typeof errorObj.message === "string" ? errorObj.message : JSON.stringify(errorObj);
                entry.reject(new Error(`${entry.method} failed: ${msg}`));
            } else {
                entry.resolve(parsed.result);
            }
            return;
        }

        if (method !== null) {
            this.#handlers.onNotification(method, parsed.params);
        }
    }

    request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
        if (this.#closed) {
            return Promise.reject(new Error(`ACP client is closed (${method})`));
        }
        const id = this.#nextId++;
        return new Promise<T>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            if (timeoutMs !== undefined && timeoutMs > 0) {
                timer = setTimeout(() => {
                    const pending = this.#pending.get(id);
                    if (!pending) return;
                    this.#pending.delete(id);
                    const tail = this.#transport.stderrTail();
                    const suffix = tail ? ` (${tail})` : "";
                    pending.reject(
                        new Error(
                            `ACP 请求超时 (${method}, ${String(Math.round(timeoutMs / 1000))}s)${suffix}`,
                        ),
                    );
                }, timeoutMs);
                timer.unref?.();
            }
            this.#pending.set(id, {
                method,
                resolve: (value) => resolve(value as T),
                reject,
                timer,
            });
            try {
                this.#transport.writeLine(JSON.stringify({jsonrpc: "2.0", id, method, params}));
            } catch (error) {
                if (timer !== null) clearTimeout(timer);
                this.#pending.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }

    notify(method: string, params: unknown): void {
        if (this.#closed) return;
        this.#transport.writeLine(JSON.stringify({jsonrpc: "2.0", method, params}));
    }

    respond(id: string | number, result: unknown): void {
        if (this.#closed) return;
        this.#transport.writeLine(JSON.stringify({jsonrpc: "2.0", id, result}));
    }

    respondError(id: string | number, code: number, message: string): void {
        if (this.#closed) return;
        this.#transport.writeLine(JSON.stringify({jsonrpc: "2.0", id, error: {code, message}}));
    }

    initialize(timeoutMs = DEFAULT_INIT_TIMEOUT_MS): Promise<unknown> {
        return this.request(
            "initialize",
            {
                protocolVersion: 1,
                clientCapabilities: {},
            },
            timeoutMs,
        );
    }

    newSession(
        cwd: string,
        appendSystemPrompt?: string,
        mcpServers?: ReadonlyArray<AcpMcpServerConfig>,
        timeoutMs = DEFAULT_SESSION_TIMEOUT_MS,
    ): Promise<AcpSessionResult> {
        const params: Record<string, unknown> = {
            cwd,
            mcpServers: mcpServers ? [...mcpServers] : [],
        };
        if (appendSystemPrompt && appendSystemPrompt.trim().length > 0) {
            params._meta = {
                antigravity: {
                    systemPrompt: {
                        append: appendSystemPrompt,
                    },
                },
            };
        }
        return this.request<AcpSessionResult>("session/new", params, timeoutMs);
    }

    loadSession(
        sessionId: string,
        cwd: string,
        mcpServers?: ReadonlyArray<AcpMcpServerConfig>,
        timeoutMs = DEFAULT_SESSION_TIMEOUT_MS,
    ): Promise<AcpSessionResult> {
        return this.request<AcpSessionResult>(
            "session/load",
            {
                sessionId,
                cwd,
                mcpServers: mcpServers ? [...mcpServers] : [],
            },
            timeoutMs,
        );
    }

    listSessions(
        cwd?: string,
        timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
    ): Promise<{readonly sessions?: ReadonlyArray<AcpListSessionEntry>}> {
        return this.request("session/list", cwd ? {cwd} : {}, timeoutMs);
    }

    setModel(sessionId: string, modelId: string, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS): Promise<unknown> {
        return this.request("session/set_model", {sessionId, modelId}, timeoutMs);
    }

    setMode(sessionId: string, modeId: string, timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS): Promise<unknown> {
        return this.request("session/set_mode", {sessionId, modeId}, timeoutMs);
    }

    setConfigOption(
        sessionId: string,
        configId: string,
        value: string,
        timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
    ): Promise<{readonly configOptions?: ReadonlyArray<AcpConfigOption>}> {
        return this.request("session/set_config_option", {sessionId, configId, value}, timeoutMs);
    }

    prompt(
        sessionId: string,
        content: string | ReadonlyArray<AcpPromptBlock>,
    ): Promise<{readonly stopReason?: string}> {
        const blocks: ReadonlyArray<AcpPromptBlock> =
            typeof content === "string" ? [{type: "text", text: content}] : content;
        return this.request("session/prompt", {
            sessionId,
            prompt: blocks,
        });
    }

    cancel(sessionId: string): void {
        this.notify("session/cancel", {sessionId});
    }

    close(): void {
        this.#closed = true;
        for (const entry of this.#pending.values()) {
            if (entry.timer !== null) clearTimeout(entry.timer);
            entry.reject(new Error(`ACP client closed during ${entry.method}`));
        }
        this.#pending.clear();
        this.#transport.close();
    }
}
