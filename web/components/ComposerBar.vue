<script setup lang="ts">
import {computed, nextTick, ref, watch} from "vue";
import type {Component} from "vue";

import {
    AnchoredPopover,
    DetailDialog,
    DropdownMenu,
    IconButton,
    Popover,
    Spinner,
    SuggestionMenu,
    Textarea,
} from "@notnotype/nb-plugin-sdk/components";
import type {
    DropdownMenuItemData,
    SuggestionMenuGroup,
} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import {prepareImageForUpload} from "../image-utils";
import type {NativePickerStickerItem, StickerBridge} from "../native-stickers";
import type {AgyWriterStore, LocalStagedImage} from "../writer-store";

const props = defineProps<{
    store: AgyWriterStore;
    stickerBridge?: StickerBridge | null;
}>();

const emit = defineEmits<{
    (e: "submitted"): void;
    (e: "open-file", path: string): void;
    (e: "preview-image", src: string, title: string): void;
    (e: "open-context"): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);

interface PastedSnippet {
    readonly id: string;
    readonly index: number;
    readonly text: string;
    readonly lineCount: number;
    readonly charCount: number;
}

interface ActiveTrigger {
    readonly kind: "slash" | "file" | "sticker";
    readonly start: number;
    readonly end: number;
    readonly query: string;
}

const PASTE_COLLAPSE_LINES = 20;
const PASTE_COLLAPSE_CHARS = 2000;

const boxRef = ref<HTMLElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

const expanded = ref(false);
const dragging = ref(false);
let dragDepth = 0;
const caretPos = ref(0);
const dismissedKey = ref<string | null>(null);
const activeMenuId = ref<string | null>(null);
const activeStickerIdx = ref(0);

const stickerPopoverOpen = ref(false);
const nativeStickerPanel = ref<Component | null>(null);
const loadingStickerPanel = ref(false);

const pastedSnippets = ref<PastedSnippet[]>([]);
let pasteCounter = 0;
const pastePreviewOpen = ref(false);
const pastePreviewTitle = ref("");
const pastePreviewContent = ref("");

const historyIndex = ref(-1);
const historySavedDraft = ref("");

const isRunningOrWaiting = computed(
    () =>
        props.store.meta.value.turnStatus === "running" ||
        props.store.meta.value.turnStatus === "waiting_permission",
);

const hasDraftPayload = computed(
    () =>
        props.store.draftText.value.trim().length > 0 ||
        pastedSnippets.value.length > 0 ||
        props.store.stagedImages.value.some((i) => !i.uploading && !i.error && i.attachmentId !== null),
);

const activeTrigger = computed<ActiveTrigger | null>(() => {
    const src = props.store.draftText.value;
    const pos = Math.min(Math.max(0, caretPos.value), src.length);
    const before = src.slice(0, pos);

    // 1. Leading slash command (/cmd)
    const slashMatch = /^\/([^\s]*)$/.exec(before);
    if (slashMatch && !src.includes("\n")) {
        const key = `slash:0:${slashMatch[1]}`;
        if (dismissedKey.value === key) return null;
        return {kind: "slash", start: 0, end: pos, query: slashMatch[1]};
    }

    // 2. @file mention
    const fileMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (fileMatch) {
        const start = pos - fileMatch[1].length - 1;
        const key = `file:${String(start)}:${fileMatch[1]}`;
        if (dismissedKey.value === key) return null;
        return {kind: "file", start, end: pos, query: fileMatch[1]};
    }

    // 3. :sticker autocomplete (only when native stickers bridge is available)
    if (props.stickerBridge?.available.value) {
        const stickerMatch = /(?:^|[^\w:]):([a-z0-9._\-\/\p{L}\p{N}_]*)$/u.exec(before);
        if (stickerMatch) {
            const start = pos - stickerMatch[1].length - 1;
            const key = `sticker:${String(start)}:${stickerMatch[1]}`;
            if (dismissedKey.value === key) return null;
            return {kind: "sticker", start, end: pos, query: stickerMatch[1]};
        }
    }

    return null;
});

watch(
    () => props.store.meta.value.activeSessionId,
    (nextId, prevId) => {
        if (nextId !== prevId) {
            pastedSnippets.value = [];
            historyIndex.value = -1;
        }
    },
);

watch(
    () => activeTrigger.value?.kind,
    (kind) => {
        if (kind === "file" && props.store.files.value.length === 0 && !props.store.loadingFiles.value) {
            void props.store.loadFiles();
        }
    },
);

const LOCAL_SLASH_COMMANDS = [
    {id: "local:new", name: "new", label: "/new", hint: "新建对话", immediate: true},
    {id: "local:plan", name: "plan", label: "/plan", hint: "切换到计划模式", immediate: true},
    {id: "local:mode", name: "mode", label: "/mode <名称>", hint: "切换执行模式", immediate: false, fill: "/mode "},
    {id: "local:compact", name: "compact", label: "/compact", hint: "压缩当前会话上下文", immediate: true},
    {id: "local:rename", name: "rename", label: "/rename <标题>", hint: "重命名当前会话", immediate: false, fill: "/rename "},
] as const;

