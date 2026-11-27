<script setup lang="ts">
import {computed} from "vue";

import {Badge, Button, Dialog, Progress} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import type {WriterMeta} from "../../shared/contracts";

const props = defineProps<{
    open: boolean;
    meta: WriterMeta;
    messageCount: number;
    isBusy: boolean;
}>();

const emit = defineEmits<{
    (e: "update:open", value: boolean): void;
    (e: "compact"): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);

const usagePct = computed(() => {
    const u = props.meta.usage;
    if (!u || u.size <= 0) return 0;
    return Math.min(100, Math.round((u.used / u.size) * 100));
});

const usageTone = computed<"accent" | "warning" | "danger">(() => {
    if (usagePct.value >= 90) return "danger";
    if (usagePct.value >= 70) return "warning";
    return "accent";
});

const currentModelName = computed(() => {
    const found = props.meta.availableModels.find((m) => m.id === props.meta.currentModelId);
    return found?.name ?? props.meta.currentModelId ?? "-";
});

const currentModeName = computed(() => {
    const found = props.meta.availableModes.find((m) => m.id === props.meta.currentModeId);
    return found?.name ?? props.meta.currentModeId ?? "-";
});

function formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
}
</script>

<template>
    <Dialog
        :open="props.open"
        size="md"
        :title="text('writer.contextInspector')"
        :show-footer="false"
        @update:open="(v) => emit('update:open', v)"
    >
        <div class="agy-ctx">
            <section class="agy-ctx__block">
                <div class="agy-ctx__row">
                    <span class="agy-ctx__label">上下文窗口用量</span>
                    <span v-if="props.meta.usage" class="agy-ctx__mono">
                        {{ formatTokens(props.meta.usage.used) }} / {{ formatTokens(props.meta.usage.size) }} ({{ usagePct }}%)
                    </span>
                    <span v-else class="agy-ctx__muted">尚未收到用量回报</span>
                </div>
                <Progress :model-value="usagePct" :max="100" :tone="usageTone" size="sm" />
            </section>

            <section class="agy-ctx__grid">
                <div class="agy-ctx__kv">
                    <span class="agy-ctx__label">当前模型</span>
                    <span class="agy-ctx__val">{{ currentModelName }}</span>
                </div>
                <div class="agy-ctx__kv">
                    <span class="agy-ctx__label">执行模式</span>
                    <span class="agy-ctx__val">{{ currentModeName }}</span>
                </div>
                <div class="agy-ctx__kv">
                    <span class="agy-ctx__label">当前会话消息</span>
                    <span class="agy-ctx__val">{{ props.messageCount }} 条</span>
                </div>
                <div class="agy-ctx__kv">
                    <span class="agy-ctx__label">已发现 ACP 命令</span>
                    <span class="agy-ctx__val">{{ props.meta.availableCommands?.length ?? 0 }} 个</span>
                </div>
            </section>

            <section v-if="props.meta.projectRoot" class="agy-ctx__block">
                <span class="agy-ctx__label">作品根目录</span>
                <code class="agy-ctx__path">{{ props.meta.projectRoot }}</code>
            </section>

            <section class="agy-ctx__block">
                <span class="agy-ctx__label">工作区集成与规则注入</span>
                <div class="agy-ctx__badges">
                    <Badge
                        :tone="props.meta.mcpEnabled ? 'success' : 'neutral'"
                        variant="soft"
                        size="sm"
                        dot
                    >
                        {{
                            !props.meta.mcpEnabled
                                ? 'MCP 未启用'
                                : props.meta.worldToolsEnabled
                                  ? 'NeuroBook 工作区 / 设定 / 剧情 MCP 已启用'
                                  : 'NeuroBook 工作区目录树 MCP 已启用'
                        }}
                    </Badge>
                    <Badge
                        :tone="props.meta.rulesLoaded?.userRules ? 'accent' : 'neutral'"
                        variant="soft"
                        size="sm"
                    >
                        {{ props.meta.rulesLoaded?.userRules ? '已注入 user://AGENTS.md' : '无用户 AGENTS.md' }}
                    </Badge>
                    <Badge
                        :tone="props.meta.rulesLoaded?.bookRules ? 'accent' : 'neutral'"
                        variant="soft"
                        size="sm"
                    >
                        {{ props.meta.rulesLoaded?.bookRules ? '已注入 project://AGENTS.md' : '无作品 AGENTS.md' }}
                    </Badge>
                </div>
            </section>

            <section class="agy-ctx__actions">
                <Badge :tone="props.meta.connected ? 'success' : 'neutral'" variant="soft" size="sm" dot>
                    {{ props.meta.connected ? 'ACP 已连接' : 'ACP 未连接' }}
                </Badge>
                <Button
                    size="sm"
                    variant="secondary"
                    icon-class="i-lucide-minimize-2"
                    :disabled="props.isBusy || !props.meta.connected"
                    @click="emit('update:open', false); emit('compact')"
                >
                    {{ text('writer.compactContext') }} (/compact)
                </Button>
            </section>
        </div>
    </Dialog>
</template>

<style scoped>
.agy-ctx {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
}

.agy-ctx__block {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
}

.agy-ctx__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
}

.agy-ctx__grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
}

.agy-ctx__kv {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
}

.agy-ctx__label {
    font-size: var(--text-2xs);
    color: var(--text-muted);
}

.agy-ctx__val {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--text-main);
    word-break: break-word;
}

.agy-ctx__mono {
    font-size: var(--text-xs);
    font-family: var(--font-mono);
    color: var(--text-main);
}

.agy-ctx__muted {
    font-size: var(--text-xs);
    color: var(--text-muted);
}

.agy-ctx__path {
    padding: var(--space-2);
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    background: var(--bg-subtle);
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    color: var(--text-secondary);
    word-break: break-all;
}

.agy-ctx__badges {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
}

.agy-ctx__actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding-top: var(--space-2);
    border-top: var(--border-w) solid var(--divider);
}
</style>
