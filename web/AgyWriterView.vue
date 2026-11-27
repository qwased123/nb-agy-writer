<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from "vue";

import {
    Banner,
    Button,
    DetailDialog,
    Dialog,
    DiffView,
    DropdownMenu,
    IconButton,
    OverlayScrollbar,
} from "@notnotype/nb-plugin-sdk/components";
import type {DropdownMenuItemData} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";
import type {ViewContext} from "@notnotype/nb-plugin-sdk/workbench";

import {plugin} from "../shared/contracts";
import type {ChatMessage, ToolDiffItem} from "../shared/contracts";
import ApplyToChapterDialog from "./components/ApplyToChapterDialog.vue";
import ComposerBar from "./components/ComposerBar.vue";
import ContextInspectorDialog from "./components/ContextInspectorDialog.vue";
import MessageTurn from "./components/MessageTurn.vue";
import PermissionWizard from "./components/PermissionWizard.vue";
import SessionListPopover from "./components/SessionListPopover.vue";
import type {StickerToken} from "./markdown-parser";
import type {StickerBridge} from "./native-stickers";
import type {AgyWriterStore} from "./writer-store";

const props = defineProps<{
    context: ViewContext;
    store: AgyWriterStore;
    stickerBridge?: StickerBridge | null;
}>();

const text = usePluginText<typeof import("../locales/zh-CN.json")>(plugin.id);

const showSessions = ref(false);
const showContextDialog = ref(false);

const previewOpen = ref(false);
const previewTitle = ref("");
const previewContent = ref("");
const previewTruncated = ref(false);

const diffDialogOpen = ref(false);
const inspectingDiffs = ref<ToolDiffItem[]>([]);
const inspectDiffIndex = ref(0);
const inspectDiffMode = ref<"inline" | "split">("inline");

const inspectingDiff = computed<ToolDiffItem | null>(
    () => inspectingDiffs.value[inspectDiffIndex.value] ?? inspectingDiffs.value[0] ?? null,
);

const imageDialogOpen = ref(false);
const imageDialogSrc = ref("");
const imageDialogTitle = ref("");

const applyDialogOpen = ref(false);
const applyContent = ref("");
const applyBusy = ref(false);
const applyError = ref<string | null>(null);
const applySuccessBanner = ref<string | null>(null);

const scrollerRef = ref<HTMLElement | null>(null);
const streamContentRef = ref<HTMLElement | null>(null);
const composerRef = ref<InstanceType<typeof ComposerBar> | null>(null);

const isFollowing = ref(true);
const scrolledPastTop = ref(false);

let resizeObserver: ResizeObserver | null = null;
let smoothScrollGuardUntil = 0;
const FOLLOW_THRESHOLD_PX = 24;

function updateScrollFlags(): void {
    const el = scrollerRef.value;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distanceFromBottom <= FOLLOW_THRESHOLD_PX;
    if (atBottom) {
        smoothScrollGuardUntil = 0;
        isFollowing.value = true;
    } else if (Date.now() >= smoothScrollGuardUntil) {
        isFollowing.value = false;
    }
    scrolledPastTop.value = el.scrollTop > 8;
}

function handleUserScrollIntent(): void {
    smoothScrollGuardUntil = 0;
}

function jumpToBottom(smooth = false): void {
    const el = scrollerRef.value;
    if (!el) return;
    isFollowing.value = true;
    if (smooth) {
        smoothScrollGuardUntil = Date.now() + 600;
        el.scrollTo({top: el.scrollHeight, behavior: "smooth"});
    } else {
        smoothScrollGuardUntil = 0;
        el.scrollTop = el.scrollHeight;
    }
    scrolledPastTop.value = el.scrollTop > 8;
}

onMounted(() => {
    void props.store.ensureStarted();
    if (typeof ResizeObserver !== "undefined" && streamContentRef.value) {
        resizeObserver = new ResizeObserver(() => {
            if (isFollowing.value) {
                jumpToBottom(false);
            }
        });
        resizeObserver.observe(streamContentRef.value);
    }
});

onBeforeUnmount(() => {
    resizeObserver?.disconnect();
    resizeObserver = null;
});