const slashGroups = computed<SuggestionMenuGroup[]>(() => {
    if (activeTrigger.value?.kind !== "slash") return [];
    const q = activeTrigger.value.query.trim().toLowerCase();

    const localItems = LOCAL_SLASH_COMMANDS.filter(
        (c) => !q || c.name.includes(q) || c.hint.toLowerCase().includes(q),
    ).map((c) => ({
        id: c.id,
        label: c.label,
        hint: c.hint,
        iconClass: "i-lucide-square-slash",
    }));

    const localNameSet = new Set<string>(LOCAL_SLASH_COMMANDS.map((c) => c.name));
    const acpItems = (props.store.meta.value.availableCommands ?? [])
        .filter((c) => !localNameSet.has(c.name.toLowerCase()))
        .filter(
            (c) =>
                !q ||
                c.name.toLowerCase().includes(q) ||
                c.description.toLowerCase().includes(q),
        )
        .slice(0, 24)
        .map((c) => ({
            id: `acp:${c.name}`,
            label: `/${c.name}`,
            hint: c.description || c.inputHint || "",
            iconClass: "i-lucide-sparkles",
        }));

    const groups: SuggestionMenuGroup[] = [];
    if (localItems.length > 0) groups.push({id: "local-cmd", label: "快捷命令", items: localItems});
    if (acpItems.length > 0) groups.push({id: "acp-cmd", label: "AGY 命令与 Skills", items: acpItems});
    return groups;
});

const fileGroups = computed<SuggestionMenuGroup[]>(() => {
    if (activeTrigger.value?.kind !== "file") return [];
    const q = activeTrigger.value.query.trim().toLowerCase();
    const matched = props.store.files.value
        .filter(
            (f) =>
                !q ||
                f.title.toLowerCase().includes(q) ||
                f.path.toLowerCase().includes(q),
        )
        .slice(0, 20);
    if (matched.length === 0) return [];
    return [
        {
            id: "workspace-files",
            label: "当前作品文件",
            items: matched.map((f) => ({
                id: `file:${f.path}`,
                label: f.title,
                hint: f.path,
                iconClass: "i-lucide-file-text",
                checked: props.store.attachedPaths.value.includes(f.path),
            })),
        },
    ];
});

const suggestionMenuGroups = computed<SuggestionMenuGroup[]>(() => {
    if (activeTrigger.value?.kind === "slash") return slashGroups.value;
    if (activeTrigger.value?.kind === "file") return fileGroups.value;
    return [];
});

const suggestionFlatIds = computed(() =>
    suggestionMenuGroups.value.flatMap((g) => g.items.map((item) => item.id)),
);

const showSuggestionMenu = computed(() => {
    const kind = activeTrigger.value?.kind;
    if (kind === "slash") return suggestionFlatIds.value.length > 0;
    if (kind === "file") return props.store.loadingFiles.value || suggestionFlatIds.value.length > 0;
    return false;
});

const stickerResults = computed<ReadonlyArray<NativePickerStickerItem>>(() => {
    if (activeTrigger.value?.kind !== "sticker" || !props.stickerBridge?.available.value) return [];
    return props.stickerBridge.search(activeTrigger.value.query, 8);
});

const showStickerAutocomplete = computed(
    () => activeTrigger.value?.kind === "sticker" && stickerResults.value.length > 0,
);

watch(suggestionFlatIds, (ids) => {
    if (ids.length === 0) {
        activeMenuId.value = null;
    } else if (!activeMenuId.value || !ids.includes(activeMenuId.value)) {
        activeMenuId.value = ids[0];
    }
});

watch(stickerResults, (items) => {
    activeStickerIdx.value = items.length > 0 ? 0 : -1;
});

const addMenuItems = computed<DropdownMenuItemData[]>(() => [
    {
        id: "image",
        label: text("writer.addImage"),
        iconClass: "i-lucide-image",
    },
    {
        id: "mention",
        label: text("writer.mentionFile"),
        iconClass: "i-lucide-at-sign",
    },
    {
        id: "slash",
        label: text("writer.runCommand"),
        iconClass: "i-lucide-square-slash",
    },
]);

const modelMenuItems = computed<DropdownMenuItemData[]>(() =>
    props.store.meta.value.availableModels.map((m) => ({
        id: m.id,
        label: m.name,
        type: "radio",
        group: "model",
        checked: m.id === props.store.meta.value.currentModelId,
    })),
);

const modeMenuItems = computed<DropdownMenuItemData[]>(() =>
    props.store.meta.value.availableModes.map((m) => ({
        id: m.id,
        label: m.name,
        ...(m.description ? {title: m.description} : {}),
        type: "radio",
        group: "mode",
        checked: m.id === props.store.meta.value.currentModeId,
    })),
);

const currentModelLabel = computed(() => {
    const meta = props.store.meta.value;
    const found = meta.availableModels.find((m) => m.id === meta.currentModelId);
    return found?.name ?? meta.currentModelId ?? text("writer.modelPlaceholder");
});

const currentModeLabel = computed(() => {
    const meta = props.store.meta.value;
    const found = meta.availableModes.find((m) => m.id === meta.currentModeId);
    return found?.name ?? meta.currentModeId ?? text("writer.modePlaceholder");
});

const visibleQueue = computed(() => props.store.queuedMessages.value.slice(0, 3));
const extraQueueCount = computed(() => Math.max(0, props.store.queuedMessages.value.length - 3));

const usagePct = computed<number | null>(() => {
    const usage = props.store.meta.value.usage;
    if (!usage || usage.size <= 0) return null;
    return Math.min(100, Math.round((usage.used / usage.size) * 100));
});

const usageRingTone = computed<"normal" | "warning" | "danger">(() => {
    if (usagePct.value === null) return "normal";
    if (usagePct.value >= 90) return "danger";
    if (usagePct.value >= 70) return "warning";
    return "normal";
});

