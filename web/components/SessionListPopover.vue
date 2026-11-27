<script setup lang="ts">
import {computed, ref} from "vue";

import {
    Button,
    Dialog,
    DropdownMenu,
    IconButton,
    Input,
    Popover,
} from "@notnotype/nb-plugin-sdk/components";
import type {DropdownMenuItemData} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import type {SessionSummary} from "../../shared/contracts";

const props = defineProps<{
    open: boolean;
    sessions: ReadonlyArray<SessionSummary>;
    activeSessionId: string | null;
    currentTitle: string;
    isBusy: boolean;
}>();

const emit = defineEmits<{
    (e: "update:open", value: boolean): void;
    (e: "select", sessionId: string): void;
    (e: "refresh"): void;
    (e: "new-session"): void;
    (e: "rename", sessionId: string, title: string): void;
    (e: "archive", sessionId: string, archived: boolean): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);

const query = ref("");
const showArchived = ref(false);
const renameOpen = ref(false);
const renameTargetId = ref("");
const renameDraft = ref("");

interface SessionGroup {
    readonly id: "today" | "yesterday" | "earlier";
    readonly label: string;
    readonly items: SessionSummary[];
}

function startOfDayMs(date: Date): number {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

const filteredSessions = computed(() => {
    const q = query.value.trim().toLowerCase();
    return props.sessions.filter((s) => {
        if (!showArchived.value && s.archived === true) return false;
        if (!q) return true;
        return s.title.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q);
    });
});

const groupedSessions = computed<SessionGroup[]>(() => {
    const now = new Date();
    const todayStart = startOfDayMs(now);
    const yesterdayStart = todayStart - 86_400_000;

    const today: SessionSummary[] = [];
    const yesterday: SessionSummary[] = [];
    const earlier: SessionSummary[] = [];

    for (const item of filteredSessions.value) {
        const ts = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
        if (!Number.isNaN(ts) && ts >= todayStart) {
            today.push(item);
        } else if (!Number.isNaN(ts) && ts >= yesterdayStart) {
            yesterday.push(item);
        } else {
            earlier.push(item);
        }
    }

    const groups: SessionGroup[] = [];
    if (today.length > 0) groups.push({id: "today", label: text("writer.groupToday"), items: today});
    if (yesterday.length > 0) groups.push({id: "yesterday", label: text("writer.groupYesterday"), items: yesterday});
    if (earlier.length > 0) groups.push({id: "earlier", label: text("writer.groupEarlier"), items: earlier});
    return groups;
});

const archivedCount = computed(() => props.sessions.filter((s) => s.archived === true).length);

function itemMenu(session: SessionSummary): DropdownMenuItemData[] {
    return [
        {
            id: "rename",
            label: text("writer.rename"),
            iconClass: "i-lucide-pencil",
        },
        {
            id: session.archived ? "unarchive" : "archive",
            label: session.archived ? text("writer.unarchive") : text("writer.archive"),
            iconClass: session.archived ? "i-lucide-archive-restore" : "i-lucide-archive",
            tone: session.archived ? "neutral" : "danger",
        },
    ];
}

function handleItemAction(session: SessionSummary, actionId: string): void {
    if (actionId === "rename") {
        renameTargetId.value = session.sessionId;
        renameDraft.value = session.title;
        renameOpen.value = true;
    } else if (actionId === "archive") {
        emit("archive", session.sessionId, true);
    } else if (actionId === "unarchive") {
        emit("archive", session.sessionId, false);
    }
}

function confirmRename(): void {
    const clean = renameDraft.value.trim();
    if (!clean || !renameTargetId.value) return;
    emit("rename", renameTargetId.value, clean);
    renameOpen.value = false;
}

