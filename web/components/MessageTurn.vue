<script setup lang="ts">
import {computed, ref, watch} from "vue";

import {
    Badge,
    CollapsibleRow,
    CopyButton,
    IconButton,
    Spinner,
} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import type {ChatMessage, ToolDiffItem} from "../../shared/contracts";
import {extractBareStickers} from "../markdown-parser";
import type {StickerToken} from "../markdown-parser";
import type {ResolvedSticker} from "./MarkdownInlines.vue";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import ToolCallGroup from "./ToolCallGroup.vue";

const props = defineProps<{
    message: ChatMessage;
    isBusy: boolean;
    canRegenerate: boolean;
    resolveSticker?: (token: StickerToken) => ResolvedSticker | null;
}>();

const emit = defineEmits<{
    (e: "open-file", path: string): void;
    (e: "inspect-diff", diffs: ToolDiffItem[]): void;
    (e: "preview-image", attachmentId: string, fallbackThumb: string | undefined, fileName: string): void;
    (e: "edit-resend", message: ChatMessage): void;
    (e: "regenerate", message: ChatMessage): void;
    (e: "apply-chapter", message: ChatMessage): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);

const showRaw = ref(false);
const thoughtExpanded = ref(false);
const processOverride = ref<boolean | null>(null);
const showAllChangedFiles = ref(false);

const hasProcess = computed(
    () => Boolean(props.message.thoughts.trim()) || props.message.toolCalls.length > 0,
);

const hasOutcome = computed(() => Boolean(props.message.text.trim()));

const failedToolCount = computed(
    () =>
        props.message.toolCalls.filter(
            (tc) => tc.status === "failed" || tc.status === "cancelled" || tc.status === "error",
        ).length,
);

const hasRunningTool = computed(
    () => props.message.toolCalls.some((tc) => tc.status === "pending" || tc.status === "in_progress"),
);

/**
 * Matches native AgentConversationTurn behavior:
 * process section auto-expands while streaming or when no outcome text exists / on error,
 * and auto-collapses into a single summary line once final text is ready.
 */
const processExpanded = computed<boolean>(() => {
    if (processOverride.value !== null) return processOverride.value;
    if (props.message.streaming || hasRunningTool.value) return true;
    if (props.message.stopReason === "error" || !hasOutcome.value) return true;
    return false;
});

// Reset auto-collapse once a turn transitions from streaming -> completed with outcome text
watch(
    () => props.message.streaming,
    (now, prev) => {
        if (prev && !now && hasOutcome.value && props.message.stopReason !== "error") {
            processOverride.value = null;
        }
    },
);

const processSummary = computed(() => {
    const parts: string[] = [];
    if (props.message.thoughts.trim()) {
        parts.push(text("writer.thinkingLabel"));
    }
    const calls = props.message.toolCalls;
    if (calls.length > 0) {
        let reads = 0;
        let edits = 0;
        let others = 0;
        for (const tc of calls) {
            const k = tc.kind.toLowerCase();
            const n = tc.name.toLowerCase();
            if (k === "edit" || k === "write" || (tc.diffs && tc.diffs.length > 0)) {
                edits += 1;
            } else if (k === "read" || k === "search" || n.includes("read") || n.includes("grep") || n.includes("find")) {
                reads += 1;
            } else {
                others += 1;
            }
        }
        if (reads > 0) parts.push(`读取/检索 ${String(reads)} 次`);
        if (edits > 0) parts.push(`修改 ${String(edits)} 次`);
        if (others > 0) parts.push(`执行 ${String(others)} 次`);
    }
    return `${text("writer.processLabel")} · ${parts.join(" · ")}`;
});