const usageShortLabel = computed(() => {
    const usage = props.store.meta.value.usage;
    if (!usage || usage.size <= 0) return "上下文";
    const pct = Math.min(100, Math.round((usage.used / usage.size) * 100));
    const pctText = usage.used > 0 && pct < 1 ? "<1%" : `${String(pct)}%`;
    return `${pctText} · ${Math.round(usage.used / 1000)}k`;
});

const statusLabel = computed(() => {
    const meta = props.store.meta.value;
    if (meta.connecting) return text("writer.statusConnecting");
    if (!meta.connected) return text("writer.statusOffline");
    switch (meta.turnStatus) {
        case "running":
            return text("writer.statusRunning");
        case "waiting_permission":
            return text("writer.statusWaiting");
        case "error":
            return text("writer.statusError");
        default:
            return text("writer.statusIdle");
    }
});

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const ringDashOffset = computed(() => {
    const pct = usagePct.value ?? 0;
    return RING_CIRCUMFERENCE * (1 - pct / 100);
});

function getTextarea(): HTMLTextAreaElement | null {
    const el = boxRef.value?.querySelector("textarea");
    return el instanceof HTMLTextAreaElement ? el : null;
}

function syncCaretFromDom(): void {
    const ta = getTextarea();
    if (ta) {
        caretPos.value = ta.selectionStart ?? props.store.draftText.value.length;
    }
}

function focusTextarea(pos?: number): void {
    void nextTick(() => {
        const ta = getTextarea();
        if (!ta) return;
        ta.focus();
        const targetPos = pos !== undefined ? pos : ta.value.length;
        ta.setSelectionRange(targetPos, targetPos);
        caretPos.value = targetPos;
    });
}

function insertAtCaret(insertion: string, replaceStart?: number, replaceEnd?: number): void {
    const current = props.store.draftText.value;
    const start = replaceStart !== undefined ? replaceStart : caretPos.value;
    const end = replaceEnd !== undefined ? replaceEnd : caretPos.value;
    const next = current.slice(0, start) + insertion + current.slice(end);
    props.store.draftText.value = next;
    dismissedKey.value = null;
    focusTextarea(start + insertion.length);
}

function handleSuggestionSelect(id: string): void {
    const trigger = activeTrigger.value;
    if (!trigger) return;

    if (id.startsWith("local:")) {
        const local = LOCAL_SLASH_COMMANDS.find((c) => c.id === id);
        if (!local) return;
        if (local.immediate) {
            props.store.draftText.value = `/${local.name}`;
            void submitMessage();
        } else {
            props.store.draftText.value = local.fill;
            focusTextarea(local.fill.length);
        }
        return;
    }

    if (id.startsWith("acp:")) {
        const cmdName = id.slice(4);
        const filled = `/${cmdName} `;
        props.store.draftText.value = filled;
        focusTextarea(filled.length);
        return;
    }

    if (id.startsWith("file:")) {
        const path = id.slice(5);
        if (!props.store.attachedPaths.value.includes(path)) {
            props.store.toggleAttach(path);
        }
        insertAtCaret("", trigger.start, trigger.end);
    }
}

function handleStickerAutocompletePick(item: NativePickerStickerItem): void {
    const trigger = activeTrigger.value;
    if (!trigger) return;
    props.stickerBridge?.recordUsed(item);
    insertAtCaret(item.raw, trigger.start, trigger.end);
}

function handleAddMenuSelect(id: string): void {
    if (id === "image") {
        fileInputRef.value?.click();
    } else if (id === "mention") {
        void props.store.loadFiles();
        const cur = props.store.draftText.value;
        const prefix = cur.length > 0 && !/\s$/.test(cur) ? " @" : "@";
        insertAtCaret(prefix, cur.length, cur.length);
    } else if (id === "slash") {
        props.store.draftText.value = "/";
        focusTextarea(1);
    }
}

async function handleStickerPopoverToggle(open: boolean): Promise<void> {
    stickerPopoverOpen.value = open;
    if (open && !nativeStickerPanel.value && props.stickerBridge?.hasPickerPanel.value) {
        loadingStickerPanel.value = true;
        try {
            nativeStickerPanel.value = await props.stickerBridge.loadNativePanel();
        } finally {
            loadingStickerPanel.value = false;
        }
    }
}

function handleNativeStickerPick(item: NativePickerStickerItem, keepOpen?: boolean): void {
    props.stickerBridge?.recordUsed(item);
    insertAtCaret(item.raw);
    if (!keepOpen) {
        stickerPopoverOpen.value = false;
    }
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

function isImageFile(file: File): boolean {
    if (file.type && file.type.toLowerCase().startsWith("image/")) return true;
    return IMAGE_FILE_EXT_RE.test(file.name);
}

async function processImageFiles(fileList: ReadonlyArray<File>): Promise<void> {
    for (const file of fileList) {
        if (!isImageFile(file)) continue;
        try {
            const prepared = await prepareImageForUpload(file);
            await props.store.stagePreparedImage(prepared);
        } catch (error) {
            props.store.problem.value = error instanceof Error ? error.message : String(error);
        }
    }
}

function handleFileInputChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files && input.files.length > 0) {
        void processImageFiles([...input.files]);
        input.value = "";
    }
}

