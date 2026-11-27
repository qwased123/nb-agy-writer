<script setup lang="ts">
import {computed, ref} from "vue";

import {Button, CodeBlock, DiffView} from "@notnotype/nb-plugin-sdk/components";
import type {CodeBlockLine} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import type {PendingPermission} from "../../shared/contracts";

const props = defineProps<{
    permission: PendingPermission;
}>();

const emit = defineEmits<{
    (e: "reply", optionId: string): void;
    (e: "cancel"): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);
const diffMode = ref<"inline" | "split">("inline");

const rawLines = computed<CodeBlockLine[]>(() => {
    if (!props.permission.rawInputJson) return [];
    return props.permission.rawInputJson.split("\n").map((line) => ({text: line}));
});
</script>

<template>
    <section class="agy-perm" role="region" :aria-label="text('writer.permissionTitle')">
        <header class="agy-perm__head">
            <div class="agy-perm__title-wrap">
                <span class="i-lucide-shield-alert agy-perm__icon" aria-hidden="true" />
                <span class="agy-perm__heading">{{ text('writer.permissionTitle') }}</span>
                <span class="agy-perm__tool">{{ props.permission.title || props.permission.name }}</span>
            </div>
        </header>

        <div class="agy-perm__body">
            <DiffView
                v-if="props.permission.diff"
                v-model:mode="diffMode"
                :before="props.permission.diff.oldText"
                :after="props.permission.diff.newText"
                :label="props.permission.diff.path"
            />
            <CodeBlock
                v-else-if="rawLines.length > 0"
                :label="props.permission.name"
                :lines="rawLines"
            />
        </div>

        <footer class="agy-perm__actions">
            <Button
                v-for="opt in props.permission.options"
                :key="opt.optionId"
                size="sm"
                :variant="opt.kind.includes('allow') ? 'primary' : opt.kind.includes('reject') ? 'danger' : 'secondary'"
                @click="emit('reply', opt.optionId)"
            >
                {{ opt.name }}
            </Button>
            <Button size="sm" variant="subtle" @click="emit('cancel')">
                {{ text('writer.stop') }}
            </Button>
        </footer>
    </section>
</template>

<style scoped>
.agy-perm {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-3);
    border-radius: var(--radius-panel);
    border: var(--border-w) solid var(--status-warning-border);
    background: var(--status-warning-bg);
    flex-shrink: 0;
}

.agy-perm__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
}

.agy-perm__title-wrap {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    flex-wrap: wrap;
}

.agy-perm__icon {
    color: var(--status-warning);
    font-size: 15px;
    flex-shrink: 0;
}

.agy-perm__heading {
    font-size: var(--text-xs);
    font-weight: var(--weight-strong);
    color: var(--text-main);
}

.agy-perm__tool {
    font-size: var(--text-xs);
    font-family: var(--font-mono);
    color: var(--text-secondary);
    word-break: break-all;
}

.agy-perm__body {
    max-height: 220px;
    overflow: auto;
    border-radius: var(--radius-control);
}

.agy-perm__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
}
</style>
