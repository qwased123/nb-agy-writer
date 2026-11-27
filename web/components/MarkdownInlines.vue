<script setup lang="ts">
import {ref} from "vue";

import type {InlineNode, StickerToken} from "../markdown-parser";

export interface ResolvedSticker {
    readonly url: string;
    readonly title?: string;
}

defineOptions({name: "MarkdownInlines"});

const props = defineProps<{
    nodes: ReadonlyArray<InlineNode>;
    resolveSticker?: (token: StickerToken) => ResolvedSticker | null;
}>();

const emit = defineEmits<{
    (e: "open-file", path: string): void;
}>();

const failedStickers = ref<Record<string, boolean>>({});

function lookupSticker(token: StickerToken): ResolvedSticker | null {
    if (failedStickers.value[token.raw]) return null;
    return props.resolveSticker ? props.resolveSticker(token) : null;
}

function markStickerFailed(raw: string): void {
    failedStickers.value = {...failedStickers.value, [raw]: true};
}
</script>

<template>
    <template v-for="(node, idx) in props.nodes" :key="idx">
        <template v-if="node.type === 'text'">{{ node.value }}</template>

        <br v-else-if="node.type === 'break'" />

        <button
            v-else-if="node.type === 'code' && node.projectPath"
            type="button"
            class="agy-md__path-chip"
            :title="node.projectPath"
            @click="emit('open-file', node.projectPath)"
        >
            <span class="i-lucide-file-text agy-md__chip-icon" aria-hidden="true" />
            <span>{{ node.projectPath }}</span>
        </button>

        <code v-else-if="node.type === 'code'" class="agy-md__inline-code">{{ node.value }}</code>

        <strong v-else-if="node.type === 'strong'">
            <MarkdownInlines
                :nodes="node.children"
                :resolve-sticker="props.resolveSticker"
                @open-file="(p) => emit('open-file', p)"
            />
        </strong>

        <em v-else-if="node.type === 'em'">
            <MarkdownInlines
                :nodes="node.children"
                :resolve-sticker="props.resolveSticker"
                @open-file="(p) => emit('open-file', p)"
            />
        </em>

        <del v-else-if="node.type === 'del'" class="agy-md__del">
            <MarkdownInlines
                :nodes="node.children"
                :resolve-sticker="props.resolveSticker"
                @open-file="(p) => emit('open-file', p)"
            />
        </del>

        <button
            v-else-if="node.type === 'link' && node.kind === 'project'"
            type="button"
            class="agy-md__path-chip"
            :title="node.href"
            @click="emit('open-file', node.href)"
        >
            <span class="i-lucide-file-text agy-md__chip-icon" aria-hidden="true" />
            <span>
                <MarkdownInlines
                    :nodes="node.children"
                    :resolve-sticker="props.resolveSticker"
                    @open-file="(p) => emit('open-file', p)"
                />
            </span>
        </button>

        <a
            v-else-if="node.type === 'link'"
            class="agy-md__link"
            :href="node.href"
            target="_blank"
            rel="noopener noreferrer"
        >
            <MarkdownInlines
                :nodes="node.children"
                :resolve-sticker="props.resolveSticker"
                @open-file="(p) => emit('open-file', p)"
            />
        </a>

        <img
            v-else-if="node.type === 'image'"
            class="agy-md__img"
            :src="node.src"
            :alt="node.alt"
            loading="lazy"
            referrerpolicy="no-referrer"
        />

        <span
            v-else-if="node.type === 'sticker'"
            class="agy-md__sticker"
            :title="node.token.raw"
            :data-sticker="node.token.raw"
        >
            <img
                v-if="lookupSticker(node.token)"
                class="agy-md__sticker-img"
                :src="lookupSticker(node.token)!.url"
                :alt="node.token.raw"
                @error="markStickerFailed(node.token.raw)"
            />
            <template v-else>{{ node.token.raw }}</template>
        </span>
    </template>
</template>

<style scoped>
.agy-md__inline-code {
    padding: 1px 5px;
    border-radius: var(--radius-control);
    background: var(--bg-subtle);
    border: var(--border-w) solid var(--border-color);
    font-family: var(--font-mono);
    font-size: 0.9em;
    color: var(--text-main);
    word-break: break-word;
}

.agy-md__del {
    opacity: 0.72;
}

.agy-md__link {
    color: var(--accent-text);
    text-decoration: underline;
    text-underline-offset: 2px;
    word-break: break-word;
}

.agy-md__link:hover {
    opacity: 0.85;
}

.agy-md__path-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    margin-inline: 2px;
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-accent);
    background: var(--accent-bg);
    color: var(--accent-text);
    font-family: var(--font-ui);
    font-size: 0.9em;
    line-height: 1.4;
    vertical-align: baseline;
    cursor: pointer;
    transition: background var(--motion-fast);
}

.agy-md__path-chip:hover {
    background: color-mix(in srgb, var(--accent-main) 20%, transparent);
}

.agy-md__chip-icon {
    font-size: 12px;
    flex-shrink: 0;
}

.agy-md__img {
    max-width: 100%;
    max-height: 320px;
    border-radius: var(--radius-control);
    border: var(--border-w) solid var(--border-color);
    object-fit: contain;
    display: inline-block;
    vertical-align: middle;
}

.agy-md__sticker {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
    margin-inline: 2px;
}

.agy-md__sticker-img {
    height: var(--nb-sticker-size, 1.6em);
    width: auto;
    vertical-align: -0.16em;
    object-fit: contain;
}
</style>
