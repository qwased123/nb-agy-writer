import {Type} from "typebox";
import type {Static} from "typebox";

import {definePlugin, remoteService} from "@notnotype/nb-plugin-sdk";
import {command} from "@notnotype/nb-plugin-sdk/commands";
import {defineRecord} from "@notnotype/nb-plugin-sdk/storage";
import {section, setting} from "@notnotype/nb-plugin-sdk/settings";
import {pluginText} from "@notnotype/nb-plugin-sdk/text";

export const plugin = definePlugin({
    id: "qwased123.agy-writer",
    version: "0.4.3",
    locations: ["project", "server", "browser"],
});

const text = pluginText<typeof import("../locales/zh-CN.json")>(plugin.id);

export const mainSection = section(plugin, {
    name: "main",
    icon: "i-lucide-sparkles",
    groups: [
        {id: "agent"},
        {id: "writing"},
    ],
});

export const defaultModelSetting = setting(plugin, {
    name: "defaultModel",
    schema: Type.String({maxLength: 120}),
    default: "",
    description: text("settings.defaultModel.description"),
    layers: ["user", "project"],
    applies: "next-session",
    section: mainSection,
    group: "agent",
});

export const defaultModeSetting = setting(plugin, {
    name: "defaultMode",
    schema: Type.Union([
        Type.Literal("default"),
        Type.Literal("accept-edits"),
        Type.Literal("auto"),
        Type.Literal("plan"),
    ]),
    default: "default",
    description: text("settings.defaultMode.description"),
    layers: ["user", "project"],
    applies: "next-session",
    section: mainSection,
    group: "agent",
});

export const systemPromptSetting = setting(plugin, {
    name: "systemPrompt",
    schema: Type.String({maxLength: 4000}),
    default:
        "你正在 NeuroBook 写作工作区内协助作者进行长篇写作与设定梳理。当前工作目录即为作品工程根目录，你可以通过文件工具阅读大纲、设定、人物卡与已有章节（.md）。除非作者明确要求直接修改文件或处于授权模式，否则优先在回复中给出完整修改方案或正文，并谨慎对待新建章节与目录结构变更。",
    description: text("settings.systemPrompt.description"),
    layers: ["user", "project"],
    applies: "next-session",
    section: mainSection,
    group: "writing",
});

export const agyBinarySetting = setting(plugin, {
    name: "agyBinary",
    schema: Type.String({maxLength: 260}),
    default: "agy",
    description: text("settings.agyBinary.description"),
    layers: ["user"],
    applies: "restart",
    section: mainSection,
    group: "agent",
});

export const openViewCommand = command(plugin, {
    name: "open",
    description: "Open the Agy Writer view in the workbench",
    effect: "read",
});

export const newSessionCommand = command(plugin, {
    name: "new-session",
    description: "Start a fresh Agy Writer session for the current book",
    effect: "write",
});

export const CustomSessionTitleSchema = Type.Object(
    {
        sessionId: Type.String({minLength: 1}),
        title: Type.String({minLength: 1}),
    },
    {additionalProperties: false},
);

export type CustomSessionTitle = Static<typeof CustomSessionTitleSchema>;

/** Persisted per-book session preferences stored in .nbook/storage.sqlite */
export const BookAgentRecordSchema = Type.Object(
    {
        activeSessionId: Type.Union([Type.String(), Type.Null()]),
        preferredModelId: Type.Union([Type.String(), Type.Null()]),
        preferredModeId: Type.Union([Type.String(), Type.Null()]),
        hiddenSessionIds: Type.Optional(Type.Array(Type.String())),
        customTitles: Type.Optional(Type.Array(CustomSessionTitleSchema)),
    },
    {additionalProperties: false},
);

export type BookAgentRecord = Static<typeof BookAgentRecordSchema>;

export const bookAgentRecord = defineRecord({
    key: "book-agent-state",
    scope: "project",
    locality: "shared",
    version: 1,
    schema: BookAgentRecordSchema,
});

export const ModelOptionSchema = Type.Object(
    {
        id: Type.String(),
        name: Type.String(),
    },
    {additionalProperties: false},
);

export const ModeOptionSchema = Type.Object(
    {
        id: Type.String(),
        name: Type.String(),
        description: Type.Optional(Type.String()),
    },
    {additionalProperties: false},
);

