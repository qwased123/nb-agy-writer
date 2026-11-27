<script setup lang="ts">
import {computed, ref, watch} from "vue";

import {
    Banner,
    Checkbox,
    Dialog,
    Input,
    SearchSelect,
    SegmentedControl,
    Textarea,
} from "@notnotype/nb-plugin-sdk/components";
import {usePluginText} from "@notnotype/nb-plugin-sdk/text/browser";

import {plugin} from "../../shared/contracts";
import type {WorkspaceDirEntry, WorkspaceFileEntry} from "../../shared/contracts";

const props = defineProps<{
    open: boolean;
    initialContent: string;
    files: ReadonlyArray<WorkspaceFileEntry>;
    directories: ReadonlyArray<WorkspaceDirEntry>;
    busy: boolean;
    error: string | null;
}>();

const emit = defineEmits<{
    (e: "update:open", value: boolean): void;
    (
        e: "submit",
        payload: {
            mode: "create" | "overwrite" | "append";
            targetPath: string;
            title?: string;
            content: string;
            asContentFolder?: boolean;
        },
    ): void;
}>();

const text = usePluginText<typeof import("../../locales/zh-CN.json")>(plugin.id);

const mode = ref<"create" | "append" | "overwrite">("create");
const parentDir = ref("");
const newFileName = ref("");
const newTitle = ref("");
const asContentFolder = ref(false);
const existingFilePath = ref("");
const editableContent = ref("");

watch(
    () => props.open,
    (isOpen) => {
        if (isOpen) {
            editableContent.value = props.initialContent;
            mode.value = "create";
            newFileName.value = suggestFileName(props.initialContent);
            newTitle.value = extractHeadingTitle(props.initialContent);
            asContentFolder.value = false;
            if (
                props.files.length > 0 &&
                (!existingFilePath.value || !props.files.some((f) => f.path === existingFilePath.value))
            ) {
                existingFilePath.value = props.files[0].path;
            }
        }
    },
);

watch(
    () => props.files,
    (list) => {
        if (!props.open || list.length === 0) return;
        if (!existingFilePath.value || !list.some((f) => f.path === existingFilePath.value)) {
            existingFilePath.value = list[0].path;
        }
    },
);

function extractHeadingTitle(src: string): string {
    const firstLine = src
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
    if (!firstLine) return "";
    const heading = /^#{1,6}\s+(.+)$/.exec(firstLine);
    return heading ? heading[1].trim().slice(0, 60) : "";
}

function suggestFileName(src: string): string {
    const title = extractHeadingTitle(src)
        .replace(/[\\/:*?"<>|]/g, "")
        .trim();
    return title ? `${title}.md` : "新章节.md";
}

const modeOptions = computed(() => [
    {value: "create", label: text("writer.applyCreate")},
    {value: "append", label: text("writer.applyAppend")},
    {value: "overwrite", label: text("writer.applyOverwrite")},
]);

const dirOptions = computed(() =>
    props.directories.map((d) => ({
        value: d.path,
        label: d.title,
        description: d.path || "/",
    })),
);

const fileOptions = computed(() =>
    props.files.map((f) => ({
        value: f.path,
        label: f.title,
        description: f.path,
    })),
);

const charCount = computed(() => editableContent.value.replace(/\s+/g, "").length);

const resolvedTargetPath = computed(() => {
    if (mode.value === "create") {
        let name = newFileName.value.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!name) return "";
        if (!asContentFolder.value && !/\.(?:md|markdown|txt|json|ya?ml)$/i.test(name)) {
            name = `${name}.md`;
        }
        return parentDir.value ? `${parentDir.value}/${name}` : name;
    }
    return existingFilePath.value.trim();
});

const canConfirm = computed(
    () => !props.busy && resolvedTargetPath.value.length > 0 && editableContent.value.trim().length > 0,
);

function handleConfirm(): void {
    if (!canConfirm.value) return;
    emit("submit", {
        mode: mode.value,
        targetPath: resolvedTargetPath.value,
        ...(mode.value === "create" && newTitle.value.trim() ? {title: newTitle.value.trim()} : {}),
        content: editableContent.value,
        ...(mode.value === "create" && asContentFolder.value ? {asContentFolder: true} : {}),
    });
}
</script>

<template>
    <Dialog
        :open="props.open"
        size="md"
        :title="text('writer.applyChapterTitle')"
        show-footer
        show-cancel
        :busy="props.busy"
        :status="props.error ?? undefined"
        confirm-label="写入作品"
        @update:open="(v) => emit('update:open', v)"
        @confirm="handleConfirm"
    >
        <div class="agy-apply">
            <SegmentedControl
                v-model="mode"
                :options="modeOptions"
                size="sm"
            />

            <Banner
                v-if="mode === 'overwrite'"
                tone="warning"
                message="覆盖模式将替换目标章节的全部正文内容，请确认目标文件无误。"
            />

            <template v-if="mode === 'create'">
                <div class="agy-apply__field">
                    <label class="agy-apply__label">所在目录</label>
                    <SearchSelect
                        v-model="parentDir"
                        :options="dirOptions"
                        size="sm"
                        placeholder="选择目标目录（默认作品根目录）"
                        empty-text="无匹配目录"
                    />
                </div>

                <div class="agy-apply__row">
                    <div class="agy-apply__field">
                        <label class="agy-apply__label">文件名 / 路径</label>
                        <Input
                            v-model="newFileName"
                            size="sm"
                            placeholder="例如：第03章.md"
                        />
                    </div>
                    <div class="agy-apply__field">
                        <label class="agy-apply__label">目录显示标题（可选）</label>
                        <Input
                            v-model="newTitle"
                            size="sm"
                            placeholder="留空则使用文件名"
                        />
                    </div>
                </div>

                <Checkbox
                    v-model="asContentFolder"
                    label="建为内容文件夹（可包含子场景与独立目录清单）"
                />
            </template>

            <template v-else>
                <div class="agy-apply__field">
                    <label class="agy-apply__label">目标章节</label>
                    <SearchSelect
                        v-model="existingFilePath"
                        :options="fileOptions"
                        size="sm"
                        placeholder="搜索并选择已有章节…"
                        empty-text="当前作品暂无可选文本文件"
                    />
                </div>
            </template>

            <div class="agy-apply__field">
                <div class="agy-apply__label-row">
                    <label class="agy-apply__label">待写入正文（可微调）</label>
                    <span class="agy-apply__meta">约 {{ charCount }} 字 · 目标：{{ resolvedTargetPath || '-' }}</span>
                </div>
                <Textarea
                    v-model="editableContent"
                    :rows="8"
                    :max-rows="14"
                    autosize
                />
            </div>
        </div>
    </Dialog>
</template>

<style scoped>
.agy-apply {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
}

.agy-apply__row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
}

.agy-apply__field {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
}

.agy-apply__label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
}

.agy-apply__label {
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--text-secondary);
}

.agy-apply__meta {
    font-size: var(--text-2xs);
    font-family: var(--font-mono);
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