const thoughtPreview = computed(() => {
    const single = props.message.thoughts
        .replace(/[#>*`_-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return single.length > 72 ? `${single.slice(0, 72)}…` : single;
});

const isBareStickerUserMessage = computed(() => {
    if (props.message.role !== "user") return false;
    if (props.message.attachedPaths && props.message.attachedPaths.length > 0) return false;
    if (props.message.images && props.message.images.length > 0) return false;
    const tokens = extractBareStickers(props.message.text);
    if (!tokens || !props.resolveSticker) return false;
    return tokens.every((tok) => props.resolveSticker!(tok) !== null);
});

const formattedTime = computed(() => {
    const d = new Date(props.message.createdAt);
    if (Number.isNaN(d.getTime())) return "";
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
});

const formattedDuration = computed(() => {
    const ms = props.message.durationMs;
    if (ms === undefined || ms < 100) return null;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const mins = Math.floor(ms / 60_000);
    const secs = Math.floor((ms % 60_000) / 1000);
    return `${String(mins)}:${String(secs).padStart(2, "0")}`;
});

interface ChangedFileEntry {
    readonly path: string;
    readonly added: number;
    readonly removed: number;
    readonly diffs: ToolDiffItem[];
}

const changedFiles = computed<ChangedFileEntry[]>(() => {
    const map = new Map<string, ChangedFileEntry>();
    for (const tc of props.message.toolCalls) {
        for (const diff of tc.diffs ?? []) {
            const existing = map.get(diff.path);
            if (existing) {
                map.set(diff.path, {
                    path: diff.path,
                    added: existing.added + diff.addedLines,
                    removed: existing.removed + diff.removedLines,
                    diffs: [...existing.diffs, diff],
                });
            } else {
                map.set(diff.path, {
                    path: diff.path,
                    added: diff.addedLines,
                    removed: diff.removedLines,
                    diffs: [diff],
                });
            }
        }
    }
    return [...map.values()];
});

const visibleChangedFiles = computed(() =>
    showAllChangedFiles.value ? changedFiles.value : changedFiles.value.slice(0, 5),
);

function toggleProcess(): void {
    processOverride.value = !processExpanded.value;
}

function fileBasename(path: string): string {
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1] || path;
}
</script>

<template>
    <article
        class="agy-turn"
        :class="[props.message.role === 'user' ? 'agy-turn--user' : 'agy-turn--assistant']"
        :data-role="props.message.role"
    >
        <header class="agy-turn__head">
            <div class="agy-turn__identity">
                <span
                    class="agy-turn__avatar"
                    :class="[props.message.role === 'user' ? 'agy-turn__avatar--user' : 'agy-turn__avatar--assistant']"
                    aria-hidden="true"
                >
                    <span v-if="props.message.role === 'user'" class="i-lucide-user agy-turn__avatar-icon" />
                    <span v-else class="i-lucide-sparkles agy-turn__avatar-icon" />
                </span>

                <span class="agy-turn__author">
                    {{ props.message.role === 'user' ? text('writer.you') : text('writer.assistant') }}
                </span>

                <Badge
                    v-if="props.message.role === 'assistant' && props.message.modelLabel"
                    tone="neutral"
                    variant="soft"
                    size="sm"
                >
                    {{ props.message.modelLabel }}
                </Badge>

                <span v-if="formattedTime" class="agy-turn__time">{{ formattedTime }}</span>

                <span v-if="props.message.streaming" class="agy-turn__status-live">
                    <Spinner size="sm" />
                    <span>{{ hasRunningTool ? '执行工具中' : text('writer.statusRunning') }}</span>
                </span>
                <Badge
                    v-else-if="props.message.stopReason === 'error' || props.message.stopReason === 'disconnected'"
                    tone="danger"
                    variant="soft"
                    size="sm"
                >
                    {{ text('writer.statusError') }}
                </Badge>
            </div>

            <div v-if="!props.message.streaming" class="agy-turn__actions">
                <CopyButton v-if="props.message.text" :text="props.message.text" :label="text('writer.copy')" />

                <IconButton
                    v-if="props.message.role === 'assistant' && props.message.text"
                    icon-class="i-lucide-file-plus-2"
                    size="2xs"
                    :title="text('writer.applyChapter')"
                    :disabled="props.isBusy"
                    data-agy-apply-btn
                    @click="emit('apply-chapter', props.message)"
                />

                <IconButton
                    v-if="props.message.role === 'assistant' && props.message.text"
                    :icon-class="showRaw ? 'i-lucide-file-text' : 'i-lucide-code'"
                    size="2xs"
                    :title="showRaw ? text('writer.renderedView') : text('writer.rawSource')"
                    @click="showRaw = !showRaw"
                />

                <IconButton
                    v-if="props.message.role === 'user'"
                    icon-class="i-lucide-pencil"
                    size="2xs"
                    :title="text('writer.editResend')"
                    :disabled="props.isBusy"
                    @click="emit('edit-resend', props.message)"
                />

                <IconButton
                    v-if="props.canRegenerate"
                    icon-class="i-lucide-rotate-cw"
                    size="2xs"
                    :title="text('writer.regenerate')"
                    :disabled="props.isBusy"
                    @click="emit('regenerate', props.message)"
                />
            </div>
        </header>

        <div class="agy-turn__body">
            <!-- User message -->
            <template v-if="props.message.role === 'user'">
                <div
                    v-if="props.message.attachedPaths && props.message.attachedPaths.length > 0"
                    class="agy-turn__attachments"
                >
                    <button
                        v-for="p in props.message.attachedPaths"
                        :key="p"
                        type="button"
                        class="agy-turn__attach-chip"
                        :title="p"
                        @click="emit('open-file', p)"
                    >
                        <span class="i-lucide-paperclip agy-turn__attach-icon" aria-hidden="true" />
                        <span>{{ fileBasename(p) }}</span>
                    </button>
                </div>

                <div
                    v-if="props.message.images && props.message.images.length > 0"
                    class="agy-turn__images"
                >
                    <button
                        v-for="img in props.message.images"
                        :key="img.attachmentId"
                        type="button"
                        class="agy-turn__img-btn"
                        :title="img.fileName"
                        @click="emit('preview-image', img.attachmentId, img.thumbDataUrl, img.fileName)"
                    >
                        <img
                            v-if="img.thumbDataUrl"
                            class="agy-turn__img-thumb"
                            :src="img.thumbDataUrl"
                            :alt="img.fileName"
                        />
                        <span v-else class="i-lucide-image agy-turn__img-fallback" aria-hidden="true" />
                    </button>
                </div>

                <div
                    v-if="props.message.text"
                    :class="[
                        isBareStickerUserMessage ? 'agy-turn__user-bare' : 'agy-turn__user-bubble',
                    ]"
                >
                    <MarkdownRenderer
                        :source="props.message.text"
                        :resolve-sticker="props.resolveSticker"
                        @open-file="(p) => emit('open-file', p)"
                    />
                </div>
            </template>

            <!-- Assistant message -->
            <template v-else>
                <!-- Collapsible process chain (thoughts + tools) -->
                <section v-if="hasProcess" class="agy-turn__process">
                    <button
                        type="button"
                        class="agy-turn__process-toggle"
                        :aria-expanded="processExpanded"
                        @click="toggleProcess"
                    >
                        <span
                            :class="[
                                processExpanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right',
                                'agy-turn__process-caret',
                            ]"
                            aria-hidden="true"
                        />
                        <span class="agy-turn__process-label">{{ processSummary }}</span>
                        <span v-if="failedToolCount > 0" class="agy-turn__process-fail">
                            {{ failedToolCount }} 次失败
                        </span>
                    </button>

                    <div v-if="processExpanded" class="agy-turn__process-content">
                        <CollapsibleRow
                            v-if="props.message.thoughts.trim()"
                            icon="i-lucide-brain"
                            :label="text('writer.thinkingLabel')"
                            :detail="thoughtExpanded ? undefined : thoughtPreview"
                            :status="props.message.streaming && !hasOutcome ? 'running' : 'done'"
                            :expanded="thoughtExpanded"
                            @update:expanded="(v) => (thoughtExpanded = v)"
                        >
                            <div class="agy-turn__thought-body">
                                <MarkdownRenderer
                                    :source="props.message.thoughts"
                                    compact
                                    @open-file="(p) => emit('open-file', p)"
                                />
                            </div>
                        </CollapsibleRow>

                        <ToolCallGroup
                            v-if="props.message.toolCalls.length > 0"
                            :tool-calls="props.message.toolCalls"
                            @open-file="(p) => emit('open-file', p)"
                        />
                    </div>
                </section>

                <!-- Final outcome text -->
                <div v-if="props.message.text" class="agy-turn__outcome">
                    <pre v-if="showRaw" class="agy-turn__raw">{{ props.message.text }}</pre>
                    <MarkdownRenderer
                        v-else
                        :source="props.message.text"
                        :streaming="props.message.streaming"
                        :resolve-sticker="props.resolveSticker"
                        @open-file="(p) => emit('open-file', p)"
                    />
                </div>
                <div v-else-if="props.message.streaming && !hasProcess" class="agy-turn__waiting">
                    <Spinner size="sm" />
                    <span>正在构思回复…</span>
                </div>

                <!-- Turn end footer: changed file chips + duration -->
                <footer
                    v-if="!props.message.streaming && (changedFiles.length > 0 || formattedDuration)"
                    class="agy-turn__footer"
                >
                    <div v-if="changedFiles.length > 0" class="agy-turn__changed-files">
                        <button
                            v-for="item in visibleChangedFiles"
                            :key="item.path"
                            type="button"
                            class="agy-turn__file-chip"
                            :title="`${item.path} (${text('writer.viewDiff')})`"
                            @click="emit('inspect-diff', item.diffs)"
                        >
                            <span class="i-lucide-file-diff agy-turn__file-chip-icon" aria-hidden="true" />
                            <span class="agy-turn__file-chip-name">{{ fileBasename(item.path) }}</span>
                            <span v-if="item.added > 0" class="agy-turn__stat-add">+{{ item.added }}</span>
                            <span v-if="item.removed > 0" class="agy-turn__stat-del">-{{ item.removed }}</span>
                        </button>
                        <button
                            v-if="!showAllChangedFiles && changedFiles.length > 5"
                            type="button"
                            class="agy-turn__file-chip agy-turn__file-chip--more"
                            @click="showAllChangedFiles = true"
                        >
                            +{{ changedFiles.length - 5 }}
                        </button>
                    </div>

                    <div v-if="formattedDuration" class="agy-turn__metrics">
                        <span class="agy-turn__metric">
                            <span class="i-lucide-timer agy-turn__metric-icon" aria-hidden="true" />
                            <span>{{ formattedDuration }}</span>
                        </span>
                    </div>
                </footer>
            </template>
        </div>
    </article>
