<script setup lang="ts">
import {computed, ref} from "vue";

import {CodeBlock, CollapsibleRow, DiffView} from "@notnotype/nb-plugin-sdk/components";
import type {CodeBlockLine} from "@notnotype/nb-plugin-sdk/components";

import type {ToolCallItem} from "../../shared/contracts";

const props = defineProps<{
    toolCalls: ReadonlyArray<ToolCallItem>;
}>();

const emit = defineEmits<{
    (e: "open-file", path: string): void;
}>();

const expandedGroups = ref<Record<string, boolean>>({});
const expandedTools = ref<Record<string, boolean>>({});
const diffModes = ref<Record<string, "inline" | "split">>({});

function mapToolStatus(status: string): "running" | "error" | "done" {
    if (status === "pending" || status === "in_progress") return "running";
    if (status === "failed" || status === "cancelled" || status === "error") return "error";
    return "done";
}

function isExploreTool(tc: ToolCallItem): boolean {
    const kind = tc.kind.toLowerCase();
    if (kind === "read" || kind === "search" || kind === "fetch") return true;
    const name = tc.name.toLowerCase();
    return (
        name.includes("read") ||
        name.includes("view") ||
        name.includes("grep") ||
        name.includes("glob") ||
        name.includes("find") ||
        name.includes("search") ||
        name.includes("list")
    );
}

/** Static icon table: full i-lucide-* string literals required by nbooke static scanner. */
function iconForTool(tc: ToolCallItem): string {
    const kind = tc.kind.toLowerCase();
    const name = tc.name.toLowerCase();
    if (kind === "edit" || kind === "write" || name.includes("edit") || name.includes("write") || name.includes("replace")) {
        return "i-lucide-file-pen-line";
    }
    if (kind === "delete" || name.includes("delete") || name.includes("remove")) {
        return "i-lucide-trash-2";
    }
    if (kind === "execute" || name.includes("command") || name.includes("shell") || name.includes("bash") || name.includes("terminal")) {
        return "i-lucide-terminal";
    }
    if (kind === "search" || name.includes("grep") || name.includes("search") || name.includes("find") || name.includes("glob")) {
        return "i-lucide-search";
    }
    if (kind === "read" || name.includes("read") || name.includes("view") || name.includes("list")) {
        return "i-lucide-file-text";
    }
    if (kind === "fetch" || name.includes("web") || name.includes("url") || name.includes("fetch")) {
        return "i-lucide-globe";
    }
    return "i-lucide-wrench";
}

function toolStat(tc: ToolCallItem): {added: number | null; removed: number | null} | null {
    if (!tc.diffs || tc.diffs.length === 0) return null;
    let added = 0;
    let removed = 0;
    for (const d of tc.diffs) {
        added += d.addedLines;
        removed += d.removedLines;
    }
    return {added, removed};
}

function toolDetailText(tc: ToolCallItem): string | undefined {
    const firstLoc = tc.locations?.[0];
    if (firstLoc && !tc.title.includes(firstLoc)) {
        return firstLoc;
    }
    if (tc.startedAt && tc.finishedAt && tc.finishedAt >= tc.startedAt) {
        const ms = tc.finishedAt - tc.startedAt;
        if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
    }
    return undefined;
}

type ToolDisplayEntry =
    | {readonly type: "single"; readonly key: string; readonly item: ToolCallItem}
    | {
          readonly type: "group";
          readonly key: string;
          readonly items: ToolCallItem[];
          readonly label: string;
          readonly status: "running" | "error" | "done";
          readonly failedItems: ToolCallItem[];
      };

function summarizeExploreGroup(items: ReadonlyArray<ToolCallItem>): string {
    let reads = 0;
    let searches = 0;
    for (const tc of items) {
        const name = tc.name.toLowerCase();
        if (tc.kind === "search" || name.includes("grep") || name.includes("search") || name.includes("find") || name.includes("glob")) {
            searches += 1;
        } else {
            reads += 1;
        }
    }
    const parts: string[] = [];
    if (reads > 0) parts.push(`读取 ${String(reads)} 次`);
    if (searches > 0) parts.push(`检索 ${String(searches)} 次`);
    return parts.length > 0 ? parts.join("，") : `浏览 ${String(items.length)} 项`;
}

const entries = computed<ToolDisplayEntry[]>(() => {
    const out: ToolDisplayEntry[] = [];
    let buffer: ToolCallItem[] = [];

    const flushBuffer = (): void => {
        if (buffer.length === 0) return;
        if (buffer.length === 1) {
            out.push({type: "single", key: buffer[0].toolCallId, item: buffer[0]});
        } else {
            const items = [...buffer];
            const statuses = items.map((t) => mapToolStatus(t.status));
            const status: "running" | "error" | "done" = statuses.includes("running")
                ? "running"
                : statuses.includes("error")
                  ? "error"
                  : "done";
            const failedItems = items.filter((t) => mapToolStatus(t.status) === "error");
            out.push({
                type: "group",
                key: `grp-${items[0].toolCallId}`,
                items,
                label: summarizeExploreGroup(items),
                status,
                failedItems,
            });
        }
        buffer = [];
    };

    for (const tc of props.toolCalls) {
        if (isExploreTool(tc) && (!tc.diffs || tc.diffs.length === 0)) {
            buffer.push(tc);
        } else {
            flushBuffer();
            out.push({type: "single", key: tc.toolCallId, item: tc});
        }
    }
    flushBuffer();
    return out;
});

function toLines(text: string): CodeBlockLine[] {
    if (!text) return [];
    return text.split("\n").map((line) => ({text: line}));
}