watch(showSessions, (open) => {
    if (open) {
        void props.store.refreshSessions();
    }
});

watch(
    () => props.store.messages.value.length,
    (len, prev) => {
        if (len > prev && isFollowing.value) {
            void nextTick(() => jumpToBottom(false));
        }
    },
);

const currentSessionTitle = computed(
    () => props.store.meta.value.sessionTitle?.trim() || text("writer.newSession"),
);

const statusIndicator = computed(() => {
    const meta = props.store.meta.value;
    if (meta.connecting) return {label: text("writer.statusConnecting"), tone: "warning" as const};
    if (!meta.connected) return {label: text("writer.statusOffline"), tone: "neutral" as const};
    switch (meta.turnStatus) {
        case "running":
            return {label: text("writer.statusRunning"), tone: "accent" as const};
        case "waiting_permission":
            return {label: text("writer.statusWaiting"), tone: "warning" as const};
        case "error":
            return {label: text("writer.statusError"), tone: "danger" as const};
        default:
            return {label: text("writer.statusIdle"), tone: "success" as const};
    }
});

const moreMenuItems = computed<DropdownMenuItemData[]>(() => [
    {
        id: "context",
        label: text("writer.contextInspector"),
        iconClass: "i-lucide-gauge",
    },
    {
        id: "compact",
        label: `${text("writer.compactContext")} (/compact)`,
        iconClass: "i-lucide-minimize-2",
        disabled: props.store.isBusy.value || !props.store.meta.value.connected,
    },
    {
        id: "sep-1",
        label: "",
        separator: true,
    },
    {
        id: "reconnect",
        label: text("writer.reconnect"),
        iconClass: "i-lucide-refresh-cw",
    },
]);

const recentSessions = computed(() =>
    props.store.meta.value.sessions
        .filter((s) => s.archived !== true && s.sessionId !== props.store.meta.value.activeSessionId)
        .slice(0, 3),
);

const totalUnarchivedSessions = computed(
    () => props.store.meta.value.sessions.filter((s) => s.archived !== true).length,
);

const combinedProblem = computed(() => props.store.activeProblem.value);

const starterPrompts = [
    {
        id: "outline",
        icon: "i-lucide-book-open",
        title: "梳理大纲与核心设定",
        prompt: "先浏览当前作品目录结构、大纲与核心设定，给我做一份简明梳理。",
    },
    {
        id: "progress",
        icon: "i-lucide-bookmark",
        title: "定位最新章节进度",
        prompt: "列出当前已有的章节文件，总结最近一章的剧情停留在哪里以及接下来的伏笔。",
    },
    {
        id: "consistency",
        icon: "i-lucide-sparkles",
        title: "检查前后一致性与文风",
        prompt: "抽查已有章节的人物称谓、时间线和文风一致性，如有矛盾之处列出具体位置与修改建议。",
    },
] as const;

const resolveSticker = computed(() => {
    const bridge = props.stickerBridge;
    if (!bridge || !bridge.available.value) return undefined;
    // Touch revision so Vue propagates reactivity into MarkdownRenderer/MessageTurn
    void bridge.revision.value;
    return (token: StickerToken) => bridge.resolveToken(token);
});

function fillStarter(promptText: string): void {
    props.store.loadIntoDraft(promptText);
    composerRef.value?.focus();
}

function handleMoreAction(id: string): void {
    if (id === "context") {
        showContextDialog.value = true;
    } else if (id === "compact") {
        void triggerCompact();
    } else if (id === "reconnect") {
        void props.store.reconnect();
    }
}

async function triggerCompact(): Promise<void> {
    if (props.store.isBusy.value) return;
    isFollowing.value = true;
    await props.store.sendPrompt("/compact", []);
}

function handleSubmitted(): void {
    isFollowing.value = true;
    void nextTick(() => jumpToBottom(false));
}

function findSourceUserMessage(target: ChatMessage, index: number): ChatMessage | null {
    if (target.role === "user") return target;
    const list = props.store.messages.value;
    for (let i = index - 1; i >= 0; i -= 1) {
        if (list[i].role === "user") return list[i];
    }
    return null;
}