export const ConfigOptionValueSchema = Type.Object(
    {
        value: Type.String(),
        name: Type.String(),
        description: Type.Optional(Type.String()),
    },
    {additionalProperties: false},
);

export type ConfigOptionValue = Static<typeof ConfigOptionValueSchema>;

export const AvailableCommandSchema = Type.Object(
    {
        name: Type.String(),
        description: Type.String(),
        inputHint: Type.Optional(Type.String()),
    },
    {additionalProperties: false},
);

export type AvailableCommand = Static<typeof AvailableCommandSchema>;

export const ToolDiffItemSchema = Type.Object(
    {
        path: Type.String(),
        oldText: Type.String(),
        newText: Type.String(),
        addedLines: Type.Number(),
        removedLines: Type.Number(),
    },
    {additionalProperties: false},
);

export type ToolDiffItem = Static<typeof ToolDiffItemSchema>;

export const ToolCallItemSchema = Type.Object(
    {
        toolCallId: Type.String(),
        name: Type.String(),
        title: Type.String(),
        kind: Type.String(),
        status: Type.String(),
        inputSummary: Type.String(),
        outputSummary: Type.String(),
        locations: Type.Optional(Type.Array(Type.String())),
        diffs: Type.Optional(Type.Array(ToolDiffItemSchema)),
        startedAt: Type.Optional(Type.Number()),
        finishedAt: Type.Optional(Type.Number()),
    },
    {additionalProperties: false},
);

export type ToolCallItem = Static<typeof ToolCallItemSchema>;

export const ChatImageAttachmentSchema = Type.Object(
    {
        attachmentId: Type.String({minLength: 1}),
        fileName: Type.String(),
        mimeType: Type.String(),
        byteSize: Type.Number(),
        thumbDataUrl: Type.Optional(Type.String({maxLength: 64_000})),
    },
    {additionalProperties: false},
);

export type ChatImageAttachment = Static<typeof ChatImageAttachmentSchema>;

export const QueuedMessageSchema = Type.Object(
    {
        queueId: Type.String({minLength: 1}),
        text: Type.String(),
        attachedPaths: Type.Array(Type.String()),
        imageCount: Type.Number(),
        createdAt: Type.Number(),
    },
    {additionalProperties: false},
);

export type QueuedMessage = Static<typeof QueuedMessageSchema>;

export const ChatMessageSchema = Type.Object(
    {
        id: Type.String(),
        role: Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("system")]),
        text: Type.String(),
        thoughts: Type.String(),
        toolCalls: Type.Array(ToolCallItemSchema),
        streaming: Type.Boolean(),
        stopReason: Type.Union([Type.String(), Type.Null()]),
        createdAt: Type.Number(),
        durationMs: Type.Optional(Type.Number()),
        modelLabel: Type.Optional(Type.String()),
        attachedPaths: Type.Optional(Type.Array(Type.String())),
        images: Type.Optional(Type.Array(ChatImageAttachmentSchema)),
    },
    {additionalProperties: false},
);

export type ChatMessage = Static<typeof ChatMessageSchema>;

export const PermissionOptionSchema = Type.Object(
    {
        optionId: Type.String(),
        name: Type.String(),
        kind: Type.String(),
    },
    {additionalProperties: false},
);

export const PendingPermissionSchema = Type.Object(
    {
        requestId: Type.String(),
        sessionId: Type.String(),
        toolCallId: Type.String(),
        name: Type.String(),
        title: Type.String(),
        kind: Type.String(),
        rawInputJson: Type.String(),
        diff: Type.Optional(ToolDiffItemSchema),
        options: Type.Array(PermissionOptionSchema),
    },
    {additionalProperties: false},
);

export type PendingPermission = Static<typeof PendingPermissionSchema>;

export const SessionSummarySchema = Type.Object(
    {
        sessionId: Type.String(),
        title: Type.String(),
        updatedAt: Type.String(),
        archived: Type.Optional(Type.Boolean()),
        customTitle: Type.Optional(Type.Boolean()),
    },
    {additionalProperties: false},
);

export type SessionSummary = Static<typeof SessionSummarySchema>;

export const UsageInfoSchema = Type.Object(
    {
        used: Type.Number(),
        size: Type.Number(),
    },
    {additionalProperties: false},
);