function getDiffMode(key: string): "inline" | "split" {
    return diffModes.value[key] ?? "inline";
}

function setDiffMode(key: string, mode: "inline" | "split"): void {
    diffModes.value = {...diffModes.value, [key]: mode};
}
</script>

<template>
    <div class="agy-tools">
        <template v-for="entry in entries" :key="entry.key">
            <div v-if="entry.type === 'group'" class="agy-tools__group">
                <CollapsibleRow
                    icon="i-lucide-layers"
                    :label="entry.label"
                    :detail="`${entry.items.length} 项`"
                    :status="entry.status"
                    :expanded="expandedGroups[entry.key] === true"
                    @update:expanded="(v) => (expandedGroups[entry.key] = v)"
                >
                    <div class="agy-tools__nested">
                        <CollapsibleRow
                            v-for="tc in entry.items"
                            :key="tc.toolCallId"
                            :icon="iconForTool(tc)"
                            :label="tc.title || tc.name"
                            :detail="toolDetailText(tc)"
                            :status="mapToolStatus(tc.status)"
                            :expanded="expandedTools[tc.toolCallId] === true"
                            @update:expanded="(v) => (expandedTools[tc.toolCallId] = v)"
                        >
                            <div class="agy-tools__detail">
                                <div v-if="tc.locations && tc.locations.length > 0" class="agy-tools__locs">
                                    <button
                                        v-for="loc in tc.locations"
                                        :key="loc"
                                        type="button"
                                        class="agy-tools__loc-btn"
                                        @click="emit('open-file', loc)"
                                    >
                                        <span class="i-lucide-file-text agy-tools__loc-icon" aria-hidden="true" />
                                        <span>{{ loc }}</span>
                                    </button>
                                </div>
                                <CodeBlock
                                    v-if="tc.inputSummary"
                                    label="输入"
                                    :lines="toLines(tc.inputSummary)"
                                />
                                <CodeBlock
                                    v-if="tc.outputSummary"
                                    label="结果"
                                    :lines="toLines(tc.outputSummary)"
                                />
                            </div>
                        </CollapsibleRow>
                    </div>
                </CollapsibleRow>

                <!-- Surface failed calls even while the explore group is collapsed -->
                <div
                    v-if="expandedGroups[entry.key] !== true && entry.failedItems.length > 0"
                    class="agy-tools__nested agy-tools__nested--error"
                >
                    <CollapsibleRow
                        v-for="tc in entry.failedItems"
                        :key="`err-${tc.toolCallId}`"
                        :icon="iconForTool(tc)"
                        :label="tc.title || tc.name"
                        detail="失败"
                        status="error"
                        :expanded="expandedTools[tc.toolCallId] === true"
                        @update:expanded="(v) => (expandedTools[tc.toolCallId] = v)"
                    >
                        <div class="agy-tools__detail">
                            <CodeBlock v-if="tc.outputSummary" label="错误" :lines="toLines(tc.outputSummary)" />
                        </div>
                    </CollapsibleRow>
                </div>
            </div>

            <CollapsibleRow
                v-else
                :icon="iconForTool(entry.item)"
                :label="entry.item.title || entry.item.name"
                :detail="toolDetailText(entry.item)"
                :stat="toolStat(entry.item)"
                :status="mapToolStatus(entry.item.status)"
                :expanded="expandedTools[entry.item.toolCallId] === true"
                @update:expanded="(v) => (expandedTools[entry.item.toolCallId] = v)"
            >
                <div class="agy-tools__detail">
                    <div v-if="entry.item.locations && entry.item.locations.length > 0" class="agy-tools__locs">
                        <button
                            v-for="loc in entry.item.locations"
                            :key="loc"
                            type="button"
                            class="agy-tools__loc-btn"
                            @click="emit('open-file', loc)"
                        >
                            <span class="i-lucide-file-text agy-tools__loc-icon" aria-hidden="true" />
                            <span>{{ loc }}</span>
                        </button>
                    </div>

                    <template v-if="entry.item.diffs && entry.item.diffs.length > 0">
                        <DiffView
                            v-for="(diff, dIdx) in entry.item.diffs"
                            :key="`${entry.item.toolCallId}-d-${dIdx}`"
                            :before="diff.oldText"
                            :after="diff.newText"
                            :label="diff.path"
                            :mode="getDiffMode(`${entry.item.toolCallId}-${dIdx}`)"
                            @update:mode="(m) => setDiffMode(`${entry.item.toolCallId}-${dIdx}`, m)"
                        />
                    </template>
                    <template v-else>
                        <CodeBlock
                            v-if="entry.item.inputSummary"
                            label="输入"
                            :lines="toLines(entry.item.inputSummary)"
                        />
                    </template>

                    <CodeBlock
                        v-if="entry.item.outputSummary"
                        label="输出"
                        :lines="toLines(entry.item.outputSummary)"
                    />
                </div>
            </CollapsibleRow>
        </template>
    </div>
</template>

<style scoped>
.agy-tools {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-tools__group {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-tools__nested {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding-left: var(--space-3);
    border-left: var(--border-w) solid var(--border-color);
}

.agy-tools__nested--error {
    border-left-color: var(--status-danger-border);
}

.agy-tools__detail {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding-top: var(--space-1);
}

.agy-tools__locs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
}

.agy-tools__loc-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    color: var(--text-secondary);
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    cursor: pointer;
    transition: background var(--motion-fast), color var(--motion-fast);
}

.agy-tools__loc-btn:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-tools__loc-icon {
    font-size: 11px;
    flex-shrink: 0;
}
</style>
