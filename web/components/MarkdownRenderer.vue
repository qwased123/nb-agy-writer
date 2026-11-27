<script setup lang="ts">
import {computed, ref} from "vue";

import {CodeBlock, CopyButton} from "@notnotype/nb-plugin-sdk/components";
import type {CodeBlockLine} from "@notnotype/nb-plugin-sdk/components";

import {parseMarkdown} from "../markdown-parser";
import type {BlockNode, StickerToken} from "../markdown-parser";
import MarkdownInlines from "./MarkdownInlines.vue";
import type {ResolvedSticker} from "./MarkdownInlines.vue";

defineOptions({name: "MarkdownRenderer"});

const props = defineProps<{
    source?: string;
    blocks?: ReadonlyArray<BlockNode>;
    streaming?: boolean;
    compact?: boolean;
    resolveSticker?: (token: StickerToken) => ResolvedSticker | null;
}>();

const emit = defineEmits<{
    (e: "open-file", path: string): void;
}>();

const failedStickers = ref<Record<string, boolean>>({});

const parsedBlocks = computed<ReadonlyArray<BlockNode>>(() => {
    if (props.blocks) return props.blocks;
    return parseMarkdown(props.source ?? "");
});

function toCodeLines(code: string): CodeBlockLine[] {
    if (!code) return [];
    return code.split("\n").map((line) => ({text: line}));
}

function lookupSticker(token: StickerToken): ResolvedSticker | null {
    if (failedStickers.value[token.raw]) return null;
    return props.resolveSticker ? props.resolveSticker(token) : null;
}

function hasAnyResolvedSticker(tokens: ReadonlyArray<StickerToken>): boolean {
    return tokens.some((tok) => lookupSticker(tok) !== null);
}

function markStickerFailed(raw: string): void {
    failedStickers.value = {...failedStickers.value, [raw]: true};
}
</script>

<template>
    <div class="agy-md" :class="{'agy-md--compact': props.compact}">
        <template v-for="(block, idx) in parsedBlocks" :key="idx">
            <component
                :is="`h${block.level}`"
                v-if="block.type === 'heading'"
                class="agy-md__heading"
                :class="[`agy-md__h${block.level}`]"
            >
                <MarkdownInlines
                    :nodes="block.children"
                    :resolve-sticker="props.resolveSticker"
                    @open-file="(p) => emit('open-file', p)"
                />
            </component>

            <p v-else-if="block.type === 'paragraph'" class="agy-md__p">
                <MarkdownInlines
                    :nodes="block.children"
                    :resolve-sticker="props.resolveSticker"
                    @open-file="(p) => emit('open-file', p)"
                />
                <span
                    v-if="props.streaming && idx === parsedBlocks.length - 1"
                    class="agy-md__cursor"
                    aria-hidden="true"
                />
            </p>

            <div
                v-else-if="block.type === 'stickerBlock' && hasAnyResolvedSticker(block.tokens)"
                class="agy-md__sticker-block"
            >
                <span
                    v-for="(tok, tIdx) in block.tokens"
                    :key="`${tok.raw}-${tIdx}`"
                    class="agy-md__sticker-large"
                    :title="tok.raw"
                >
                    <img
                        v-if="lookupSticker(tok)"
                        class="agy-md__sticker-large-img"
                        :src="lookupSticker(tok)!.url"
                        :alt="tok.raw"
                        @error="markStickerFailed(tok.raw)"
                    />
                    <span v-else class="agy-md__sticker-fallback">{{ tok.raw }}</span>
                </span>
            </div>

            <p v-else-if="block.type === 'stickerBlock'" class="agy-md__p">
                {{ block.tokens.map((t) => t.raw).join(" ") }}
                <span
                    v-if="props.streaming && idx === parsedBlocks.length - 1"
                    class="agy-md__cursor"
                    aria-hidden="true"
                />
            </p>

            <div v-else-if="block.type === 'codeBlock'" class="agy-md__code-wrap">
                <div class="agy-md__code-head">
                    <span class="agy-md__code-lang">{{ block.language || 'text' }}</span>
                    <CopyButton :text="block.code" />
                </div>
                <CodeBlock :lines="toCodeLines(block.code)" />
            </div>

            <blockquote v-else-if="block.type === 'blockquote'" class="agy-md__quote">
                <MarkdownRenderer
                    :blocks="block.children"
                    :compact="props.compact"
                    :resolve-sticker="props.resolveSticker"
                    @open-file="(p) => emit('open-file', p)"
                />
            </blockquote>

            <component
                :is="block.ordered ? 'ol' : 'ul'"
                v-else-if="block.type === 'list'"
                class="agy-md__list"
                :class="{'agy-md__list--ordered': block.ordered}"
                :start="block.ordered && block.start !== 1 ? block.start : undefined"
            >
                <li
                    v-for="(item, itemIdx) in block.items"
                    :key="itemIdx"
                    class="agy-md__li"
                    :class="{'agy-md__li--task': item.checked !== null}"
                >
                    <span
                        v-if="item.checked !== null"
                        class="agy-md__task-mark"
                        :class="{'agy-md__task-mark--checked': item.checked}"
                        aria-hidden="true"
                    >
                        <span v-if="item.checked" class="i-lucide-check agy-md__task-icon" />
                    </span>
                    <div class="agy-md__li-body">
                        <div class="agy-md__li-line">
                            <MarkdownInlines
                                :nodes="item.inlines"
                                :resolve-sticker="props.resolveSticker"
                                @open-file="(p) => emit('open-file', p)"
                            />
                        </div>
                        <MarkdownRenderer
                            v-if="item.children.length > 0"
                            :blocks="item.children"
                            :compact="props.compact"
                            :resolve-sticker="props.resolveSticker"
                            @open-file="(p) => emit('open-file', p)"
                        />
                    </div>
                </li>
            </component>

            <div v-else-if="block.type === 'table'" class="agy-md__table-wrap">
                <table class="agy-md__table">
                    <thead>
                        <tr>
                            <th
                                v-for="(cell, colIdx) in block.headers"
                                :key="colIdx"
                                :style="block.aligns[colIdx] ? {textAlign: block.aligns[colIdx]!} : undefined"
                            >
                                <MarkdownInlines
                                    :nodes="cell"
                                    :resolve-sticker="props.resolveSticker"
                                    @open-file="(p) => emit('open-file', p)"
                                />
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="(row, rowIdx) in block.rows" :key="rowIdx">
                            <td
                                v-for="(cell, colIdx) in row"
                                :key="colIdx"
                                :style="block.aligns[colIdx] ? {textAlign: block.aligns[colIdx]!} : undefined"
                            >
                                <MarkdownInlines
                                    :nodes="cell"
                                    :resolve-sticker="props.resolveSticker"
                                    @open-file="(p) => emit('open-file', p)"
                                />
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <hr v-else-if="block.type === 'hr'" class="agy-md__hr" />
        </template>

        <span
            v-if="
                props.streaming &&
                parsedBlocks.length > 0 &&
                parsedBlocks[parsedBlocks.length - 1]?.type !== 'paragraph' &&
                !(
                    parsedBlocks[parsedBlocks.length - 1]?.type === 'stickerBlock' &&
                    !hasAnyResolvedSticker(
                        (parsedBlocks[parsedBlocks.length - 1] as Extract<BlockNode, {type: 'stickerBlock'}>).tokens,
                    )
                )
            "
            class="agy-md__cursor"
            aria-hidden="true"
        />
    </div>