function canRegenerateMessage(msg: ChatMessage, index: number): boolean {
    if (msg.streaming) return false;
    return findSourceUserMessage(msg, index) !== null;
}

function handleEditResend(msg: ChatMessage): void {
    props.store.loadIntoDraft(msg.text, msg.attachedPaths ?? []);
    composerRef.value?.focus();
}

async function handleRegenerate(msg: ChatMessage, index: number): Promise<void> {
    if (props.store.isBusy.value) return;
    const src = findSourceUserMessage(msg, index);
    if (!src) return;
    isFollowing.value = true;
    await props.store.sendPrompt(src.text, src.attachedPaths ?? []);
    void nextTick(() => jumpToBottom(false));
}

async function handleOpenFilePreview(path: string): Promise<void> {
    const res = await props.store.readFilePreview(path);
    if (!res) return;
    previewTitle.value = res.path;
    previewContent.value = res.content;
    previewTruncated.value = res.truncated;
    previewOpen.value = true;
}

function handleInspectDiff(diffs: ToolDiffItem[]): void {
    if (diffs.length === 0) return;
    inspectingDiffs.value = diffs;
    inspectDiffIndex.value = 0;
    inspectDiffMode.value = "inline";
    diffDialogOpen.value = true;
}

function handlePreviewDirectImage(src: string, title: string): void {
    if (!src) return;
    imageDialogSrc.value = src;
    imageDialogTitle.value = title || "图片预览";
    imageDialogOpen.value = true;
}

function handlePreviewMessageImage(
    attachmentId: string,
    fallbackThumb: string | undefined,
    fileName: string,
): void {
    const url = props.store.getImagePreviewUrl(attachmentId, fallbackThumb);
    if (!url) return;
    handlePreviewDirectImage(url, fileName);
}

function handleOpenApplyChapter(msg: ChatMessage): void {
    applyContent.value = msg.text;
    applyError.value = null;
    applyDialogOpen.value = true;
    void props.store.loadFiles();
    void props.store.loadDirectories();
}

async function handleSubmitApplyChapter(payload: {
    mode: "create" | "overwrite" | "append";
    targetPath: string;
    title?: string;
    content: string;
    asContentFolder?: boolean;
}): Promise<void> {
    applyBusy.value = true;
    applyError.value = null;
    try {
        const res = await props.store.applyToChapter(payload);
        if (res.ok) {
            applyDialogOpen.value = false;
            const verb =
                res.result.mode === "create"
                    ? "已新建并写入章节"
                    : res.result.mode === "append"
                      ? "已追加到章节"
                      : "已覆盖写入章节";
            applySuccessBanner.value = `${verb}：${res.result.path}（${String(res.result.charsWritten)} 字符）`;
        } else {
            applyError.value = res.reason;
        }
    } finally {
        applyBusy.value = false;
    }
}
</script>

