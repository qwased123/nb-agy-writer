import {commandServiceKey} from "@notnotype/nb-plugin-sdk/commands";
import {OPEN_VIEW_COMMAND, statusItem, view} from "@notnotype/nb-plugin-sdk/workbench";

import {
    agyWriterContract,
    newSessionCommand,
    openViewCommand,
    plugin,
} from "../shared/contracts";
import {
    createStickerBridge,
    nativeStickerDirectoryKey,
    nativeStickerPickerKey,
    nativeStickersCatalogMirror,
} from "./native-stickers";
import type {NativeCatalogLookup} from "./native-stickers";
import {createAgyWriterStore} from "./writer-store";

const agyPanel = view(plugin, {
    name: "panel",
    icon: "i-lucide-sparkles",
    location: "auxiliarybar",
    layout: "fill",
    minimumSize: {width: 260},
    actions: [
        {
            command: newSessionCommand.id,
            icon: "i-lucide-plus",
            placement: "inline",
        },
    ],
    load: () => import("./AgyWriterView.vue"),
});

const agyStatusItem = statusItem(plugin, {
    name: "status",
    alignment: "right",
    order: 20,
    priority: 10,
    command: agyPanel,
});

export const browserPlugin = plugin.definition([
    plugin.entry({
        location: "browser",
        activationEvents: ["onStartup"],
        dependencies: [
            {key: commandServiceKey},
            {key: nativeStickerDirectoryKey, required: false},
            {key: nativeStickerPickerKey, required: false},
        ],
        contributions: {
            panel: agyPanel,
            status: agyStatusItem,
            open: openViewCommand,
            newSession: newSessionCommand,
        },
        activate: async (context) => {
            const commands = context.services.require(commandServiceKey);
            const remote = context.remote.use(agyWriterContract);

            const [dirRes, pickerRes] = await Promise.all([
                context.services.resolve(nativeStickerDirectoryKey).catch(() => null),
                context.services.resolve(nativeStickerPickerKey).catch(() => null),
            ]);

            const nativeCatalog = context.remote.use(nativeStickersCatalogMirror);
            const catalogRemote: NativeCatalogLookup = {
                packs: () => nativeCatalog.packs({}),
                pack: (input) => nativeCatalog.pack(input),
            };

            const stickerBridge = createStickerBridge({
                directory: dirRes && dirRes.status === "resolved" ? dirRes.instance : null,
                picker: pickerRes && pickerRes.status === "resolved" ? pickerRes.instance : null,
                catalogRemote,
            });

            const store = createAgyWriterStore({
                getState: (input) => remote.getState(input),
                connect: (input) => remote.connect(input),
                newSession: (input) => remote.newSession(input),
                loadSession: (input) => remote.loadSession(input),
                refreshSessions: (input) => remote.refreshSessions(input),
                renameSession: (input) => remote.renameSession(input),
                setSessionArchived: (input) => remote.setSessionArchived(input),
                stageImage: (input) => remote.stageImage(input),
                removeStagedImage: (input) => remote.removeStagedImage(input),
                sendPrompt: (input) => remote.sendPrompt(input),
                cancelQueuedMessage: (input) => remote.cancelQueuedMessage(input),
                popQueuedMessage: (input) => remote.popQueuedMessage(input),
                cancelTurn: (input) => remote.cancelTurn(input),
                replyPermission: (input) => remote.replyPermission(input),
                setModel: (input) => remote.setModel(input),
                setMode: (input) => remote.setMode(input),
                setConfigOption: (input) => remote.setConfigOption(input),
                listWorkspaceFiles: (input) => remote.listWorkspaceFiles(input),
                listProjectDirectories: (input) => remote.listProjectDirectories(input),
                applyToChapter: (input) => remote.applyToChapter(input),
                readFilePreview: (input) => remote.readFilePreview(input),
                subscribe: (listener, onResync) =>
                    remote.events.changed.subscribe({}, listener, {onResync}),
            });

            store.setStickersPromptProvider(() => stickerBridge.buildPromptSummary());

            context.onStop(() => {
                stickerBridge.dispose();
                store.dispose();
            });

            return {
                contributions: {
                    panel: agyPanel.implement(() => ({store, stickerBridge})),
                    status: agyStatusItem.implement({
                        text: () => {
                            const meta = store.meta.value;
                            if (meta.connecting) return "AGY 连接中";
                            if (meta.turnStatus === "running") return "AGY 生成中";
                            if (meta.turnStatus === "waiting_permission") return "AGY 待确认";
                            if (meta.turnStatus === "error") return "AGY 异常";
                            return "AGY";
                        },
                        tooltip: () => {
                            const meta = store.meta.value;
                            const model = meta.availableModels.find((m) => m.id === meta.currentModelId)?.name;
                            return model ? `AGY 写作助手 · ${model}` : "点击打开 AGY 写作助手";
                        },
                        state: () => {
                            const meta = store.meta.value;
                            if (meta.turnStatus === "waiting_permission") return "warning";
                            if (meta.turnStatus === "error") return "error";
                            return "normal";
                        },
                        icon: () => {
                            const meta = store.meta.value;
                            if (meta.connecting || meta.turnStatus === "running") {
                                return {name: "i-lucide-loader-circle", spin: true};
                            }
                            if (meta.turnStatus === "waiting_permission") {
                                return {name: "i-lucide-shield-alert"};
                            }
                            return {name: "i-lucide-sparkles", muted: !meta.connected};
                        },
                    }),
                    open: openViewCommand.implement(async () => {
                        const opened = await commands.execute(OPEN_VIEW_COMMAND, {
                            viewId: agyPanel.id,
                        });
                        return opened.ok
                            ? {ok: true, value: null}
                            : {ok: false, code: opened.code, reason: opened.reason};
                    }),
                    newSession: newSessionCommand.implement(async () => {
                        await commands.execute(OPEN_VIEW_COMMAND, {viewId: agyPanel.id});
                        await store.newSession();
                        return propsProblemResult(store.problem.value);
                    }),
                },
            };
        },
    }),
]);

function propsProblemResult(problem: string | null) {
    return problem === null
        ? ({ok: true, value: null} as const)
        : ({ok: false, code: "execution-error", reason: problem} as const);
}