</template>

<style scoped>
.agy-md {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    color: var(--text-main);
    font-size: var(--text-sm);
    line-height: var(--leading-reading);
    word-break: break-word;
    user-select: text;
}

.agy-md--compact {
    gap: var(--space-2);
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
    color: var(--text-secondary);
}

.agy-md__heading {
    margin: 0;
    font-weight: var(--weight-strong);
    line-height: var(--leading-tight);
    color: var(--text-main);
}

.agy-md__h1 {
    font-size: var(--text-lg);
    padding-bottom: var(--space-1);
    border-bottom: var(--border-w) solid var(--border-color);
}

.agy-md__h2 {
    font-size: var(--text-md);
}

.agy-md__h3 {
    font-size: var(--text-sm);
}

.agy-md__h4,
.agy-md__h5,
.agy-md__h6 {
    font-size: var(--text-xs);
    color: var(--text-secondary);
}

.agy-md__p {
    margin: 0;
}

.agy-md__sticker-block {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
}

.agy-md__sticker-large {
    display: inline-flex;
    align-items: center;
}

.agy-md__sticker-large-img {
    height: var(--nb-sticker-large-size, 120px);
    max-width: 100%;
    object-fit: contain;
}

.agy-md__sticker-fallback {
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    color: var(--text-secondary);
}

.agy-md__code-wrap {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-md__code-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-inline: var(--space-1);
}

.agy-md__code-lang {
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    color: var(--text-muted);
    text-transform: lowercase;
}

.agy-md__quote {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-left: 3px solid var(--border-accent);
    background: color-mix(in srgb, var(--bg-subtle) 70%, transparent);
    border-radius: 0 var(--radius-control) var(--radius-control) 0;
    color: var(--text-secondary);
}

.agy-md__list {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-md__li {
    margin: 0;
}

.agy-md__li--task {
    list-style: none;
    margin-left: -18px;
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
}

.agy-md__task-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin-top: 4px;
    flex-shrink: 0;
    border-radius: 3px;
    border: var(--border-w) solid var(--border-strong);
    background: var(--bg-input);
}

.agy-md__task-mark--checked {
    border-color: var(--accent-main);
    background: var(--accent-main);
    color: var(--text-inverse);
}

.agy-md__task-icon {
    font-size: 10px;
}

.agy-md__li-body {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
}

.agy-md__li-line {
    min-width: 0;
}

.agy-md__table-wrap {
    width: 100%;
    overflow-x: auto;
    border: var(--border-w) solid var(--border-color);
    border-radius: var(--radius-control);
}

.agy-md__table {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--text-xs);
    line-height: var(--leading-ui);
}

.agy-md__table th,
.agy-md__table td {
    padding: var(--space-2) var(--space-3);
    border-bottom: var(--border-w) solid var(--border-color);
    text-align: left;
    vertical-align: top;
}

.agy-md__table th {
    background: var(--bg-subtle);
    font-weight: var(--weight-strong);
    color: var(--text-main);
}

.agy-md__table tbody tr:last-child td {
    border-bottom: none;
}

.agy-md__hr {
    border: none;
    border-top: var(--border-w) solid var(--divider);
    margin: var(--space-1) 0;
}

.agy-md__cursor {
    display: inline-block;
    width: 2px;
    height: 1em;
    margin-left: 2px;
    vertical-align: text-bottom;
    background: var(--accent-main);
    animation: agy-cursor-blink 1s steps(2, start) infinite;
}

@keyframes agy-cursor-blink {
    0%, 100% {
        opacity: 1;
    }
    50% {
        opacity: 0;
    }
}
</style>