<template>
    <div class="agy-writer" data-agy-writer>
        <!-- Compact single-row conversation header aligned with native AgentConversationHead -->
        <header class="agy-writer__head">
            <div class="agy-writer__head-start">
                <SessionListPopover
                    v-model:open="showSessions"
                    :sessions="props.store.meta.value.sessions"
                    :active-session-id="props.store.meta.value.activeSessionId"
                    :current-title="currentSessionTitle"
                    :is-busy="props.store.isBusy.value"
                    @select="(sid) => props.store.loadSession(sid)"
                    @refresh="props.store.refreshSessions()"
                    @new-session="props.store.newSession()"
                    @rename="(sid, title) => props.store.renameSession(sid, title)"
                    @archive="(sid, archived) => props.store.setSessionArchived(sid, archived)"
                />
            </div>

            <div class="agy-writer__head-end">
                <span
                    class="agy-writer__status-dot"
                    :class="[`agy-writer__status-dot--${statusIndicator.tone}`]"
                    :title="statusIndicator.label"
                />
                <DropdownMenu
                    :items="moreMenuItems"
                    side="bottom"
                    align="end"
                    @select="handleMoreAction"
                >
                    <IconButton
                        icon-class="i-lucide-ellipsis"
                        size="xs"
                        :title="text('writer.moreActions')"
                        data-agy-more-trigger
                    />
                </DropdownMenu>
            </div>
        </header>

        <div v-if="applySuccessBanner" class="agy-writer__banner">
            <Banner
                tone="success"
                :message="applySuccessBanner"
                dismissible
                @dismiss="applySuccessBanner = null"
            />
        </div>

        <div v-if="combinedProblem" class="agy-writer__banner">
            <Banner
                tone="danger"
                :message="combinedProblem"
                dismissible
                @dismiss="props.store.clearProblem()"
            >
                <template #actions>
                    <Button size="sm" variant="secondary" @click="props.store.reconnect()">
                        {{ text('writer.reconnect') }}
                    </Button>
                </template>
            </Banner>
        </div>

        <!-- Scrollable stream with native-style anchoring and OverlayScrollbar -->
        <div class="agy-writer__stream-shell">
            <div
                ref="scrollerRef"
                class="agy-writer__scroller"
                :class="{'agy-writer__scroller--faded': scrolledPastTop}"
                @scroll="updateScrollFlags"
                @wheel.passive="handleUserScrollIntent"
                @touchstart.passive="handleUserScrollIntent"
            >
                <div ref="streamContentRef" class="agy-writer__messages">
                    <div v-if="props.store.messages.value.length === 0" class="agy-writer__welcome">
                        <div class="agy-writer__welcome-hero">
                            <span class="agy-writer__welcome-badge" aria-hidden="true">
                                <span class="i-lucide-sparkles agy-writer__welcome-icon" />
                            </span>
                            <h2 class="agy-writer__welcome-title">{{ text('writer.emptyTitle') }}</h2>
                            <p class="agy-writer__welcome-hint">{{ text('writer.emptyHint') }}</p>
                        </div>

                        <section v-if="recentSessions.length > 0" class="agy-writer__welcome-section">
                            <div class="agy-writer__welcome-sec-head">
                                <span>{{ text('writer.recentSessions') }}</span>
                                <button
                                    type="button"
                                    class="agy-writer__link-btn"
                                    @click="showSessions = true"
                                >
                                    {{ text('writer.viewAllSessions') }} ({{ totalUnarchivedSessions }})
                                </button>
                            </div>
                            <div class="agy-writer__welcome-cards">
                                <button
                                    v-for="s in recentSessions"
                                    :key="s.sessionId"
                                    type="button"
                                    class="agy-writer__card"
                                    @click="props.store.loadSession(s.sessionId)"
                                >
                                    <span class="i-lucide-message-square agy-writer__card-icon" aria-hidden="true" />
                                    <span class="agy-writer__card-text">{{ s.title }}</span>
                                </button>
                            </div>
                        </section>

                        <section class="agy-writer__welcome-section">
                            <div class="agy-writer__welcome-sec-head">
                                <span>{{ text('writer.tryThese') }}</span>
                            </div>
                            <div class="agy-writer__welcome-cards">
                                <button
                                    v-for="item in starterPrompts"
                                    :key="item.id"
                                    type="button"
                                    class="agy-writer__card"
                                    :disabled="props.store.isBusy.value"
                                    @click="fillStarter(item.prompt)"
                                >
                                    <span :class="[item.icon, 'agy-writer__card-icon']" aria-hidden="true" />
                                    <span class="agy-writer__card-text">{{ item.title }}</span>
                                </button>
                            </div>
                        </section>
                    </div>

                    <MessageTurn
                        v-for="(msg, idx) in props.store.messages.value"
                        :key="msg.id"
                        :message="msg"
                        :is-busy="props.store.isBusy.value"
                        :can-regenerate="canRegenerateMessage(msg, idx)"
                        :resolve-sticker="resolveSticker"
                        @open-file="handleOpenFilePreview"
                        @inspect-diff="handleInspectDiff"
                        @preview-image="handlePreviewMessageImage"
                        @edit-resend="handleEditResend"
                        @regenerate="(m) => handleRegenerate(m, idx)"
                        @apply-chapter="handleOpenApplyChapter"
                    />
                </div>
            </div>

            <OverlayScrollbar :target="scrollerRef" />

            <button
                v-if="!isFollowing && props.store.messages.value.length > 0"
                type="button"
                class="agy-writer__jump"
                data-agy-jump-latest
                @click="jumpToBottom(true)"
            >
                <span class="i-lucide-arrow-down agy-writer__jump-icon" aria-hidden="true" />
                <span>{{ text('writer.jumpToLatest') }}</span>
            </button>
        </div>

        <PermissionWizard
            v-if="props.store.snapshot.value.pendingPermission"
            :permission="props.store.snapshot.value.pendingPermission"
            @reply="(optId) => {
                const reqId = props.store.snapshot.value.pendingPermission?.requestId;
                if (reqId) void props.store.replyPermission(reqId, optId);
            }"
            @cancel="props.store.cancelTurn()"
        />

        <ComposerBar
            ref="composerRef"
            :store="props.store"
            :sticker-bridge="props.stickerBridge"
            @submitted="handleSubmitted"
            @open-file="handleOpenFilePreview"
            @preview-image="handlePreviewDirectImage"
            @open-context="showContextDialog = true"
        />

        <ContextInspectorDialog
            v-model:open="showContextDialog"
            :meta="props.store.meta.value"
            :message-count="props.store.messages.value.length"
            :is-busy="props.store.isBusy.value"
            @compact="triggerCompact()"
        />

        <DetailDialog
            v-model:open="previewOpen"
            :title="previewTitle || text('writer.filePreview')"
            :detail="previewContent"
            :truncated="previewTruncated"
        />

        <Dialog
            v-model:open="diffDialogOpen"
            size="lg"
            :title="
                inspectingDiff
                    ? inspectingDiffs.length > 1
                        ? `${inspectingDiff.path} (${inspectDiffIndex + 1}/${inspectingDiffs.length})`
                        : inspectingDiff.path
                    : text('writer.viewDiff')
            "
            :show-footer="false"
        >
            <div v-if="inspectingDiffs.length > 1" class="agy-writer__diff-nav">
                <Button
                    size="sm"
                    variant="secondary"
                    :disabled="inspectDiffIndex <= 0"
                    @click="inspectDiffIndex -= 1"
                >
                    上一处修改
                </Button>
                <span class="agy-writer__diff-counter">
                    第 {{ inspectDiffIndex + 1 }} / {{ inspectingDiffs.length }} 处修改
                </span>
                <Button
                    size="sm"
                    variant="secondary"
                    :disabled="inspectDiffIndex >= inspectingDiffs.length - 1"
                    @click="inspectDiffIndex += 1"
                >
                    下一处修改
                </Button>
            </div>
            <DiffView
                v-if="inspectingDiff"
                v-model:mode="inspectDiffMode"
                :before="inspectingDiff.oldText"
                :after="inspectingDiff.newText"
                :label="inspectingDiff.path"
            />
        </Dialog>

        <ApplyToChapterDialog
            v-model:open="applyDialogOpen"
            :initial-content="applyContent"
            :files="props.store.files.value"
            :directories="props.store.directories.value"
            :busy="applyBusy"
            :error="applyError"
            @submit="handleSubmitApplyChapter"
        />

        <Dialog
            v-model:open="imageDialogOpen"
            size="lg"
            :title="imageDialogTitle"
            :show-footer="false"
        >
            <div class="agy-writer__img-preview">
                <img
                    v-if="imageDialogSrc"
                    class="agy-writer__img-preview-el"
                    :src="imageDialogSrc"
                    :alt="imageDialogTitle"
                />
            </div>
        </Dialog>
    </div>
