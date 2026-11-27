import {computed, ref, shallowRef} from "vue";
import type {ComputedRef, Ref} from "vue";

import type {RemoteResult, RemoteSubscription} from "@notnotype/nb-plugin-sdk";

import type {
    ApplyChapterResult,
    ChatImageAttachment,
    ChatMessage,
    FilePreviewResult,
    QueuedMessage,
    ToolCallItem,
    WorkspaceDirEntry,
    WorkspaceFileEntry,
    WriterMeta,
    WriterSnapshot,
    WriterStreamEvent,
} from "../shared/contracts";

export interface LocalStagedImage {
    readonly localId: string;
    readonly attachmentId: string | null;
    readonly fileName: string;
    readonly mimeType: string;
    readonly byteSize: number;
    readonly thumbDataUrl: string;
    readonly previewDataUrl: string;
    readonly uploading: boolean;
    readonly error: string | null;
}

export interface AgyWriterRemoteClient {
    getState(input: Record<string, never>): Promise<RemoteResult<WriterSnapshot, "backend-error">>;
    connect(input: {force?: boolean; stickersPrompt?: string}): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    newSession(input: {stickersPrompt?: string}): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    loadSession(input: {sessionId: string}): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    refreshSessions(input: Record<string, never>): Promise<RemoteResult<WriterMeta["sessions"], "acp-error">>;
    renameSession(input: {
        sessionId: string;
        title: string;
    }): Promise<RemoteResult<WriterSnapshot, "backend-error">>;
    setSessionArchived(input: {
        sessionId: string;
        archived: boolean;
    }): Promise<RemoteResult<WriterSnapshot, "backend-error">>;
    stageImage(input: {
        dataBase64: string;
        mimeType: string;
        fileName: string;
    }): Promise<RemoteResult<ChatImageAttachment, "invalid-image" | "too-large">>;
    removeStagedImage(input: {attachmentId: string}): Promise<RemoteResult<{removed: boolean}>>;
    sendPrompt(input: {
        text: string;
        attachedPaths?: string[];
        imageAttachments?: ChatImageAttachment[];
        queueIfBusy?: boolean;
        stickersPrompt?: string;
    }): Promise<
        RemoteResult<
            {
                messageId: string;
                sessionId: string;
                queued?: boolean;
                queueId?: string;
                handledLocally?: boolean;
            },
            "busy" | "bad-prompt" | "acp-error"
        >
    >;
    cancelQueuedMessage(input: {queueId: string}): Promise<RemoteResult<WriterSnapshot>>;
    popQueuedMessage(input: {queueId: string}): Promise<
        RemoteResult<{
            found: boolean;
            text: string;
            attachedPaths: string[];
            imageAttachments?: ChatImageAttachment[];
            snapshot: WriterSnapshot;
        }>
    >;
    cancelTurn(input: Record<string, never>): Promise<RemoteResult<{cancelled: boolean}>>;
    replyPermission(input: {
        requestId: string;
        optionId: string;
    }): Promise<RemoteResult<{accepted: boolean}, "stale-request">>;
    setModel(input: {modelId: string}): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    setMode(input: {modeId: string}): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    setConfigOption(input: {
        configId: string;
        value: string;
    }): Promise<RemoteResult<WriterSnapshot, "acp-error">>;
    listWorkspaceFiles(input: Record<string, never>): Promise<RemoteResult<WorkspaceFileEntry[]>>;
    listProjectDirectories(input: Record<string, never>): Promise<RemoteResult<WorkspaceDirEntry[]>>;
    applyToChapter(input: {
        mode: "create" | "overwrite" | "append";
        targetPath: string;
        title?: string;
        content: string;
        asContentFolder?: boolean;
    }): Promise<RemoteResult<ApplyChapterResult, "invalid-path" | "write-failed">>;
    readFilePreview(input: {
        path: string;
    }): Promise<RemoteResult<FilePreviewResult, "invalid-path" | "read-failed">>;
    subscribe(
        listener: (event: WriterStreamEvent) => void,
        onResync: () => void,
    ): Promise<RemoteResult<RemoteSubscription>>;
}

export interface PreparedImagePayload {
    readonly dataBase64: string;
    readonly mimeType: string;
    readonly fileName: string;
    readonly byteSize: number;
    readonly thumbDataUrl: string;
    readonly previewDataUrl: string;
}