function handlePaste(event: ClipboardEvent): void {
    const dt = event.clipboardData;
    if (!dt) return;

    const imageFiles: File[] = [];
    for (const item of [...dt.items]) {
        if (item.kind === "file") {
            const file = item.getAsFile();
            if (file && (item.type.toLowerCase().startsWith("image/") || isImageFile(file))) {
                imageFiles.push(file);
            }
        }
    }
    if (imageFiles.length > 0) {
        event.preventDefault();
        void processImageFiles(imageFiles);
        return;
    }

    const plainText = dt.getData("text/plain");
    if (!plainText) return;
    const lineCount = plainText.split(/\r?\n/).length;
    if (lineCount > PASTE_COLLAPSE_LINES || plainText.length > PASTE_COLLAPSE_CHARS) {
        event.preventDefault();
        pasteCounter += 1;
        pastedSnippets.value = [
            ...pastedSnippets.value,
            {
                id: `paste-${String(Date.now())}-${String(pasteCounter)}`,
                index: pasteCounter,
                text: plainText,
                lineCount,
                charCount: plainText.length,
            },
        ];
    }
}

function handleDragEnter(event: DragEvent): void {
    if (event.dataTransfer?.types && !event.dataTransfer.types.includes("Files")) return;
    dragDepth += 1;
    dragging.value = true;
}

function handleDragLeave(): void {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
        dragging.value = false;
    }
}

function handleDrop(event: DragEvent): void {
    dragDepth = 0;
    dragging.value = false;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const imgs = [...files].filter(isImageFile);
    if (imgs.length > 0) {
        event.preventDefault();
        void processImageFiles(imgs);
    }
}

function previewPasteSnippet(snippet: PastedSnippet): void {
    pastePreviewTitle.value = `粘贴片段 #${String(snippet.index)}（${String(snippet.lineCount)} 行 / ${String(snippet.charCount)} 字）`;
    pastePreviewContent.value = snippet.text;
    pastePreviewOpen.value = true;
}

function expandPasteSnippet(snippet: PastedSnippet): void {
    pastedSnippets.value = pastedSnippets.value.filter((s) => s.id !== snippet.id);
    const cur = props.store.draftText.value;
    props.store.draftText.value = cur ? `${cur}\n${snippet.text}` : snippet.text;
    focusTextarea();
}

function removePasteSnippet(id: string): void {
    pastedSnippets.value = pastedSnippets.value.filter((s) => s.id !== id);
}

function cycleMode(): void {
    const modes = props.store.meta.value.availableModes;
    if (modes.length < 2 || props.store.isBusy.value) return;
    const idx = modes.findIndex((m) => m.id === props.store.meta.value.currentModeId);
    const next = modes[(idx + 1) % modes.length];
    if (next) void props.store.setMode(next.id);
}

async function submitMessage(): Promise<void> {
    if (!hasDraftPayload.value || props.store.hasUploadingImages.value) return;

    const pieces = pastedSnippets.value.map((s) => s.text);
    const draft = props.store.draftText.value.trim();
    if (draft) pieces.push(draft);
    const combinedText = pieces.join("\n\n");

    const prevSnippets = [...pastedSnippets.value];
    if (prevSnippets.length > 0) {
        pastedSnippets.value = [];
        props.store.draftText.value = combinedText;
    }

    historyIndex.value = -1;
    await props.store.sendPrompt(undefined, undefined, {queueIfBusy: isRunningOrWaiting.value});
    if (props.store.problem.value && prevSnippets.length > 0 && props.store.draftText.value === combinedText.trim()) {
        props.store.draftText.value = draft;
        pastedSnippets.value = prevSnippets;
        return;
    }
    emit("submitted");
}

function handleKeydown(event: KeyboardEvent): void {
    // Also guard legacy keyCode 229 used by some Windows IMEs on Enter commit
    if (event.isComposing || event.keyCode === 229) return;

    // 1. SuggestionMenu keyboard navigation (/ and @)
    if (showSuggestionMenu.value) {
        const ids = suggestionFlatIds.value;
        if (event.key === "ArrowDown" && ids.length > 0) {
            event.preventDefault();
            const curIdx = activeMenuId.value ? ids.indexOf(activeMenuId.value) : -1;
            activeMenuId.value = ids[(curIdx + 1) % ids.length];
            return;
        }
        if (event.key === "ArrowUp" && ids.length > 0) {
            event.preventDefault();
            const curIdx = activeMenuId.value ? ids.indexOf(activeMenuId.value) : 0;
            activeMenuId.value = ids[(curIdx - 1 + ids.length) % ids.length];
            return;
        }
        if ((event.key === "Enter" || event.key === "Tab") && activeMenuId.value) {
            event.preventDefault();
            handleSuggestionSelect(activeMenuId.value);
            return;
        }
        if (event.key === "Escape" && activeTrigger.value) {
            event.preventDefault();
            dismissedKey.value = `${activeTrigger.value.kind}:${String(activeTrigger.value.start)}:${activeTrigger.value.query}`;
            return;
        }
    }

    // 2. Sticker autocomplete keyboard navigation (:)
    if (showStickerAutocomplete.value) {
        const items = stickerResults.value;
        if (event.key === "ArrowDown") {
            event.preventDefault();
            activeStickerIdx.value = (activeStickerIdx.value + 1) % items.length;
            return;
        }
        if (event.key === "ArrowUp") {
            event.preventDefault();
            activeStickerIdx.value = (activeStickerIdx.value - 1 + items.length) % items.length;
            return;
        }
        if (event.key === "Enter" || event.key === "Tab") {
            const chosen = items[activeStickerIdx.value] ?? items[0];
            if (chosen) {
                event.preventDefault();
                handleStickerAutocompletePick(chosen);
                return;
            }
        }
        if (event.key === "Escape" && activeTrigger.value) {
            event.preventDefault();
            dismissedKey.value = `${activeTrigger.value.kind}:${String(activeTrigger.value.start)}:${activeTrigger.value.query}`;
            return;
        }
    }

    // 3. Shift+Tab cycles execution mode (native shortcut)
    if (event.key === "Tab" && event.shiftKey) {
        event.preventDefault();
        cycleMode();
        return;
    }

    // 4. Input history navigation when draft is empty or browsing history
    const history = props.store.inputHistory.value;
    if (event.key === "ArrowUp" && history.length > 0) {
        const ta = getTextarea();
        const atStart = !ta || (ta.selectionStart === 0 && ta.selectionEnd === 0);
        if ((props.store.draftText.value === "" || historyIndex.value >= 0) && atStart) {
            event.preventDefault();
            if (historyIndex.value === -1) {
                historySavedDraft.value = props.store.draftText.value;
            }
            const nextIdx = Math.min(history.length - 1, historyIndex.value + 1);
            historyIndex.value = nextIdx;
            props.store.draftText.value = history[nextIdx];
            focusTextarea(0);
            return;
        }
    }
    if (event.key === "ArrowDown" && historyIndex.value >= 0) {
        const ta = getTextarea();
        const atEnd = !ta || (ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length);
        if (atEnd) {
            event.preventDefault();
            const nextIdx = historyIndex.value - 1;
            historyIndex.value = nextIdx;
            props.store.draftText.value = nextIdx >= 0 ? history[nextIdx] : historySavedDraft.value;
            focusTextarea();
            return;
        }
    }

    // 5. Submit shortcuts
    if (event.key === "Enter") {
        if (expanded.value) {
            if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                void submitMessage();
            }
        } else if (!event.shiftKey) {
            event.preventDefault();
            void submitMessage();
        }
    }
}