export const WorkspaceFileEntrySchema = Type.Object(
    {
        path: Type.String(),
        title: Type.String(),
        folder: Type.String(),
    },
    {additionalProperties: false},
);

export type WorkspaceFileEntry = Static<typeof WorkspaceFileEntrySchema>;

export const WorkspaceDirEntrySchema = Type.Object(
    {
        path: Type.String(),
        title: Type.String(),
        folder: Type.String(),
    },
    {additionalProperties: false},
);

export type WorkspaceDirEntry = Static<typeof WorkspaceDirEntrySchema>;

export const ApplyChapterResultSchema = Type.Object(
    {
        path: Type.String(),
        mode: Type.Union([Type.Literal("create"), Type.Literal("overwrite"), Type.Literal("append")]),
        charsWritten: Type.Number(),
    },
    {additionalProperties: false},
);

export type ApplyChapterResult = Static<typeof ApplyChapterResultSchema>;

export const RulesLoadedInfoSchema = Type.Object(
    {
        userRules: Type.Boolean(),
        bookRules: Type.Boolean(),
    },
    {additionalProperties: false},
);

export type RulesLoadedInfo = Static<typeof RulesLoadedInfoSchema>;

export const FilePreviewResultSchema = Type.Object(
    {
        path: Type.String(),
        content: Type.String(),
        truncated: Type.Boolean(),
        totalChars: Type.Number(),
    },
    {additionalProperties: false},
);

export type FilePreviewResult = Static<typeof FilePreviewResultSchema>;

export const WriterMetaSchema = Type.Object(
    {
        connected: Type.Boolean(),
        connecting: Type.Boolean(),
        projectRoot: Type.Union([Type.String(), Type.Null()]),
        activeSessionId: Type.Union([Type.String(), Type.Null()]),
        sessionTitle: Type.Union([Type.String(), Type.Null()]),
        turnStatus: Type.Union([
            Type.Literal("idle"),
            Type.Literal("running"),
            Type.Literal("waiting_permission"),
            Type.Literal("error"),
        ]),
        lastError: Type.Union([Type.String(), Type.Null()]),
        currentModelId: Type.Union([Type.String(), Type.Null()]),
        availableModels: Type.Array(ModelOptionSchema),
        currentModeId: Type.Union([Type.String(), Type.Null()]),
        availableModes: Type.Array(ModeOptionSchema),
        currentThoughtLevel: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        thoughtLevelOptions: Type.Optional(Type.Array(ConfigOptionValueSchema)),
        availableCommands: Type.Optional(Type.Array(AvailableCommandSchema)),
        queuedMessages: Type.Optional(Type.Array(QueuedMessageSchema)),
        rulesLoaded: Type.Optional(RulesLoadedInfoSchema),
        mcpEnabled: Type.Optional(Type.Boolean()),
        worldToolsEnabled: Type.Optional(Type.Boolean()),
        usage: Type.Union([UsageInfoSchema, Type.Null()]),
        sessions: Type.Array(SessionSummarySchema),
    },
    {additionalProperties: false},
);

export type WriterMeta = Static<typeof WriterMetaSchema>;

export const WriterSnapshotSchema = Type.Object(
    {
        revision: Type.Number(),
        meta: WriterMetaSchema,
        messages: Type.Array(ChatMessageSchema),
        pendingPermission: Type.Union([PendingPermissionSchema, Type.Null()]),
    },
    {additionalProperties: false},
);

export type WriterSnapshot = Static<typeof WriterSnapshotSchema>;

export const WriterStreamEventSchema = Type.Union([
    Type.Object(
        {
            kind: Type.Literal("snapshot"),
            snapshot: WriterSnapshotSchema,
        },
        {additionalProperties: false},
    ),
    Type.Object(
        {
            kind: Type.Literal("meta"),
            revision: Type.Number(),
            meta: WriterMetaSchema,
        },
        {additionalProperties: false},
    ),
    Type.Object(
        {
            kind: Type.Literal("message_upsert"),
            revision: Type.Number(),
            message: ChatMessageSchema,
        },
        {additionalProperties: false},
    ),
    Type.Object(
        {
            kind: Type.Literal("text_delta"),
            revision: Type.Number(),
            messageId: Type.String(),
            channel: Type.Union([Type.Literal("text"), Type.Literal("thought")]),
            delta: Type.String(),
        },
        {additionalProperties: false},
    ),
    Type.Object(
        {
            kind: Type.Literal("tool_update"),
            revision: Type.Number(),
            messageId: Type.String(),
            toolCall: ToolCallItemSchema,
        },
        {additionalProperties: false},
    ),
    Type.Object(
        {
            kind: Type.Literal("permission"),
            revision: Type.Number(),
            pendingPermission: Type.Union([PendingPermissionSchema, Type.Null()]),
        },
        {additionalProperties: false},
    ),
]);