export interface AgyWriterStore {
    readonly snapshot: Ref<WriterSnapshot>;
    readonly meta: ComputedRef<WriterMeta>;
    readonly messages: ComputedRef<ReadonlyArray<ChatMessage>>;
    readonly queuedMessages: ComputedRef<ReadonlyArray<QueuedMessage>>;
    readonly isBusy: ComputedRef<boolean>;
    readonly synced: Ref<boolean>;
    readonly problem: Ref<string | null>;
    readonly activeProblem: ComputedRef<string | null>;
    readonly files: Ref<WorkspaceFileEntry[]>;
    readonly directories: Ref<WorkspaceDirEntry[]>;
    readonly loadingFiles: Ref<boolean>;
    readonly attachedPaths: Ref<string[]>;
    readonly stagedImages: Ref<LocalStagedImage[]>;
    readonly hasUploadingImages: ComputedRef<boolean>;
    readonly draftText: Ref<string>;
    readonly inputHistory: Ref<string[]>;
    setStickersPromptProvider(provider: (() => Promise<string | null>) | null): void;
    getImagePreviewUrl(attachmentId: string, fallbackThumb?: string): string | null;
    ensureStarted(): Promise<void>;
    reconnect(): Promise<void>;
    newSession(): Promise<void>;
    loadSession(sessionId: string): Promise<void>;
    refreshSessions(): Promise<void>;
    renameSession(sessionId: string, title: string): Promise<boolean>;
    setSessionArchived(sessionId: string, archived: boolean): Promise<void>;
    stagePreparedImage(prepared: PreparedImagePayload): Promise<void>;
    removeLocalImage(localId: string): Promise<void>;
    sendPrompt(
        overrideText?: string,
        overridePaths?: ReadonlyArray<string>,
        options?: {readonly queueIfBusy?: boolean},
    ): Promise<void>;
    cancelQueuedMessage(queueId: string): Promise<void>;
    popQueuedMessage(queueId: string): Promise<boolean>;
    cancelTurn(): Promise<void>;
    replyPermission(requestId: string, optionId: string): Promise<void>;
    setModel(modelId: string): Promise<void>;
    setMode(modeId: string): Promise<void>;
    setConfigOption(configId: string, value: string): Promise<void>;
    loadFiles(): Promise<void>;
    loadDirectories(): Promise<void>;
    applyToChapter(input: {
        mode: "create" | "overwrite" | "append";
        targetPath: string;
        title?: string;
        content: string;
        asContentFolder?: boolean;
    }): Promise<{ok: true; result: ApplyChapterResult} | {ok: false; reason: string}>;
    readFilePreview(path: string): Promise<FilePreviewResult | null>;
    toggleAttach(path: string): void;
    loadIntoDraft(text: string, paths?: ReadonlyArray<string>): void;
    clearProblem(): void;
    dispose(): void;
}

function emptySnapshot(): WriterSnapshot {
    return {
        revision: 0,
        meta: {
            connected: false,
            connecting: false,
            projectRoot: null,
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
            queuedMessages: [],
            usage: null,
            sessions: [],
        },
        messages: [],
        pendingPermission: null,
    };
}

function describeFailure(res: {code: string; detail?: unknown}): string {
    if (res.detail && typeof res.detail === "object" && "reason" in res.detail) {
        const reason = (res.detail as {reason?: unknown}).reason;
        if (typeof reason === "string" && reason) return reason;
    }
    if (typeof res.detail === "string" && res.detail) return res.detail;
    return res.code;
}