function handleModelChange(modelId: string): void {
    if (modelId && modelId !== props.store.meta.value.currentModelId) {
        void props.store.setModel(modelId);
    }
}

function handleModeChange(modeId: string): void {
    if (modeId && modeId !== props.store.meta.value.currentModeId) {
        void props.store.setMode(modeId);
    }
}

async function handlePopQueued(queueId: string): Promise<void> {
    const ok = await props.store.popQueuedMessage(queueId);
    if (ok) focusTextarea();
}

function previewLocalImage(img: LocalStagedImage): void {
    emit("preview-image", img.previewDataUrl || img.thumbDataUrl, img.fileName);
}

defineExpose({
    focus: () => focusTextarea(),
});
</script>

<template>
    <footer class="agy-comp" data-agy-composer>
        <!-- Queued messages bar (when messages are queued while running) -->
        <section v-if="visibleQueue.length > 0" class="agy-comp__queue" data-agy-queue-bar>
            <div v-for="q in visibleQueue" :key="q.queueId" class="agy-comp__queue-item">
                <span class="i-lucide-clock agy-comp__queue-icon" aria-hidden="true" />
                <span class="agy-comp__queue-text">{{ q.text || `[${q.imageCount} 张图片]` }}</span>
                <div class="agy-comp__queue-actions">
                    <IconButton
                        icon-class="i-lucide-pencil"
                        size="2xs"
                        :title="text('writer.popQueued')"
                        @click="handlePopQueued(q.queueId)"
                    />
                    <IconButton
                        icon-class="i-lucide-x"
                        size="2xs"
                        :title="text('writer.removeQueued')"
                        @click="props.store.cancelQueuedMessage(q.queueId)"
                    />
                </div>
            </div>
            <div v-if="extraQueueCount > 0" class="agy-comp__queue-more">
                还有 {{ extraQueueCount }} 条排队消息
            </div>
        </section>

        <!-- SuggestionMenu for / commands and @ files (focus stays in textarea) -->
        <SuggestionMenu
            v-if="showSuggestionMenu"
            :groups="suggestionMenuGroups"
            :active-id="activeMenuId"
            :anchor="boxRef"
            side="top"
            match-anchor-width
            :loading="activeTrigger?.kind === 'file' && props.store.loadingFiles.value"
            loading-text="正在索引作品文件…"
            empty-text="没有匹配项"
            @highlight="(id) => (activeMenuId = id)"
            @select="handleSuggestionSelect"
        />

        <!-- AnchoredPopover for : sticker autocomplete with live thumbnails -->
        <AnchoredPopover
            :open="showStickerAutocomplete"
            :anchor="boxRef"
            side="top"
            align="start"
            :side-offset="6"
        >
            <div class="agy-comp__sticker-ac" role="listbox" data-agy-sticker-ac>
                <button
                    v-for="(item, idx) in stickerResults"
                    :key="`${item.pack}-${item.name}`"
                    type="button"
                    role="option"
                    class="agy-comp__sticker-ac-row"
                    :class="{'agy-comp__sticker-ac-row--active': idx === activeStickerIdx}"
                    :aria-selected="idx === activeStickerIdx"
                    @pointerenter="activeStickerIdx = idx"
                    @mousedown.prevent="handleStickerAutocompletePick(item)"
                >
                    <img class="agy-comp__sticker-ac-img" :src="item.url" :alt="item.name" />
                    <span class="agy-comp__sticker-ac-name">{{ item.name }}</span>
                    <span class="agy-comp__sticker-ac-pack">{{ item.packTitle }}</span>
                </button>
            </div>
        </AnchoredPopover>

        <!-- Main input card -->
        <div
            ref="boxRef"
            class="agy-comp__box"
            :class="{
                'agy-comp__box--expanded': expanded,
                'agy-comp__box--dragging': dragging,
            }"
            @dragenter.prevent="handleDragEnter"
            @dragover.prevent="dragging = true"
            @dragleave="handleDragLeave"
            @drop="handleDrop"
        >
            <!-- Attachment strips: staged images + workspace files + collapsed long pastes -->
            <div
                v-if="
                    props.store.stagedImages.value.length > 0 ||
                    props.store.attachedPaths.value.length > 0 ||
                    pastedSnippets.length > 0
                "
                class="agy-comp__strips"
            >
                <div v-if="props.store.stagedImages.value.length > 0" class="agy-comp__img-strip">
                    <div
                        v-for="img in props.store.stagedImages.value"
                        :key="img.localId"
                        class="agy-comp__img-item"
                        :class="{'agy-comp__img-item--error': Boolean(img.error)}"
                    >
                        <button
                            type="button"
                            class="agy-comp__img-thumb-btn"
                            :title="img.error || img.fileName"
                            @click="previewLocalImage(img)"
                        >
                            <img class="agy-comp__img-thumb" :src="img.thumbDataUrl" :alt="img.fileName" />
                            <span v-if="img.uploading" class="agy-comp__img-mask">
                                <Spinner size="sm" />
                            </span>
                        </button>
                        <button
                            type="button"
                            class="agy-comp__img-remove"
                            aria-label="移除图片"
                            @click="props.store.removeLocalImage(img.localId)"
                        >
                            <span class="i-lucide-x agy-comp__img-remove-icon" aria-hidden="true" />
                        </button>
                    </div>
                </div>

                <div
                    v-if="props.store.attachedPaths.value.length > 0 || pastedSnippets.length > 0"
                    class="agy-comp__chips"
                >
                    <div v-for="p in props.store.attachedPaths.value" :key="p" class="agy-comp__chip">
                        <span class="i-lucide-file-text agy-comp__chip-icon" aria-hidden="true" />
                        <button
                            type="button"
                            class="agy-comp__chip-label"
                            :title="p"
                            @click="emit('open-file', p)"
                        >
                            @{{ p }}
                        </button>
                        <button
                            type="button"
                            class="agy-comp__chip-btn"
                            aria-label="移除章节"
                            @click="props.store.toggleAttach(p)"
                        >
                            ×
                        </button>
                    </div>

                    <div
                        v-for="snip in pastedSnippets"
                        :key="snip.id"
                        class="agy-comp__chip agy-comp__chip--paste"
                    >
                        <span class="i-lucide-clipboard-list agy-comp__chip-icon" aria-hidden="true" />
                        <button
                            type="button"
                            class="agy-comp__chip-label"
                            @click="previewPasteSnippet(snip)"
                        >
                            粘贴 #{{ snip.index }} ({{ snip.lineCount }} 行)
                        </button>
                        <button
                            type="button"
                            class="agy-comp__chip-btn"
                            title="展开到输入框"
                            @click="expandPasteSnippet(snip)"
                        >
                            <span class="i-lucide-arrow-down-left agy-comp__chip-icon" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            class="agy-comp__chip-btn"
                            aria-label="移除粘贴片段"
                            @click="removePasteSnippet(snip.id)"
                        >
                            ×
                        </button>
                    </div>
                </div>
            </div>

            <!-- Input row with top-right expand/collapse toggle -->
            <div class="agy-comp__editor-wrap">
                <Textarea
                    v-model="props.store.draftText.value"
                    variant="bare"
                    :rows="expanded ? 9 : 2"
                    :max-rows="expanded ? 18 : 7"
                    autosize
                    :placeholder="
                        expanded
                            ? '展开模式：Enter 换行，Ctrl/Cmd+Enter 发送（支持 @引用 /命令 :表情 粘贴图片）'
                            : text('writer.inputPlaceholder')
                    "
                    @keydown="handleKeydown"
                    @input="syncCaretFromDom"
                    @click="syncCaretFromDom"
                    @keyup="syncCaretFromDom"
                    @paste="handlePaste"
                />
                <button
                    type="button"
                    class="agy-comp__expand-btn"
                    :title="expanded ? text('writer.collapseInput') : text('writer.expandInput')"
                    :aria-label="expanded ? text('writer.collapseInput') : text('writer.expandInput')"
                    data-agy-expand-btn
                    @click="expanded = !expanded"
                >
                    <span
                        :class="[expanded ? 'i-lucide-minimize-2' : 'i-lucide-maximize-2', 'agy-comp__expand-icon']"
                        aria-hidden="true"
                    />
                </button>
            </div>

            <!-- Bottom toolbar aligned with native AgentConversationComposer -->
            <div class="agy-comp__toolbar">
                <div class="agy-comp__toolbar-left">
                    <DropdownMenu
                        :items="addMenuItems"
                        side="top"
                        align="start"
                        @select="handleAddMenuSelect"
                    >
                        <button
                            type="button"
                            class="agy-comp__icon-pick"
                            :title="text('writer.addMenu')"
                            :aria-label="text('writer.addMenu')"
                            data-agy-add-trigger
                        >
                            <span class="i-lucide-plus agy-comp__inline-icon" aria-hidden="true" />
                        </button>
                    </DropdownMenu>

                    <!-- Reuse native NeuroBook StickerPickerPanel directly (no duplicate sticker system) -->
                    <Popover
                        v-if="props.stickerBridge?.hasPickerPanel.value"
                        :open="stickerPopoverOpen"
                        side="top"
                        align="start"
                        :side-offset="8"
                        @update:open="handleStickerPopoverToggle"
                    >
                        <template #trigger>
                            <button
                                type="button"
                                class="agy-comp__icon-pick"
                                :title="text('writer.stickers')"
                                :aria-label="text('writer.stickers')"
                                data-agy-sticker-trigger
                            >
                                <span class="i-lucide-smile-plus agy-comp__inline-icon" aria-hidden="true" />
                            </button>
                        </template>

                        <div class="agy-comp__sticker-pop" data-agy-sticker-popover>
                            <div v-if="loadingStickerPanel" class="agy-comp__sticker-loading">
                                <Spinner size="sm" />
                                <span>加载表情包…</span>
                            </div>
                            <component
                                :is="nativeStickerPanel"
                                v-else-if="nativeStickerPanel"
                                @pick="handleNativeStickerPick"
                                @close="stickerPopoverOpen = false"
                            />
                        </div>
                    </Popover>

                    <DropdownMenu
                        v-if="modeMenuItems.length > 0"
                        :items="modeMenuItems"
                        side="top"
                        align="start"
                        :disabled="props.store.isBusy.value"
                        @select="handleModeChange"
                    >
                        <button
                            type="button"
                            class="agy-comp__inline-pick"
                            :disabled="props.store.isBusy.value"
                            :title="`${currentModeLabel} (Shift+Tab 切换)`"
                            data-agy-mode-trigger
                        >
                            <span class="i-lucide-sliders-horizontal agy-comp__inline-icon" aria-hidden="true" />
                            <span class="agy-comp__inline-label">{{ currentModeLabel }}</span>
                            <span class="i-lucide-chevron-down agy-comp__inline-caret" aria-hidden="true" />
                        </button>
                    </DropdownMenu>
                </div>

                <div class="agy-comp__toolbar-right">
                    <DropdownMenu
                        v-if="modelMenuItems.length > 0"
                        :items="modelMenuItems"
                        side="top"
                        align="end"
                        :disabled="props.store.isBusy.value"
                        @select="handleModelChange"
                    >
                        <button
                            type="button"
                            class="agy-comp__inline-pick agy-comp__inline-pick--model"
                            :disabled="props.store.isBusy.value"
                            :title="currentModelLabel"
                            data-agy-model-trigger
                        >
                            <span class="agy-comp__inline-label">{{ currentModelLabel }}</span>
                            <span class="i-lucide-chevron-down agy-comp__inline-caret" aria-hidden="true" />
                        </button>
                    </DropdownMenu>

                    <!-- Primary button: Stop when running & empty, Queue when running & has input, Send when idle -->
                    <button
                        v-if="isRunningOrWaiting && !hasDraftPayload"
                        type="button"
                        class="agy-comp__primary-btn agy-comp__primary-btn--stop"
                        :title="text('writer.stop')"
                        :aria-label="text('writer.stop')"
                        @click="props.store.cancelTurn()"
                    >
                        <span class="i-lucide-square agy-comp__primary-icon" aria-hidden="true" />
                    </button>
                    <button
                        v-else
                        type="button"
                        class="agy-comp__primary-btn"
                        :title="isRunningOrWaiting ? text('writer.queue') : text('writer.send')"
                        :aria-label="isRunningOrWaiting ? text('writer.queue') : text('writer.send')"
                        :disabled="!hasDraftPayload || props.store.hasUploadingImages.value || props.store.meta.value.connecting"
                        data-agy-send-btn
                        @click="submitMessage()"
                    >
                        <span class="i-lucide-arrow-up agy-comp__primary-icon" aria-hidden="true" />
                    </button>
                </div>
            </div>
        </div>

        <!-- 24px Status Bar aligned with native AgentStatusBar -->
        <div class="agy-comp__statusbar" data-agy-statusbar>
            <button
                type="button"
                class="agy-comp__meter"
                :title="text('writer.contextInspector')"
                data-agy-context-meter
                @click="emit('open-context')"
            >
                <svg class="agy-comp__ring" viewBox="0 0 16 16" aria-hidden="true">
                    <circle
                        class="agy-comp__ring-track"
                        cx="8"
                        cy="8"
                        :r="RING_RADIUS"
                        fill="none"
                        stroke-width="1.6"
                    />
                    <circle
                        class="agy-comp__ring-fill"
                        :class="[`agy-comp__ring-fill--${usageRingTone}`]"
                        cx="8"
                        cy="8"
                        :r="RING_RADIUS"
                        fill="none"
                        stroke-width="1.6"
                        stroke-linecap="round"
                        :stroke-dasharray="RING_CIRCUMFERENCE"
                        :stroke-dashoffset="ringDashOffset"
                    />
                </svg>
                <span>{{ usageShortLabel }}</span>
            </button>

            <span class="agy-comp__status-meta">{{ statusLabel }}</span>
        </div>

        <input
            ref="fileInputRef"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            class="agy-comp__hidden-input"
            @change="handleFileInputChange"
        />

        <DetailDialog
            v-model:open="pastePreviewOpen"
            :title="pastePreviewTitle"
            :detail="pastePreviewContent"
        />
    </footer>