export type WriterStreamEvent = Static<typeof WriterStreamEventSchema>;

const Empty = Type.Object({}, {additionalProperties: false});
const ErrorDetail = Type.Object({reason: Type.String()}, {additionalProperties: false});

export const agyWriterContract = remoteService(plugin, {
    name: "agent",
    version: 1,
    provider: "project",
    callers: ["browser"],
    methods: {
        getState: {
            input: Empty,
            output: WriterSnapshotSchema,
            effect: "read",
            errors: {"backend-error": ErrorDetail},
        },
        connect: {
            input: Type.Object(
                {
                    force: Type.Optional(Type.Boolean()),
                    stickersPrompt: Type.Optional(Type.String({maxLength: 7000})),
                },
                {additionalProperties: false},
            ),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        newSession: {
            input: Type.Object(
                {
                    stickersPrompt: Type.Optional(Type.String({maxLength: 7000})),
                },
                {additionalProperties: false},
            ),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        loadSession: {
            input: Type.Object({sessionId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        refreshSessions: {
            input: Empty,
            output: Type.Array(SessionSummarySchema),
            effect: "read",
            errors: {"acp-error": ErrorDetail},
        },
        renameSession: {
            input: Type.Object(
                {
                    sessionId: Type.String({minLength: 1}),
                    title: Type.String({minLength: 1, maxLength: 120}),
                },
                {additionalProperties: false},
            ),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"backend-error": ErrorDetail},
        },
        setSessionArchived: {
            input: Type.Object(
                {
                    sessionId: Type.String({minLength: 1}),
                    archived: Type.Boolean(),
                },
                {additionalProperties: false},
            ),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"backend-error": ErrorDetail},
        },
        stageImage: {
            input: Type.Object(
                {
                    dataBase64: Type.String({minLength: 1, maxLength: 960_000}),
                    mimeType: Type.String({minLength: 1, maxLength: 64}),
                    fileName: Type.String({minLength: 1, maxLength: 200}),
                },
                {additionalProperties: false},
            ),
            output: ChatImageAttachmentSchema,
            effect: "write",
            errors: {
                "invalid-image": ErrorDetail,
                "too-large": ErrorDetail,
            },
        },
        removeStagedImage: {
            input: Type.Object({attachmentId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: Type.Object({removed: Type.Boolean()}, {additionalProperties: false}),
            effect: "write",
        },
        sendPrompt: {
            input: Type.Object(
                {
                    text: Type.String(),
                    attachedPaths: Type.Optional(Type.Array(Type.String())),
                    imageAttachments: Type.Optional(Type.Array(ChatImageAttachmentSchema)),
                    queueIfBusy: Type.Optional(Type.Boolean()),
                    stickersPrompt: Type.Optional(Type.String({maxLength: 7000})),
                },
                {additionalProperties: false},
            ),
            output: Type.Object(
                {
                    messageId: Type.String(),
                    sessionId: Type.String(),
                    queued: Type.Optional(Type.Boolean()),
                    queueId: Type.Optional(Type.String()),
                    handledLocally: Type.Optional(Type.Boolean()),
                },
                {additionalProperties: false},
            ),
            effect: "write",
            errors: {
                busy: ErrorDetail,
                "bad-prompt": ErrorDetail,
                "acp-error": ErrorDetail,
            },
        },
        cancelQueuedMessage: {
            input: Type.Object({queueId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: WriterSnapshotSchema,
            effect: "write",
        },
        popQueuedMessage: {
            input: Type.Object({queueId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: Type.Object(
                {
                    found: Type.Boolean(),
                    text: Type.String(),
                    attachedPaths: Type.Array(Type.String()),
                    imageAttachments: Type.Optional(Type.Array(ChatImageAttachmentSchema)),
                    snapshot: WriterSnapshotSchema,
                },
                {additionalProperties: false},
            ),
            effect: "write",
        },
        cancelTurn: {
            input: Empty,
            output: Type.Object({cancelled: Type.Boolean()}, {additionalProperties: false}),
            effect: "write",
        },
        replyPermission: {
            input: Type.Object(
                {
                    requestId: Type.String({minLength: 1}),
                    optionId: Type.String({minLength: 1}),
                },
                {additionalProperties: false},
            ),
            output: Type.Object({accepted: Type.Boolean()}, {additionalProperties: false}),
            effect: "write",
            errors: {"stale-request": ErrorDetail},
        },
        setModel: {
            input: Type.Object({modelId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        setMode: {
            input: Type.Object({modeId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        setConfigOption: {
            input: Type.Object(
                {
                    configId: Type.String({minLength: 1}),
                    value: Type.String({minLength: 1}),
                },
                {additionalProperties: false},
            ),
            output: WriterSnapshotSchema,
            effect: "write",
            errors: {"acp-error": ErrorDetail},
        },
        listWorkspaceFiles: {
            input: Empty,
            output: Type.Array(WorkspaceFileEntrySchema),
            effect: "read",
        },
        listProjectDirectories: {
            input: Empty,
            output: Type.Array(WorkspaceDirEntrySchema),
            effect: "read",
        },
        applyToChapter: {
            input: Type.Object(
                {
                    mode: Type.Union([
                        Type.Literal("create"),
                        Type.Literal("overwrite"),
                        Type.Literal("append"),
                    ]),
                    targetPath: Type.String({minLength: 1}),
                    title: Type.Optional(Type.String({maxLength: 120})),
                    content: Type.String(),
                    asContentFolder: Type.Optional(Type.Boolean()),
                },
                {additionalProperties: false},
            ),
            output: ApplyChapterResultSchema,
            effect: "write",
            errors: {
                "invalid-path": ErrorDetail,
                "write-failed": ErrorDetail,
            },
        },
        readFilePreview: {
            input: Type.Object({path: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: FilePreviewResultSchema,
            effect: "read",
            errors: {
                "invalid-path": ErrorDetail,
                "read-failed": ErrorDetail,
            },
        },
    },
    events: {
        changed: {
            filter: Empty,
            payload: WriterStreamEventSchema,
        },
    },
});

const WorldBridgeFailureDetail = Type.Object(
    {
        code: Type.String(),
        detail: Type.Optional(Type.String()),
        failure: Type.Optional(Type.Unknown()),
    },
    {additionalProperties: false},
);

const WorldBridgeCallInput = Type.Object(
    {
        projectId: Type.String({minLength: 1}),
        method: Type.String({minLength: 1}),
        params: Type.Unknown(),
    },
    {additionalProperties: false},
);

/**
 * Private server-side bridge for calling NeuroBook's internal `nbook.canon/world`
 * and `nbook.plot/world` contracts (whose callers exclude `"project"`).
 */
export const agyWorldBridgeContract = remoteService(plugin, {
    name: "world-bridge",
    version: 1,
    provider: "server",
    callers: ["project"],
    methods: {
        probe: {
            input: Type.Object({projectId: Type.String({minLength: 1})}, {additionalProperties: false}),
            output: Type.Object(
                {
                    canonAvailable: Type.Boolean(),
                    plotAvailable: Type.Boolean(),
                },
                {additionalProperties: false},
            ),
            effect: "read",
            errors: {
                "wrong-caller": ErrorDetail,
            },
        },
        canonRead: {
            input: WorldBridgeCallInput,
            output: Type.Unknown(),
            effect: "read",
            errors: {
                "wrong-caller": ErrorDetail,
                "invalid-method": ErrorDetail,
                "world-error": WorldBridgeFailureDetail,
            },
        },
        canonWrite: {
            input: WorldBridgeCallInput,
            output: Type.Unknown(),
            effect: "write",
            errors: {
                "wrong-caller": ErrorDetail,
                "invalid-method": ErrorDetail,
                "world-error": WorldBridgeFailureDetail,
            },
        },
        plotRead: {
            input: WorldBridgeCallInput,
            output: Type.Unknown(),
            effect: "read",
            errors: {
                "wrong-caller": ErrorDetail,
                "invalid-method": ErrorDetail,
                "world-error": WorldBridgeFailureDetail,
            },
        },
    },
});
