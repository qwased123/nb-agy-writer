import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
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

export function resolveAgyBinary(configured?: string): string {
    const candidate = configured?.trim() || "agy";
    const isWin = process.platform === "win32";
    if (candidate === "agy") {
        const localDir = join(homedir(), ".local", "bin");
        const localCandidates = isWin
            ? [join(localDir, "agy.exe"), join(localDir, "agy.cmd"), join(localDir, "agy")]
            : [join(localDir, "agy")];
        for (const p of localCandidates) {
            if (existsSync(p)) return p;
        }
    }
    if (isWin && !/[\\/]/.test(candidate) && !/\.(?:exe|cmd|bat|com)$/i.test(candidate)) {
        const pathEntries = (process.env.PATH ?? "").split(";").filter(Boolean);
        for (const dir of pathEntries) {
            for (const ext of [".exe", ".cmd", ".bat"]) {
                const full = join(dir, `${candidate}${ext}`);
                if (existsSync(full)) return full;
            }
        }
    }
    return candidate;
}

export function spawnAcpTransport(binary: string, cwd: string): AcpTransport {
    const resolved = resolveAgyBinary(binary);
    const childEnv: NodeJS.ProcessEnv = {...process.env};
    delete childEnv.NB_MCP_TOKEN;
    delete childEnv.NB_MCP_URL;

    const isWinBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved);
    const spawnCmd = isWinBatch ? process.env.ComSpec || "cmd.exe" : resolved;
    const spawnArgs = isWinBatch ? ["/d", "/s", "/c", resolved, "acp", "--stdio"] : ["acp", "--stdio"];

    const proc = spawn(spawnCmd, spawnArgs, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv,
        windowsHide: true,
    });

    const lineListeners = new Set<(line: string) => void>();
    const closeListeners = new Set<(reason: string) => void>();
    let buffer = "";
    let stderrText = "";
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const notifyClose = (reason: string): void => {
        if (closed) return;
        closed = true;
        if (killTimer !== null) {
            clearTimeout(killTimer);
            killTimer = null;
        }
        for (const listener of closeListeners) listener(reason);
    };

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        for (;;) {
            const newlineIdx = buffer.indexOf("\n");
            if (newlineIdx === -1) break;
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);
            if (line.length === 0) continue;
            for (const listener of lineListeners) listener(line);
        }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
        stderrText = (stderrText + chunk).slice(-4096);
    });

    proc.stdin.on("error", (err) => {
        notifyClose(`stdin-error: ${err.message}`);
    });

    proc.on("error", (err) => {
        notifyClose(`spawn-error: ${err.message}`);
    });

    proc.on("exit", (code, signal) => {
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
            if (closed) return;
            try {
                proc.stdin.end();
            } catch {
                // ignore stdin close errors during teardown
            }
            try {
                proc.kill("SIGTERM");
            } catch {
                // ignore already exited child
            }
            killTimer = setTimeout(() => {
                killTimer = null;
                if (!closed) {
                    try {
                        proc.kill("SIGKILL");
                    } catch {
                        // ignore
                    }
                }
            }, 1500);
            killTimer.unref?.();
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
        }
    >();

    constructor(transport: AcpTransport, handlers: AcpClientHandlers) {
        this.#transport = transport;
        this.#handlers = handlers;

        this.#transport.onLine((line) => this.#handleLine(line));
        this.#transport.onClose((reason) => {
            this.#closed = true;
            for (const entry of this.#pending.values()) {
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

    request<T>(method: string, params: unknown): Promise<T> {
        if (this.#closed) {
            return Promise.reject(new Error(`ACP client is closed (${method})`));
        }
        const id = this.#nextId++;
        return new Promise<T>((resolve, reject) => {
            this.#pending.set(id, {
                method,
                resolve: (value) => resolve(value as T),
                reject,
            });
            try {
                this.#transport.writeLine(JSON.stringify({jsonrpc: "2.0", id, method, params}));
            } catch (error) {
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

    initialize(): Promise<unknown> {
        return this.request("initialize", {
            protocolVersion: 1,
            clientCapabilities: {},
        });
    }

    newSession(
        cwd: string,
        appendSystemPrompt?: string,
        mcpServers?: ReadonlyArray<AcpMcpServerConfig>,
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
        return this.request<AcpSessionResult>("session/new", params);
    }

    loadSession(
        sessionId: string,
        cwd: string,
        mcpServers?: ReadonlyArray<AcpMcpServerConfig>,
    ): Promise<AcpSessionResult> {
        return this.request<AcpSessionResult>("session/load", {
            sessionId,
            cwd,
            mcpServers: mcpServers ? [...mcpServers] : [],
        });
    }

    listSessions(cwd?: string): Promise<{readonly sessions?: ReadonlyArray<AcpListSessionEntry>}> {
        return this.request("session/list", cwd ? {cwd} : {});
    }

    setModel(sessionId: string, modelId: string): Promise<unknown> {
        return this.request("session/set_model", {sessionId, modelId});
    }

    setMode(sessionId: string, modeId: string): Promise<unknown> {
        return this.request("session/set_mode", {sessionId, modeId});
    }

    setConfigOption(
        sessionId: string,
        configId: string,
        value: string,
    ): Promise<{readonly configOptions?: ReadonlyArray<AcpConfigOption>}> {
        return this.request("session/set_config_option", {sessionId, configId, value});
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
            entry.reject(new Error(`ACP client closed during ${entry.method}`));
        }
        this.#pending.clear();
        this.#transport.close();
    }
}