</template>

<style scoped>
.agy-comp {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) var(--view-inset-inline, var(--space-3)) var(--space-1);
    flex-shrink: 0;
}

.agy-comp__queue {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
}

.agy-comp__queue-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-xs);
    color: var(--text-secondary);
}

.agy-comp__queue-icon {
    font-size: 12px;
    color: var(--accent-text);
    flex-shrink: 0;
}

.agy-comp__queue-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-comp__queue-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
}

.agy-comp__queue-more {
    font-size: var(--text-2xs);
    color: var(--text-muted);
    padding-left: 18px;
}

.agy-comp__sticker-ac {
    min-width: 220px;
    max-width: 320px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-1);
    border-radius: var(--radius-menu);
    border: var(--border-w) solid var(--border-strong);
    background: var(--bg-panel);
    box-shadow: var(--elevation-menu);
}

.agy-comp__sticker-ac-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-main);
    font: inherit;
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
}

.agy-comp__sticker-ac-row--active,
.agy-comp__sticker-ac-row:hover {
    background: var(--bg-hover);
}

.agy-comp__sticker-ac-img {
    width: 22px;
    height: 22px;
    object-fit: contain;
    flex-shrink: 0;
}

.agy-comp__sticker-ac-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: var(--weight-medium);
}

.agy-comp__sticker-ac-pack {
    font-size: var(--text-2xs);
    color: var(--text-muted);
    flex-shrink: 0;
}