</template>

<style scoped>
.agy-turn {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.agy-turn__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    min-height: 22px;
}

.agy-turn__identity {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    flex-wrap: wrap;
}

.agy-turn__avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
}

.agy-turn__avatar--user {
    background: var(--accent-bg);
    color: var(--accent-text);
}

.agy-turn__avatar--assistant {
    background: var(--bg-subtle);
    border: var(--border-w) solid var(--border-color);
    color: var(--text-secondary);
}

.agy-turn__avatar-icon {
    font-size: 11px;
}

.agy-turn__author {
    font-size: var(--text-xs);
    font-weight: var(--weight-strong);
    color: var(--text-main);
}

.agy-turn__time {
    font-size: var(--text-2xs);
    font-family: var(--font-mono);
    color: var(--text-muted);
}

.agy-turn__status-live {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-2xs);
    color: var(--text-muted);
}

.agy-turn__actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    opacity: 0;
    transition: opacity var(--motion-fast);
    flex-shrink: 0;
}

.agy-turn:hover .agy-turn__actions,
.agy-turn:focus-within .agy-turn__actions {
    opacity: 1;
}

.agy-turn__body {
    padding-left: 24px;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
}

.agy-turn__attachments {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
}

.agy-turn__attach-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    color: var(--text-secondary);
    font-size: var(--text-2xs);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-turn__attach-chip:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-turn__attach-icon {
    font-size: 11px;
    flex-shrink: 0;
}