</template>

<style scoped>
.agy-writer {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    box-sizing: border-box;
    color: var(--text-main);
    font-size: var(--text-sm);
    font-family: var(--font-ui);
}

.agy-writer__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    height: 34px;
    padding-inline: var(--view-inset-inline, var(--space-3));
    border-bottom: var(--border-w) solid var(--divider);
    flex-shrink: 0;
}

.agy-writer__head-start {
    display: flex;
    align-items: center;
    min-width: 0;
    flex: 1 1 auto;
}

.agy-writer__head-end {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    flex-shrink: 0;
}

.agy-writer__status-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
    margin-right: var(--space-1);
}

.agy-writer__status-dot--success {
    background: var(--status-success);
}

.agy-writer__status-dot--accent {
    background: var(--accent-main);
}

.agy-writer__status-dot--warning {
    background: var(--status-warning);
}

.agy-writer__status-dot--danger {
    background: var(--status-danger);
}

.agy-writer__status-dot--neutral {
    background: var(--text-muted);
}

.agy-writer__banner {
    padding: var(--space-2) var(--view-inset-inline, var(--space-3)) 0;
    flex-shrink: 0;
}

.agy-writer__stream-shell {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
}

.agy-writer__scroller {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overflow-anchor: none;
    scrollbar-width: none;
}