.agy-comp__box {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2);
    border: var(--border-w) solid var(--border-strong);
    border-radius: var(--radius-panel);
    background: var(--bg-input);
    transition: border-color var(--motion-fast), background var(--motion-fast);
}

.agy-comp__box:focus-within {
    border-color: var(--border-accent);
}

.agy-comp__box--dragging {
    border-style: dashed;
    border-color: var(--accent-main);
    background: var(--accent-bg);
}

.agy-comp__strips {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-bottom: var(--space-1);
    border-bottom: var(--border-w) solid color-mix(in srgb, var(--border-color) 55%, transparent);
}

.agy-comp__img-strip {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    overflow-x: auto;
    padding-block: 2px;
}

.agy-comp__img-item {
    position: relative;
    width: 48px;
    height: 48px;
    flex-shrink: 0;
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    overflow: hidden;
}

.agy-comp__img-item--error {
    border-color: var(--status-danger);
}

.agy-comp__img-thumb-btn {
    width: 100%;
    height: 100%;
    padding: 0;
    border: none;
    background: transparent;
    cursor: pointer;
    display: block;
}

.agy-comp__img-thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}

.agy-comp__img-mask {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--bg-main) 65%, transparent);
}

.agy-comp__img-remove {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    border-radius: var(--radius-pill);
    background: color-mix(in srgb, var(--bg-main) 82%, transparent);
    color: var(--text-main);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
}