export function createAgyWriterStore(remote: AgyWriterRemoteClient): AgyWriterStore {
    const snapshot = shallowRef<WriterSnapshot>(emptySnapshot());
    const synced = ref(false);
    const problem = ref<string | null>(null);
    const dismissedBackendError = ref<string | null>(null);
    const files = ref<WorkspaceFileEntry[]>([]);
    const directories = ref<WorkspaceDirEntry[]>([]);
    const loadingFiles = ref(false);
    const attachedPaths = ref<string[]>([]);
    const stagedImages = ref<LocalStagedImage[]>([]);
    const draftText = ref("");
    const inputHistory = ref<string[]>([]);

    const MAX_IMAGE_PREVIEW_CACHE = 40;
    const imagePreviewCache = new Map<string, string>();
    let stickersPromptProvider: (() => Promise<string | null>) | null = null;
    let localImgCounter = 0;

    let subscription: RemoteSubscription | null = null;
    let subscribePromise: Promise<void> | null = null;
    let initPromise: Promise<void> | null = null;
    let sendingPrompt = false;
    let disposed = false;

    const rememberImagePreview = (attachmentId: string, previewUrl: string): void => {
        if (imagePreviewCache.has(attachmentId)) {
            imagePreviewCache.delete(attachmentId);
        }
        imagePreviewCache.set(attachmentId, previewUrl);
        while (imagePreviewCache.size > MAX_IMAGE_PREVIEW_CACHE) {
            const oldestKey = imagePreviewCache.keys().next().value;
            if (oldestKey === undefined) break;
            imagePreviewCache.delete(oldestKey);
        }
    };

    const pruneImagePreviewCache = (): void => {
        const referenced = new Set<string>();
        for (const img of stagedImages.value) {
            if (img.attachmentId) referenced.add(img.attachmentId);
        }
        for (const msg of snapshot.value.messages) {
            for (const img of msg.images ?? []) {
                referenced.add(img.attachmentId);
            }
        }
        for (const key of imagePreviewCache.keys()) {
            if (!referenced.has(key)) {
                imagePreviewCache.delete(key);
            }
        }
    };

    // Coalesce high-frequency streaming text_delta events into animation frames
    let pendingDeltaRevision = 0;
    let pendingDeltas = new Map<string, {text: string; thought: string}>();
    let deltaRafId: number | null = null;

    const meta = computed(() => snapshot.value.meta);
    const messages = computed(() => snapshot.value.messages);
    const queuedMessages = computed(() => snapshot.value.meta.queuedMessages ?? []);
    const hasUploadingImages = computed(() => stagedImages.value.some((i) => i.uploading));
    const activeProblem = computed<string | null>(() => {
        if (problem.value) return problem.value;
        const lastErr = snapshot.value.meta.lastError;
        if (!lastErr || lastErr === dismissedBackendError.value) return null;
        return lastErr;
    });
    const isBusy = computed(
        () =>
            snapshot.value.meta.turnStatus === "running" ||
            snapshot.value.meta.turnStatus === "waiting_permission" ||
            snapshot.value.meta.connecting,
    );

    const syncDismissedError = (lastError: string | null): void => {
        if (dismissedBackendError.value !== null && lastError !== dismissedBackendError.value) {
            dismissedBackendError.value = null;
        }
    };

    const flushPendingDeltas = (): void => {
        if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(deltaRafId);
            deltaRafId = null;
        }
        if (pendingDeltas.size === 0) return;

        const current = snapshot.value;
        const batches = pendingDeltas;
        const nextRevision = Math.max(current.revision, pendingDeltaRevision);
        pendingDeltas = new Map();
        pendingDeltaRevision = 0;

        let missingMessage = false;
        let changed = false;
        const nextMessages = [...current.messages];

        for (const [messageId, acc] of batches.entries()) {
            const idx = nextMessages.findIndex((m) => m.id === messageId);
            if (idx === -1) {
                missingMessage = true;
                continue;
            }
            const target = nextMessages[idx];
            nextMessages[idx] = {
                ...target,
                ...(acc.text ? {text: target.text + acc.text} : {}),
                ...(acc.thought ? {thoughts: target.thoughts + acc.thought} : {}),
            };
            changed = true;
        }

        if (changed) {
            snapshot.value = {
                ...current,
                revision: nextRevision,
                messages: nextMessages,
            };
        }
        if (missingMessage) {
            void syncState();
        }
    };

    const applySnapshot = (next: WriterSnapshot, force = false): void => {
        flushPendingDeltas();
        if (!force && next.revision < snapshot.value.revision) return;
        snapshot.value = next;
        syncDismissedError(next.meta.lastError);
    };

    const resolveStickersPrompt = async (): Promise<string | undefined> => {
        if (!stickersPromptProvider) return undefined;
        try {
            const p = await stickersPromptProvider();
            return p?.trim() ? p.trim() : undefined;
        } catch {
            return undefined;
        }
    };

    const setStickersPromptProvider = (provider: (() => Promise<string | null>) | null): void => {
        stickersPromptProvider = provider;
    };

    const getImagePreviewUrl = (attachmentId: string, fallbackThumb?: string): string | null => {
        return imagePreviewCache.get(attachmentId) ?? fallbackThumb ?? null;
    };

    const applyToolCall = (msg: ChatMessage, toolCall: ToolCallItem): ChatMessage => {
        const exists = msg.toolCalls.some((t) => t.toolCallId === toolCall.toolCallId);
        const toolCalls = exists
            ? msg.toolCalls.map((t) => (t.toolCallId === toolCall.toolCallId ? toolCall : t))
            : [...msg.toolCalls, toolCall];
        return {...msg, toolCalls};
    };

    const handleEvent = (event: WriterStreamEvent): void => {
        if (disposed) return;

        if (event.kind === "snapshot") {
            applySnapshot(event.snapshot, false);
            return;
        }

        const effectiveRevision = Math.max(snapshot.value.revision, pendingDeltaRevision);
        if (event.revision <= effectiveRevision) return;

        if (event.kind === "text_delta") {
            const existing = pendingDeltas.get(event.messageId) ?? {text: "", thought: ""};
            if (event.channel === "text") {
                existing.text += event.delta;
            } else {
                existing.thought += event.delta;
            }
            pendingDeltas.set(event.messageId, existing);
            pendingDeltaRevision = Math.max(pendingDeltaRevision, event.revision);

            if (typeof requestAnimationFrame === "function") {
                if (deltaRafId === null) {
                    deltaRafId = requestAnimationFrame(() => {
                        deltaRafId = null;
                        if (!disposed) flushPendingDeltas();
                    });
                }
            } else {
                flushPendingDeltas();
            }
            return;
        }

        flushPendingDeltas();
        const current = snapshot.value;
        if (event.revision <= current.revision) return;

        switch (event.kind) {
            case "meta": {
                snapshot.value = {
                    ...current,
                    revision: event.revision,
                    meta: event.meta,
                };
                syncDismissedError(event.meta.lastError);
                break;
            }
            case "permission": {
                snapshot.value = {
                    ...current,
                    revision: event.revision,
                    pendingPermission: event.pendingPermission,
                };
                break;
            }
            case "message_upsert": {
                const exists = current.messages.some((m) => m.id === event.message.id);
                const nextMessages = exists
                    ? current.messages.map((m) => (m.id === event.message.id ? event.message : m))
                    : [...current.messages, event.message];
                snapshot.value = {
                    ...current,
                    revision: event.revision,
                    messages: nextMessages,
                };
                break;
            }
            case "tool_update": {
                const idx = current.messages.findIndex((m) => m.id === event.messageId);
                if (idx === -1) {
                    void syncState();
                    return;
                }
                const target = current.messages[idx];
                const nextMessages = [...current.messages];
                nextMessages[idx] = applyToolCall(target, event.toolCall);
                snapshot.value = {
                    ...current,
                    revision: event.revision,
                    messages: nextMessages,
                };
                break;
            }
        }
    };

    const syncState = async (): Promise<void> => {
        const res = await remote.getState({});
        if (disposed) return;
        if (!res.ok) {
            problem.value = describeFailure(res);
            return;
        }
        applySnapshot(res.value, true);
        problem.value = null;
    };

    const ensureSubscribed = async (): Promise<void> => {
        if (subscription) return;
        if (subscribePromise) return subscribePromise;

        subscribePromise = (async () => {
            const sub = await remote.subscribe(handleEvent, () => {
                void syncState();
            });
            if (disposed) {
                if (sub.ok) sub.value.release();
                return;
            }
            if (!sub.ok) {
                synced.value = false;
                problem.value = describeFailure(sub);
                return;
            }
            if (subscription) {
                sub.value.release();
                return;
            }
            subscription = sub.value;
            synced.value = true;
        })().finally(() => {
            subscribePromise = null;
        });

        return subscribePromise;
    };

    const ensureStarted = async (): Promise<void> => {
        if (disposed) return;
        if (initPromise) return initPromise;

        initPromise = (async () => {
            await ensureSubscribed();
            await syncState();
            if (!disposed && !snapshot.value.meta.connected && !snapshot.value.meta.connecting) {
                const stickersPrompt = await resolveStickersPrompt();
                const conn = await remote.connect({
                    force: false,
                    ...(stickersPrompt ? {stickersPrompt} : {}),
                });
                if (!disposed) {
                    if (conn.ok) {
                        applySnapshot(conn.value, true);
                        problem.value = null;
                    } else {
                        problem.value = describeFailure(conn);
                    }
                }
            }
        })().finally(() => {
            initPromise = null;
        });

        return initPromise;
    };

    const reconnect = async (): Promise<void> => {
        problem.value = null;
        dismissedBackendError.value = null;
        await ensureSubscribed();
        const stickersPrompt = await resolveStickersPrompt();
        const res = await remote.connect({
            force: true,
            ...(stickersPrompt ? {stickersPrompt} : {}),
        });
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, true);
        } else {
            problem.value = describeFailure(res);
        }
    };

    const newSession = async (): Promise<void> => {
        problem.value = null;
        await ensureSubscribed();
        const stickersPrompt = await resolveStickersPrompt();
        const res = await remote.newSession(stickersPrompt ? {stickersPrompt} : {});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, true);
            stagedImages.value = [];
            pruneImagePreviewCache();
        } else {
            problem.value = describeFailure(res);
        }
    };

    const loadSession = async (sessionId: string): Promise<void> => {
        problem.value = null;
        await ensureSubscribed();
        const res = await remote.loadSession({sessionId});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, true);
            stagedImages.value = [];
            pruneImagePreviewCache();
        } else {
            problem.value = describeFailure(res);
        }
    };

    const refreshSessions = async (): Promise<void> => {
        const res = await remote.refreshSessions({});
        if (disposed) return;
        if (res.ok) {
            flushPendingDeltas();
            snapshot.value = {
                ...snapshot.value,
                meta: {...snapshot.value.meta, sessions: res.value},
            };
        } else {
            problem.value = describeFailure(res);
        }
    };

    const renameSession = async (sessionId: string, title: string): Promise<boolean> => {
        const clean = title.trim();
        if (!clean) return false;
        problem.value = null;
        const res = await remote.renameSession({sessionId, title: clean});
        if (disposed) return false;
        if (res.ok) {
            applySnapshot(res.value, false);
            return true;
        }
        problem.value = describeFailure(res);
        return false;
    };

    const setSessionArchived = async (sessionId: string, archived: boolean): Promise<void> => {
        problem.value = null;
        const res = await remote.setSessionArchived({sessionId, archived});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, false);
        } else {
            problem.value = describeFailure(res);
        }
    };

    const stagePreparedImage = async (prepared: PreparedImagePayload): Promise<void> => {
        localImgCounter += 1;
        const localId = `local-img-${String(Date.now())}-${String(localImgCounter)}`;
        const entry: LocalStagedImage = {
            localId,
            attachmentId: null,
            fileName: prepared.fileName,
            mimeType: prepared.mimeType,
            byteSize: prepared.byteSize,
            thumbDataUrl: prepared.thumbDataUrl,
            previewDataUrl: prepared.previewDataUrl,
            uploading: true,
            error: null,
        };
        stagedImages.value = [...stagedImages.value, entry];

        const res = await remote.stageImage({
            dataBase64: prepared.dataBase64,
            mimeType: prepared.mimeType,
            fileName: prepared.fileName,
        });
        if (disposed) return;

        if (res.ok) {
            rememberImagePreview(res.value.attachmentId, prepared.previewDataUrl);
            stagedImages.value = stagedImages.value.map((item) =>
                item.localId === localId
                    ? {
                          ...item,
                          attachmentId: res.value.attachmentId,
                          byteSize: res.value.byteSize,
                          uploading: false,
                          error: null,
                      }
                    : item,
            );
        } else {
            const errMsg = describeFailure(res);
            stagedImages.value = stagedImages.value.map((item) =>
                item.localId === localId ? {...item, uploading: false, error: errMsg} : item,
            );
            problem.value = errMsg;
        }
    };

    const removeLocalImage = async (localId: string): Promise<void> => {
        const target = stagedImages.value.find((i) => i.localId === localId);
        stagedImages.value = stagedImages.value.filter((i) => i.localId !== localId);
        if (target?.attachmentId) {
            imagePreviewCache.delete(target.attachmentId);
            await remote.removeStagedImage({attachmentId: target.attachmentId});
        }
    };

    const pushHistory = (text: string): void => {
        const clean = text.trim();
        if (!clean) return;
        const filtered = inputHistory.value.filter((item) => item !== clean);
        inputHistory.value = [clean, ...filtered].slice(0, 50);
    };

    const sendPrompt = async (
        overrideText?: string,
        overridePaths?: ReadonlyArray<string>,
        options?: {readonly queueIfBusy?: boolean},
    ): Promise<void> => {
        if (sendingPrompt) return;
        const raw = (overrideText ?? draftText.value).trim();
        const readyImages =
            overrideText === undefined
                ? stagedImages.value.filter((i) => !i.uploading && !i.error && i.attachmentId !== null)
                : [];
        if (!raw && readyImages.length === 0) return;
        if (overrideText === undefined && hasUploadingImages.value) return;

        const attachments =
            overridePaths !== undefined ? [...overridePaths] : [...attachedPaths.value];
        const prevImages = overrideText === undefined ? [...stagedImages.value] : [];
        const imagePayload: ChatImageAttachment[] = readyImages.map((i) => ({
            attachmentId: i.attachmentId!,
            fileName: i.fileName,
            mimeType: i.mimeType,
            byteSize: i.byteSize,
            thumbDataUrl: i.thumbDataUrl,
        }));

        const restoreDraftOnFailure = (): void => {
            if (overrideText !== undefined) return;
            if (!draftText.value) {
                draftText.value = raw;
            }
            if (attachments.length > 0) {
                attachedPaths.value = [...new Set([...attachments, ...attachedPaths.value])];
            }
            if (prevImages.length > 0) {
                const prevIds = new Set(prevImages.map((i) => i.localId));
                stagedImages.value = [
                    ...prevImages,
                    ...stagedImages.value.filter((cur) => !prevIds.has(cur.localId)),
                ];
            }
        };

        // Clear draft immediately before async connect/send so user input during connect isn't lost
        if (overrideText === undefined) {
            draftText.value = "";
            attachedPaths.value = [];
            stagedImages.value = [];
        }

        sendingPrompt = true;
        problem.value = null;
        try {
            await ensureStarted();
            if (disposed) return;

            const stickersPrompt = raw.startsWith("/new") ? await resolveStickersPrompt() : undefined;
            const res = await remote.sendPrompt({
                text: raw,
                ...(attachments.length > 0 ? {attachedPaths: attachments} : {}),
                ...(imagePayload.length > 0 ? {imageAttachments: imagePayload} : {}),
                ...(options?.queueIfBusy ? {queueIfBusy: true} : {}),
                ...(stickersPrompt ? {stickersPrompt} : {}),
            });
            if (disposed) return;

            if (!res.ok) {
                restoreDraftOnFailure();
                problem.value = describeFailure(res);
                return;
            }
            if (raw) pushHistory(raw);
        } catch (error) {
            if (!disposed) {
                restoreDraftOnFailure();
                problem.value = error instanceof Error ? error.message : String(error);
            }
        } finally {
            sendingPrompt = false;
        }
    };

    const cancelQueuedMessage = async (queueId: string): Promise<void> => {
        const res = await remote.cancelQueuedMessage({queueId});
        if (!disposed && res.ok) {
            applySnapshot(res.value, false);
        }
    };

    const popQueuedMessage = async (queueId: string): Promise<boolean> => {
        const res = await remote.popQueuedMessage({queueId});
        if (disposed || !res.ok) return false;
        applySnapshot(res.value.snapshot, false);
        if (res.value.found) {
            draftText.value = res.value.text;
            attachedPaths.value = [...res.value.attachedPaths];
            if (res.value.imageAttachments && res.value.imageAttachments.length > 0) {
                const existingAttachIds = new Set(
                    stagedImages.value.map((i) => i.attachmentId).filter((id): id is string => id !== null),
                );
                const restored: LocalStagedImage[] = [];
                for (const img of res.value.imageAttachments) {
                    if (existingAttachIds.has(img.attachmentId)) continue;
                    localImgCounter += 1;
                    const preview = imagePreviewCache.get(img.attachmentId) ?? img.thumbDataUrl ?? "";
                    restored.push({
                        localId: `restored-img-${String(Date.now())}-${String(localImgCounter)}`,
                        attachmentId: img.attachmentId,
                        fileName: img.fileName,
                        mimeType: img.mimeType,
                        byteSize: img.byteSize,
                        thumbDataUrl: img.thumbDataUrl ?? preview,
                        previewDataUrl: preview,
                        uploading: false,
                        error: null,
                    });
                }
                if (restored.length > 0) {
                    stagedImages.value = [...stagedImages.value, ...restored];
                }
            }
        }
        return res.value.found;
    };

    const cancelTurn = async (): Promise<void> => {
        await remote.cancelTurn({});
    };

    const replyPermission = async (requestId: string, optionId: string): Promise<void> => {
        const res = await remote.replyPermission({requestId, optionId});
        if (!res.ok) {
            problem.value = describeFailure(res);
        }
    };

    const setModel = async (modelId: string): Promise<void> => {
        problem.value = null;
        const res = await remote.setModel({modelId});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, false);
        } else {
            problem.value = describeFailure(res);
        }
    };

    const setMode = async (modeId: string): Promise<void> => {
        problem.value = null;
        const res = await remote.setMode({modeId});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, false);
        } else {
            problem.value = describeFailure(res);
        }
    };

    const setConfigOption = async (configId: string, value: string): Promise<void> => {
        problem.value = null;
        const res = await remote.setConfigOption({configId, value});
        if (disposed) return;
        if (res.ok) {
            applySnapshot(res.value, false);
        } else {
            problem.value = describeFailure(res);
        }
    };

    const loadFiles = async (): Promise<void> => {
        loadingFiles.value = true;
        try {
            const res = await remote.listWorkspaceFiles({});
            if (!disposed) {
                if (res.ok) {
                    files.value = res.value;
                } else {
                    problem.value = describeFailure(res);
                }
            }
        } finally {
            loadingFiles.value = false;
        }
    };

    const loadDirectories = async (): Promise<void> => {
        const res = await remote.listProjectDirectories({});
        if (!disposed && res.ok) {
            directories.value = res.value;
        }
    };

    const applyToChapter = async (input: {
        mode: "create" | "overwrite" | "append";
        targetPath: string;
        title?: string;
        content: string;
        asContentFolder?: boolean;
    }): Promise<{ok: true; result: ApplyChapterResult} | {ok: false; reason: string}> => {
        const res = await remote.applyToChapter(input);
        if (disposed) return {ok: false, reason: "已关闭"};
        if (res.ok) {
            void loadFiles();
            void loadDirectories();
            return {ok: true, result: res.value};
        }
        return {ok: false, reason: describeFailure(res)};
    };

    const readFilePreview = async (path: string): Promise<FilePreviewResult | null> => {
        const res = await remote.readFilePreview({path});
        if (disposed) return null;
        if (res.ok) return res.value;
        problem.value = describeFailure(res);
        return null;
    };

    const toggleAttach = (path: string): void => {
        if (attachedPaths.value.includes(path)) {
            attachedPaths.value = attachedPaths.value.filter((p) => p !== path);
        } else {
            attachedPaths.value = [...attachedPaths.value, path];
        }
    };

    const loadIntoDraft = (text: string, paths?: ReadonlyArray<string>): void => {
        draftText.value = text;
        if (paths) {
            attachedPaths.value = [...new Set(paths)];
        }
    };

    const clearProblem = (): void => {
        problem.value = null;
        dismissedBackendError.value = snapshot.value.meta.lastError;
    };

    const dispose = (): void => {
        disposed = true;
        if (deltaRafId !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(deltaRafId);
            deltaRafId = null;
        }
        pendingDeltas.clear();
        subscription?.release();
        subscription = null;
        imagePreviewCache.clear();
    };

    return {
        snapshot,
        meta,
        messages,
        queuedMessages,
        isBusy,
        synced,
        problem,
        activeProblem,
        files,
        directories,
        loadingFiles,
        attachedPaths,
        stagedImages,
        hasUploadingImages,
        draftText,
        inputHistory,
        setStickersPromptProvider,
        getImagePreviewUrl,
        ensureStarted,
        reconnect,
        newSession,
        loadSession,
        refreshSessions,
        renameSession,
        setSessionArchived,
        stagePreparedImage,
        removeLocalImage,
        sendPrompt,
        cancelQueuedMessage,
        popQueuedMessage,
        cancelTurn,
        replyPermission,
        setModel,
        setMode,
        setConfigOption,
        loadFiles,
        loadDirectories,
        applyToChapter,
        readFilePreview,
        toggleAttach,
        loadIntoDraft,
        clearProblem,
        dispose,
    };
}