.agy-writer__scroller::-webkit-scrollbar {
    display: none;
}

.agy-writer__scroller--faded {
    mask-image: linear-gradient(to bottom, transparent 0, #000 18px, #000 100%);
    -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 18px, #000 100%);
}

.agy-writer__messages {
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
    padding: var(--space-5) var(--view-inset-inline, var(--space-4)) var(--space-4);
}

.agy-writer__welcome {
    width: 100%;
    max-width: 440px;
    margin: var(--space-5) auto 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-5);
}

.agy-writer__welcome-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: var(--space-2);
}

.agy-writer__welcome-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: var(--radius-panel);
    background: var(--accent-bg);
    color: var(--accent-text);
}

.agy-writer__welcome-icon {
    font-size: 18px;
}

.agy-writer__welcome-title {
    margin: 0;
    font-size: var(--text-md);
    font-weight: var(--weight-strong);
    color: var(--text-main);
}

.agy-writer__welcome-hint {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--text-muted);
    line-height: var(--leading-ui);
}

.agy-writer__welcome-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.agy-writer__welcome-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: var(--text-2xs);
    font-weight: var(--weight-medium);
    color: var(--text-muted);
}

.agy-writer__link-btn {
    border: none;
    background: transparent;
    padding: 0;
    color: var(--accent-text);
    font-size: var(--text-2xs);
    cursor: pointer;
}

.agy-writer__link-btn:hover {
    text-decoration: underline;
}

.agy-writer__welcome-cards {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.agy-writer__card {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    color: var(--text-main);
    font: inherit;
    font-size: var(--text-xs);
    text-align: left;
    cursor: pointer;
    transition: background var(--motion-fast), border-color var(--motion-fast);
}

.agy-writer__card:hover:not(:disabled) {
    background: var(--bg-hover);
    border-color: var(--border-strong);
}

.agy-writer__card:disabled {
    opacity: 0.5;
    cursor: not-allowed;
}

.agy-writer__card-icon {
    font-size: 14px;
    color: var(--text-muted);
    flex-shrink: 0;
}

.agy-writer__card-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-writer__jump {
    position: absolute;
    left: 50%;
    bottom: var(--space-3);
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-3);
    border-radius: var(--radius-pill);
    border: var(--border-w) solid var(--border-strong);
    background: var(--bg-panel);
    color: var(--text-main);
    font-size: var(--text-xs);
    box-shadow: var(--elevation-popover);
    cursor: pointer;
    z-index: 2;
    transition: background var(--motion-fast);
}

.agy-writer__jump:hover {
    background: var(--bg-hover);
}

.agy-writer__jump-icon {
    font-size: 12px;
}

.agy-writer__img-preview {
    display: flex;
    align-items: center;
    justify-content: center;
    max-height: 70vh;
    overflow: auto;
}

.agy-writer__img-preview-el {
    max-width: 100%;
    max-height: 68vh;
    object-fit: contain;
    border-radius: var(--radius-control);
}

.agy-writer__diff-nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
}

.agy-writer__diff-counter {
    font-size: var(--text-xs);
    font-family: var(--font-mono);
    color: var(--text-muted);
}
</style>