.agy-turn__user-bubble {
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-panel);
    border: var(--border-w) solid color-mix(in srgb, var(--accent-main) 22%, var(--border-color));
    background: color-mix(in srgb, var(--accent-main) 8%, var(--bg-subtle));
}

.agy-turn__user-bare {
    padding: var(--space-1) 0;
}

.agy-turn__images {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
}

.agy-turn__img-btn {
    width: 72px;
    height: 72px;
    padding: 0;
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    overflow: hidden;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: border-color var(--motion-fast);
}

.agy-turn__img-btn:hover {
    border-color: var(--border-accent);
}

.agy-turn__img-thumb {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}

.agy-turn__img-fallback {
    font-size: 20px;
    color: var(--text-muted);
}

.agy-turn__process {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-turn__process-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    align-self: flex-start;
    padding: 2px var(--space-2);
    margin-left: calc(var(--space-2) * -1);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    font-family: var(--font-ui);
    font-size: var(--text-xs);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-turn__process-toggle:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-turn__process-caret {
    font-size: 12px;
    flex-shrink: 0;
}

.agy-turn__process-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-turn__process-fail {
    color: var(--status-danger);
    font-weight: var(--weight-medium);
}

.agy-turn__process-content {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding-left: var(--space-2);
    border-left: var(--border-w) solid var(--border-color);
}

.agy-turn__thought-body {
    padding: var(--space-2);
    border-radius: var(--radius-control);
    background: var(--bg-subtle);
}

.agy-turn__outcome {
    min-width: 0;
}

.agy-turn__raw {
    margin: 0;
    padding: var(--space-3);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
}

.agy-turn__waiting {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-xs);
    color: var(--text-muted);
}

.agy-turn__footer {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-top: var(--space-1);
}

.agy-turn__changed-files {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
}

.agy-turn__file-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    color: var(--text-secondary);
    font-size: var(--text-2xs);
    font-family: var(--font-mono);
    cursor: pointer;
    transition: background var(--motion-fast), border-color var(--motion-fast), color var(--motion-fast);
}

.agy-turn__file-chip:hover {
    background: var(--bg-hover);
    border-color: var(--border-strong);
    color: var(--text-main);
}

.agy-turn__file-chip-icon {
    font-size: 11px;
    flex-shrink: 0;
}

.agy-turn__file-chip-name {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.agy-turn__stat-add {
    color: var(--status-success);
}

.agy-turn__stat-del {
    color: var(--status-danger);
}

.agy-turn__file-chip--more {
    color: var(--text-muted);
}

.agy-turn__metrics {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    font-size: var(--text-2xs);
    font-family: var(--font-mono);
    color: var(--text-muted);
}

.agy-turn__metric {
    display: inline-flex;
    align-items: center;
    gap: 3px;
}

.agy-turn__metric-icon {
    font-size: 11px;
}
</style>