function formatShortTime(updatedAt: string): string {
    if (!updatedAt) return "";
    const d = new Date(updatedAt);
    if (Number.isNaN(d.getTime())) return updatedAt.slice(0, 16).replace("T", " ");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${min}`;
}
</script>

<template>
    <Popover
        :open="props.open"
        side="bottom"
        align="start"
        :side-offset="6"
        @update:open="(v) => emit('update:open', v)"
    >
        <template #trigger>
            <button
                type="button"
                class="agy-sess__trigger"
                :title="props.currentTitle"
                data-agy-sessions-trigger
            >
                <span class="i-lucide-feather agy-sess__trigger-icon" aria-hidden="true" />
                <span class="agy-sess__trigger-title">{{ props.currentTitle }}</span>
                <span class="i-lucide-chevron-down agy-sess__trigger-caret" aria-hidden="true" />
            </button>
        </template>

        <div class="agy-sess__panel" data-agy-sessions-panel>
            <div class="agy-sess__search-row">
                <Input
                    v-model="query"
                    size="sm"
                    icon-class="i-lucide-search"
                    :placeholder="text('writer.searchSessions')"
                    clearable
                />
                <IconButton
                    icon-class="i-lucide-refresh-cw"
                    size="xs"
                    :title="text('writer.refresh')"
                    @click="emit('refresh')"
                />
                <IconButton
                    icon-class="i-lucide-plus"
                    size="xs"
                    :title="text('writer.newSession')"
                    :disabled="props.isBusy"
                    @click="emit('update:open', false); emit('new-session')"
                />
            </div>

            <div class="agy-sess__list">
                <div v-if="groupedSessions.length === 0" class="agy-sess__empty">
                    {{ text('writer.noSessions') }}
                </div>

                <div v-for="group in groupedSessions" :key="group.id" class="agy-sess__group">
                    <div class="agy-sess__group-label">{{ group.label }}</div>
                    <div
                        v-for="item in group.items"
                        :key="item.sessionId"
                        class="agy-sess__row"
                        :class="{
                            'agy-sess__row--active': item.sessionId === props.activeSessionId,
                            'agy-sess__row--archived': item.archived === true,
                        }"
                    >
                        <button
                            type="button"
                            class="agy-sess__row-main"
                            @click="emit('update:open', false); emit('select', item.sessionId)"
                        >
                            <span class="agy-sess__row-title">{{ item.title }}</span>
                            <span class="agy-sess__row-time">{{ formatShortTime(item.updatedAt) }}</span>
                        </button>

                        <DropdownMenu
                            :items="itemMenu(item)"
                            side="bottom"
                            align="end"
                            @select="(id) => handleItemAction(item, id)"
                        >
                            <IconButton
                                icon-class="i-lucide-ellipsis"
                                size="2xs"
                                :title="text('writer.moreActions')"
                            />
                        </DropdownMenu>
                    </div>
                </div>
            </div>

            <footer v-if="archivedCount > 0 || showArchived" class="agy-sess__foot">
                <button
                    type="button"
                    class="agy-sess__archive-toggle"
                    @click="showArchived = !showArchived"
                >
                    <span
                        :class="[showArchived ? 'i-lucide-eye-off' : 'i-lucide-archive', 'agy-sess__foot-icon']"
                        aria-hidden="true"
                    />
                    <span>
                        {{ showArchived ? '隐藏已归档' : `${text('writer.showArchived')} (${archivedCount})` }}
                    </span>
                </button>
            </footer>
        </div>
    </Popover>

    <Dialog
        :open="renameOpen"
        size="sm"
        :title="text('writer.renameTitle')"
        show-footer
        show-cancel
        @update:open="(v) => (renameOpen = v)"
        @confirm="confirmRename"
    >
        <Input
            v-model="renameDraft"
            :placeholder="text('writer.renamePlaceholder')"
            autofocus
            @keydown.enter="confirmRename"
        />
    </Dialog>
</template>

<style scoped>
.agy-sess__trigger {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    max-width: 100%;
    padding: 3px var(--space-2);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-main);
    font-family: var(--font-ui);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    cursor: pointer;
    transition: background var(--motion-fast);
}

.agy-sess__trigger:hover {
    background: var(--bg-hover);
}

.agy-sess__trigger-icon {
    font-size: 14px;
    color: var(--accent-text);
    flex-shrink: 0;
}

.agy-sess__trigger-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
}

.agy-sess__trigger-caret {
    font-size: 12px;
    color: var(--text-muted);
    flex-shrink: 0;
}

.agy-sess__panel {
    width: 300px;
    max-width: calc(100vw - 32px);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2);
}

.agy-sess__search-row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
}

.agy-sess__list {
    max-height: 300px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.agy-sess__empty {
    padding: var(--space-5) var(--space-2);
    text-align: center;
    font-size: var(--text-xs);
    color: var(--text-muted);
}

.agy-sess__group {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.agy-sess__group-label {
    padding: 2px var(--space-2);
    font-size: var(--text-2xs);
    font-weight: var(--weight-medium);
    color: var(--text-muted);
}

.agy-sess__row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: 2px var(--space-1) 2px var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid transparent;
    transition: background var(--motion-fast);
}

.agy-sess__row:hover {
    background: var(--bg-hover);
}

.agy-sess__row--active {
    background: var(--accent-bg);
    border-color: var(--border-accent);
}

.agy-sess__row--archived {
    opacity: 0.65;
}

.agy-sess__row-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    padding: var(--space-1) 0;
    border: none;
    background: transparent;
    color: var(--text-main);
    text-align: left;
    font: inherit;
    cursor: pointer;
}

.agy-sess__row-title {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
}

.agy-sess__row-time {
    font-size: var(--text-2xs);
    font-family: var(--font-mono);
    color: var(--text-muted);
}

.agy-sess__foot {
    border-top: var(--border-w) solid var(--divider);
    padding-top: var(--space-2);
    display: flex;
    justify-content: flex-start;
}

.agy-sess__archive-toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: 2px var(--space-2);
    border: none;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--text-muted);
    font-size: var(--text-2xs);
    cursor: pointer;
}

.agy-sess__archive-toggle:hover {
    background: var(--bg-hover);
    color: var(--text-main);
}

.agy-sess__foot-icon {
    font-size: 12px;
}
</style>