.agy-comp__img-remove-icon {
    font-size: 10px;
}

.agy-comp__chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
}

.agy-comp__chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 5px;
    border-radius: var(--radius-pill);
    border: var(--border-w) solid var(--border-accent);
    background: var(--accent-bg);
    color: var(--accent-text);
    font-size: var(--text-2xs);
    max-width: 100%;
}

.agy-comp__chip--paste {
    border-color: var(--border-strong);
    background: var(--bg-subtle);
    color: var(--text-secondary);
}

.agy-comp__chip-icon {
    font-size: 11px;
    flex-shrink: 0;
}

.agy-comp__chip-label,
.agy-comp__chip-btn {
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    padding: 0 2px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
}

.agy-comp__chip-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 180px;
}

.agy-comp__chip-label:hover {
    text-decoration: underline;
}

.agy-comp__editor-wrap {
    position: relative;
    padding-right: 24px;
}

.agy-comp__expand-btn {
    position: absolute;
    top: 2px;
    right: 0;
    width: 22px;
    height: 22px;
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-comp__expand-btn:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-comp__expand-icon {
    font-size: 12px;
}

.agy-comp__toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding-top: var(--space-1);
    border-top: var(--border-w) solid color-mix(in srgb, var(--border-color) 55%, transparent);
}

.agy-comp__toolbar-left {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    flex: 1 1 auto;
    flex-wrap: wrap;
}

.agy-comp__toolbar-right {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    flex-shrink: 0;
}

.agy-comp__icon-pick {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-comp__icon-pick:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-comp__inline-pick {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    min-width: 0;
    max-width: 100%;
    padding: 3px var(--space-2);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: var(--text-xs);
    line-height: var(--leading-tight);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-comp__inline-pick:hover:not(:disabled),
.agy-comp__inline-pick:focus-visible:not(:disabled) {
    background: var(--bg-hover);
    color: var(--text-main);
    outline: none;
}

.agy-comp__inline-pick:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.agy-comp__inline-pick--model {
    max-width: 152px;
}

.agy-comp__inline-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-comp__inline-icon,
.agy-comp__inline-caret {
    flex-shrink: 0;
    font-size: 13px;
}

.agy-comp__inline-caret {
    font-size: 11px;
}

.agy-comp__sticker-pop {
    min-width: 280px;
}

.agy-comp__sticker-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: var(--space-6);
    font-size: var(--text-xs);
    color: var(--text-muted);
}

.agy-comp__primary-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: none;
    border-radius: var(--radius-pill);
    background: var(--accent-main);
    color: var(--text-inverse);
    cursor: pointer;
    flex-shrink: 0;
    transition: opacity var(--motion-fast), background var(--motion-fast);
}

.agy-comp__primary-btn:hover:not(:disabled) {
    opacity: 0.9;
}

.agy-comp__primary-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
}

.agy-comp__primary-btn--stop {
    background: var(--status-danger);
}

.agy-comp__primary-icon {
    font-size: 13px;
}

.agy-comp__statusbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    height: 22px;
    padding-inline: var(--space-1);
    font-size: var(--text-2xs);
    color: var(--text-muted);
}

.agy-comp__meter {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: 1px var(--space-1);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-comp__meter:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-comp__ring {
    width: 14px;
    height: 14px;
    transform: rotate(-90deg);
    flex-shrink: 0;
}

.agy-comp__ring-track {
    stroke: var(--border-strong);
}

.agy-comp__ring-fill--normal {
    stroke: var(--accent-main);
}

.agy-comp__ring-fill--warning {
    stroke: var(--status-warning);
}

.agy-comp__ring-fill--danger {
    stroke: var(--status-danger);
}

.agy-comp__status-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-comp__hidden-input {
    display: none;
}
</style>
