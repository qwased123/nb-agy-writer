import {randomUUID} from "node:crypto";

import type {WorldBridgeClient, WorldCallResult, WorldFailure} from "./world-bridge";

export interface McpToolAnnotations {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
}

export interface McpToolDef {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
    readonly annotations?: McpToolAnnotations;
}

export interface McpToolCallResult {
    readonly content: Array<{readonly type: "text"; readonly text: string}>;
    readonly isError?: boolean;
}

interface ChapterItem {
    readonly id: string;
    readonly index: number;
    readonly title: string | null;
}

interface FieldDecl {
    readonly id: string;
    readonly label: string;
    readonly kind: string;
    readonly precision?: string;
    readonly options?: ReadonlyArray<string>;
    readonly min?: number;
    readonly max?: number;
    readonly unit?: string;
    readonly targets?: ReadonlyArray<string>;
    readonly keyedBy?: string;
    readonly item?: ReadonlyArray<FieldDecl>;
}

interface ComponentDecl {
    readonly id: string;
    readonly label: string;
    readonly namespace: string;
    readonly fields?: ReadonlyArray<FieldDecl>;
    readonly instanceFields?: boolean;
}

interface EntryView {
    readonly name: string;
    readonly summary: string;
    readonly aliases: ReadonlyArray<string>;
    readonly deleted?: boolean;
    readonly appeared?: boolean;
    readonly namespaces: Record<
        string,
        {
            readonly readOnly?: boolean;
            readonly fields: Record<string, {readonly value: unknown; readonly incomplete?: boolean}>;
        }
    >;
    readonly upcoming?: ReadonlyArray<{readonly namespace: string}>;
    readonly removedComponents?: ReadonlyArray<{readonly type: string}>;
}

type ReadPosition =
    | {readonly kind: "initial"}
    | {readonly kind: "chapter"; readonly chapter: string; readonly edge: "start" | "end"; readonly line?: string};

interface CanonContext {
    readonly bridge: WorldBridgeClient;
    readonly chapters: ReadonlyArray<ChapterItem>;
    readonly components: ReadonlyArray<ComponentDecl>;
    readonly position: ReadPosition;
}

const AT_SCHEMA = {
    description:
        '读取或写入位置。"initial" 表示初值；{chapter, edge} 表示某一章的开头（start）或末尾（end，缺省），chapter 写章 id 或从 1 数的序号。不给时为最后一章末尾。',
    anyOf: [
        {type: "string", enum: ["initial"]},
        {
            type: "object",
            properties: {
                chapter: {type: ["string", "integer"]},
                edge: {type: "string", enum: ["start", "end"]},
            },
            required: ["chapter"],
            additionalProperties: false,
        },
    ],
};

export const NB_CANON_TOOLS: ReadonlyArray<McpToolDef> = [
    {
        name: "nb_canon_schema",
        description:
            "列出 NeuroBook 世界引擎（设定与剧情面板）中已注册的全部设定组（如人物、面板、知识点、知情、伏笔、目标、态度等）及其字段定义、枚举选项、引用目标，以及当前作品的章节列表与世界线。首次创建设定或剧情条目前建议先调用此工具。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "nb_canon_lookup",
        description:
            "按名字或别名查询设定/剧情条目，给出 id、种类、启用的设定组、简介与当前版本。写入已有条目前先用它查清 id 与 version；没找到时会列出名字相近的条目。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                names: {
                    type: "array",
                    items: {type: "string"},
                    minItems: 1,
                    maxItems: 20,
                    description: "要查询的条目名称或别名列表（最多 20 个）",
                },
                at: AT_SCHEMA,
            },
            required: ["names"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_canon_tree",
        description:
            "查看设定/剧情条目树的一层：id、名字、种类、有没有子条目。parent 写条目的 id 或名字，不给为最上层；cursor 续读下一页。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                parent: {type: "string", description: "父条目 id 或名字，留空列顶层"},
                limit: {type: "integer", minimum: 1, maximum: 50, description: "每页条目数，默认 30"},
                cursor: {type: "string", description: "分页游标"},
                at: AT_SCHEMA,
            },
            additionalProperties: false,
        },
    },
    {
        name: "nb_canon_read",
        description: [
            "读一个设定或剧情条目的详细信息。第一行给出位置与版本（写入时把版本原样带给 nb_canon_write 的 version）。",
            'show 缺省 ["fields"]：每个设定组的字段、值、种类与可选值；"text"：主文字块（带块 id）；"origins"：field 这个字段的值是怎么来的；"history"：最近的修订记录。',
            "field 写“设定组.字段”，只读这一个字段（列表读全）。",
        ].join("\n"),
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                entry: {type: "string", description: "条目 id 或名字"},
                at: AT_SCHEMA,
                mode: {type: "string", enum: ["actual", "planned"], description: "actual（已写）或 planned（计划）"},
                show: {
                    type: "array",
                    items: {type: "string", enum: ["fields", "text", "origins", "history"]},
                    description: '默认 ["fields"]',
                },
                field: {type: "string", description: "只读某个字段，格式为“设定组.字段”"},
                cursor: {type: "string", description: "origins 分页游标"},
            },
            required: ["entry"],
            additionalProperties: false,
        },
    },
    {
        name: "nb_canon_write",
        description: [
            "规范写入 NeuroBook 设定面板（World Engine）与剧情面板（伏笔/知识点/知情/目标/态度及按章剧情变化）：一次调用生成一条可审计、作者可撤销的修订，全部生效或整批不生效。",
            "version：nb_canon_read 或 nb_canon_lookup 第一行的版本，原样带回；若写前世界已变化会被拒绝（stale-read），重读再写。只新建条目时可不给。",
            'intent："setting"（缺省）为改设定；"story" 为在 at 指定章节记一条剧情变化（某章发生了什么，此时必须给出章节位置 at）。',
            'entry 写条目 id、名字，或同一批 create 的 "$代号"。field 写“设定组.字段”或“设定组.字段[元素].子字段”；设定组、字段、元素写 id 或中文名均可。名字/简介用 field "名字"/"简介"。',
            'op 支持：create（name、kind，可选 key、parent、folder、summary、aliases、components、fields {"设定组.字段": 值}、text）；set（entry、field、value）；replace（entry、field、find、with）；add（entry、field、delta，仅 story）；note（entry、field、text，仅 story）；listAdd（entry、field、value，以条目为键的列表另写 target）；listRemove（entry、field 写到元素）；aliases（entry、add、remove）；addBlock（entry、text、after）；removeBlock（entry、block）；addComponent/removeComponent（entry、component）；move（entry、parent、after、folder、kind）；delete/restore（entry）。',
            "剧情面板条目示例：create kind='伏笔' + components=['伏笔']；kind='知识点' + components=['知识点']；kind='目标' + components=['目标']；给人物添加 components=['人物','知情','态度']（先用 nb_canon_schema 确认所有设定组和字段）。",
            "还原某次修订：不写 edits，写 revert: {revision, withDependents}。",
        ].join("\n"),
        annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false},
        inputSchema: {
            type: "object",
            properties: {
                version: {type: "string", description: "从 nb_canon_read/nb_canon_lookup 获取的版本戳"},
                title: {type: "string", maxLength: 60, description: "本次修订标题（将显示在改动记录中）"},
                why: {type: "string", description: "可选：修改原因说明"},
                intent: {type: "string", enum: ["setting", "story"], description: "setting 改设定（默认）；story 记按章剧情变化"},
                at: AT_SCHEMA,
                edits: {
                    type: "array",
                    minItems: 1,
                    maxItems: 30,
                    items: {
                        type: "object",
                        properties: {op: {type: "string"}},
                        required: ["op"],
                        additionalProperties: true,
                    },
                    description: "本次批量修改操作列表（1-30 项）",
                },
                revert: {
                    type: "object",
                    properties: {
                        revision: {type: "string"},
                        withDependents: {type: "boolean"},
                    },
                    required: ["revision"],
                    additionalProperties: false,
                    description: "撤销指定修订（与 edits 二选一）",
                },
            },
            required: ["title"],
            additionalProperties: false,
        },
    },
];

export const NB_PLOT_TOOLS: ReadonlyArray<McpToolDef> = [
    {
        name: "nb_plot_query",
        description:
            "查询 NeuroBook 剧情面板（Plot）聚合信息：伏笔台账（ledger）、目标追踪（goals）、人物知情状态（knowing）、人物经历时间线（experience）、写前检查提示（beforeWriting）、章节待决事项（decisionsFor）、目标冲突（conflicts）、剧情变更记录（changes）。人物、知识点、目标与章节均支持传名字/序号自动解析。",
        annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true},
        inputSchema: {
            type: "object",
            properties: {
                kind: {
                    type: "string",
                    enum: [
                        "ledger",
                        "goals",
                        "knowing",
                        "experience",
                        "beforeWriting",
                        "decisionsFor",
                        "conflicts",
                        "changes",
                    ],
                    description: "查询类型",
                },
                person: {type: "string", description: "knowing / experience 时必填：人物条目 id 或名字"},
                point: {type: "string", description: "knowing 时可选：知识点条目 id 或名字"},
                holder: {type: "string", description: "goals 时可选：目标持有者 id 或名字"},
                goal: {type: "string", description: "conflicts 时必填：目标条目 id 或名字"},
                entry: {type: "string", description: "changes 时可选：按条目 id 或名字过滤"},
                chapter: {type: ["string", "integer"], description: "beforeWriting / decisionsFor 时必填、changes 时可选：章 id 或从 1 数的序号"},
                at: AT_SCHEMA,
                mode: {type: "string", enum: ["actual", "planned"], description: "actual（已写）或 planned（计划）"},
                stage: {
                    type: "string",
                    enum: ["unplanted", "planted", "echoing", "partial", "paidOff"],
                    description: "ledger 时可选：伏笔阶段过滤",
                },
                importance: {type: "string", description: "ledger 时可选：重要程度（main/side/minor）"},
                status: {type: "string", description: "goals（active/blocked/achieved/abandoned）或 changes（active/held/undone）状态过滤"},
                changeKind: {type: "string", enum: ["written", "plan"], description: "changes 时可选：written 或 plan"},
                limit: {type: "integer", minimum: 1, maximum: 200, description: "分页条数"},
                cursor: {type: "string", description: "分页游标"},
            },
            required: ["kind"],
            additionalProperties: false,
        },
    },
];

export const NB_WORLD_TOOL_NAMES = new Set([
    ...NB_CANON_TOOLS.map((t) => t.name),
    ...NB_PLOT_TOOLS.map((t) => t.name),
]);

const STAMP_INPUT_LENGTH = 12;
const VALUE_LIMIT = 300;
const LIST_ROWS = 20;
const ENTRY_ID_RE = /^e\d+$/u;

const PROBLEM_HINTS: Record<string, string> = {
    "element-from-change": '这一项是某章的剧情变更添加或改过的，不能按“改设定”修改或移除；请改用 intent: "story"',
    "created-in-batch": "这一批新建的条目，初值要写在建它的那一项里",
    "duplicate-address": "同一批里两项改了同一处，请合并为一项",
    "op-not-in-intent": 'add、note 只能在 intent: "story" 里使用',
    "order-exhausted": "两个兄弟之间放不下了，请先挪开其他兄弟条目",
    "replace-not-found": "要替换的文字在当前值里没找到",
    "replace-not-unique": "要替换的文字出现了不止一次，请给更长且唯一的一段",
    "type-mismatch": "值的类型不对",
    "constraint-violated": "超出了字段的范围约束",
    "ref-invalid": "引用的条目不存在、已删除或种类不对",
    "unknown-field": "没有这个字段",
};

function okText(text: string): McpToolCallResult {
    return {content: [{type: "text", text}]};
}

function errText(text: string): McpToolCallResult {
    return {content: [{type: "text", text}], isError: true};
}

function clip(text: string, limit: number, more: string): string {
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}\n……（已截断，共 ${String(text.length)} 字；${more}）`;
}

function displayText(value: unknown): string {
    if (value === null || value === undefined) return "未知";
    if (typeof value === "number") return value.toLocaleString("en-US", {maximumFractionDigits: 4});
    if (typeof value === "boolean") return value ? "是" : "否";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
        return value
            .map((item) =>
                item && typeof item === "object" && "label" in item
                    ? String((item as {label?: unknown}).label ?? "")
                    : String(item ?? ""),
            )
            .join("、");
    }
    if (typeof value === "object" && "说明" in value) {
        return String((value as {说明?: unknown}).说明 ?? "");
    }
    return JSON.stringify(value);
}

function valueText(value: unknown): string {
    if (value === null || value === undefined) return "未知";
    const text = displayText(value);
    return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}……（截断）` : text;
}

function stampText(version: number, inputDigest: string): string {
    return `${String(version)}·${inputDigest.slice(0, STAMP_INPUT_LENGTH)}`;
}

function parseStamp(text: string): {readonly version: number; readonly input: string | null} | null {
    const match = /^\s*(\d+)(?:\s*[\u00B7.:]\s*([0-9a-f]{4,}))?\s*$/u.exec(text);
    if (match === null) return null;
    return {version: Number(match[1]), input: match[2] ?? null};
}

function positionText(position: ReadPosition, chapter?: ChapterItem): string {
    if (position.kind === "initial") return "初值";
    const label =
        chapter === undefined
            ? position.chapter
            : `第 ${String(chapter.index)} 章${chapter.title === null ? "" : `「${chapter.title}」`}（${position.chapter}）`;
    const line = position.line === undefined || position.line === "main" ? "" : `，线 ${position.line}`;
    return `${label}${position.edge === "start" ? "开头" : "末尾"}${line}`;
}

function head(ctx: CanonContext, version: number, inputDigest: string): string {
    const chapter =
        ctx.position.kind === "chapter"
            ? ctx.chapters.find((item) => item.id === (ctx.position as {chapter: string}).chapter)
            : undefined;
    return `位置：${positionText(ctx.position, chapter)}｜版本：${stampText(version, inputDigest)}`;
}

function problemAt(path?: string, op?: number): string {
    const index = op ?? (path === undefined ? undefined : /^ops\[(\d+)\]$/u.exec(path)?.[1]);
    return index === undefined ? "" : `第 ${String(Number(index) + 1)} 项 `;
}

function failureText(failure: WorldFailure): string {
    const at = typeof failure.op === "number" ? `第 ${String(failure.op + 1)} 项：` : "";
    switch (failure.code) {
        case "stale-read": {
            const revisions = failure.revisions ?? [];
            const between =
                revisions.length === 0
                    ? ""
                    : `之间的修订：${revisions
                          .slice(0, 5)
                          .map(
                              (rev) =>
                                  `“${rev.title}”（${rev.by.kind === "author" ? "作者" : rev.by.kind === "agent" ? "Agent" : rev.by.kind}）`,
                          )
                          .join("、")}。`;
            return `stale-read：你读过之后世界变了${failure.inputChanged === true ? "（读取的输入变了）" : ""}。${between}请用 nb_canon_read 重读，再带新的 version 写入。`;
        }
        case "version-conflict":
            return "version-conflict：要改的条目在你读过之后被改过。请用 nb_canon_read 重读再写。";
        case "value-conflict":
            return `${at}value-conflict：读到的值已经不是现在的值（现在是 ${valueText(failure.current)}）。请重读再写。`;
        case "accumulated-value":
            return `${at}accumulated-value：这个值是几笔累出来的，或是有事件的语义档，不能按“改设定”直接改。请改用 intent: "story" 记一笔（op: "add" 或 "note"），或用 nb_canon_read 的 show: ["origins"] 找到那一笔再改。`;
        case "incomplete-field":
            return `${at}incomplete-field：这个字段在这个位置不完整，不能按“改设定”改。请改用 intent: "story" 赋一个值。`;
        case "field-unavailable":
            return `${at}field-unavailable：这个字段在这个位置不可用（设定组未启用、已移除、只读或类型不存在）。请先 addComponent 或换一个位置。`;
        case "intent-not-allowed":
            return 'intent-not-allowed：初值上不能记剧情变化。请给 at 指定一个章节，或改用 intent: "setting"。';
        case "result-mismatch":
            return `${at}result-mismatch：写进去以后读到的不是你要的值（读到 ${valueText(failure.got)}）。请查看该字段的来历后再改。`;
        case "validation-failed": {
            const problems = (failure.problems ?? []).slice(0, 5);
            return `validation-failed：${problems
                .map((p) => `${problemAt(p.path, p.op)}${p.code}（${PROBLEM_HINTS[p.code] ?? p.message}）`)
                .join("；")}`;
        }
        case "busy":
            return "busy：有人正在独占写入。请稍后再试，不要重复发送。";
        case "world-read-only":
        case "write-unknown":
            return `${failure.code}：世界现在只读，请告知作者。`;
        default:
            return `${failure.code}：${typeof failure.detail === "string" && failure.detail ? failure.detail : "操作未成功"}`;
    }
}

function kindText(field: FieldDecl): string {
    const parts: string[] = [];
    switch (field.kind) {
        case "number":
            parts.push(field.precision === "semantic" ? "数（语义档：改起点或记一句）" : "数");
            if (field.min !== undefined) parts.push(`最小 ${String(field.min)}`);
            if (field.max !== undefined) parts.push(`最大 ${String(field.max)}`);
            if (field.unit !== undefined) parts.push(`单位 ${field.unit}`);
            break;
        case "text":
            parts.push(field.precision === "semantic" ? "文字（语义档：改起点或记一句）" : "文字");
            break;
        case "enum":
            parts.push(`选项：${(field.options ?? []).join("、")}`);
            break;
        case "boolean":
            parts.push("是否");
            break;
        case "ref":
            parts.push(`引用${field.targets === undefined ? "" : `（可指向：${field.targets.join("、")}）`}`);
            break;
        case "list":
            parts.push(
                field.keyedBy === "ref"
                    ? `以条目为键的列表${field.targets === undefined ? "" : `（键可指向：${field.targets.join("、")}）`}`
                    : "列表（元素要有名字 label）",
            );
            if (field.item !== undefined && field.item.length > 0) {
                parts.push(
                    `元素的字段：${field.item
                        .map((item) => (item.label === item.id ? item.id : `${item.label}（${item.id}）`))
                        .join("、")}`,
                );
            }
            break;
        case "image":
            parts.push("图片 {图片: 作品内路径, 说明}");
            break;
        default:
            parts.push(field.kind);
    }
    return parts.join("；");
}

function fieldsText(
    view: EntryView,
    declarations: Record<string, ReadonlyArray<FieldDecl>>,
    components: ReadonlyArray<ComponentDecl>,
    onlyField?: string,
): string {
    const lines: string[] = [];
    for (const [namespace, data] of Object.entries(view.namespaces)) {
        const type = components.find((candidate) => candidate.namespace === namespace);
        const fields = declarations[namespace] ?? [];
        lines.push(`【${type?.label ?? namespace}】（设定组 ${namespace}${data.readOnly ? "，只读" : ""}）`);
        for (const decl of fields) {
            const path = `${namespace}.${decl.id}`;
            if (onlyField !== undefined && onlyField !== path) continue;
            const state = data.fields[decl.id];
            const name = decl.label === decl.id ? decl.id : `${decl.label}（${decl.id}）`;
            if (decl.kind === "list") {
                const items = Array.isArray(state?.value) ? (state.value as Array<Record<string, unknown>>) : [];
                lines.push(`- ${name}｜${kindText(decl)}｜${String(items.length)} 项`);
                const limit = onlyField === undefined ? LIST_ROWS : Number.POSITIVE_INFINITY;
                for (const item of items.slice(0, limit)) {
                    const subs = (decl.item ?? []).map((sub) => `${sub.label}=${valueText(item[sub.id])}`).join("，");
                    lines.push(
                        `  - [${String(item.id)}] ${typeof item.label === "string" ? item.label : ""}${subs === "" ? "" : `｜${subs}`}`,
                    );
                }
                if (items.length > limit) {
                    lines.push(`  - 还有 ${String(items.length - limit)} 项（用 field: "${path}" 读全）`);
                }
                continue;
            }
            const incomplete = state?.incomplete ? "（不完整）" : "";
            lines.push(`- ${name} = ${valueText(state?.value)}${incomplete}｜${kindText(decl)}`);
        }
    }
    if (view.upcoming && view.upcoming.length > 0) {
        lines.push(`以后才启用的设定组：${view.upcoming.map((item) => item.namespace).join("、")}`);
    }
    if (view.removedComponents && view.removedComponents.length > 0) {
        lines.push(
            `去掉过的设定组（可以再加回来）：${view.removedComponents
                .map((item) => components.find((c) => c.id === item.type)?.label ?? item.type)
                .join("、")}`,
        );
    }
    return lines.join("\n");
}

function impactText(impact: {
    readonly values: ReadonlyArray<{readonly at: {readonly entry: string; readonly path: string}; readonly before: unknown; readonly after: unknown}>;
    readonly broken: ReadonlyArray<unknown>;
    readonly pendingAdded: ReadonlyArray<unknown>;
    readonly pendingResolved: ReadonlyArray<unknown>;
}): string {
    const lines = impact.values
        .slice(0, 20)
        .map((v) => `- ${v.at.entry} ${v.at.path}：${valueText(v.before)} → ${valueText(v.after)}`);
    if (impact.values.length > 20) lines.push(`- 另有 ${String(impact.values.length - 20)} 处`);
    if (impact.broken.length > 0) {
        lines.push(`- 这次让后面 ${String(impact.broken.length)} 条剧情变更套不上（进了待处理）`);
    }
    if (impact.pendingAdded.length > 0) lines.push(`- 新出现 ${String(impact.pendingAdded.length)} 项待处理`);
    if (impact.pendingResolved.length > 0) lines.push(`- 消掉 ${String(impact.pendingResolved.length)} 项待处理`);
    return lines.join("\n");
}

function uniqueNamed<T>(
    items: ReadonlyArray<T>,
    given: string,
    idOf: (item: T) => string,
    labelOf: (item: T) => string | undefined,
): T | {readonly problem: "none" | "many"; readonly candidates: string[]} {
    const byId = items.find((item) => idOf(item) === given);
    if (byId !== undefined) return byId;
    const byLabel = items.filter((item) => labelOf(item) === given);
    if (byLabel.length === 1) return byLabel[0];
    return {problem: byLabel.length === 0 ? "none" : "many", candidates: byLabel.map(idOf)};
}

function componentNamed(
    components: ReadonlyArray<ComponentDecl>,
    given: string,
): ComponentDecl | {readonly problem: string} {
    const byKey = components.find((type) => type.id === given || type.namespace === given);
    if (byKey !== undefined) return byKey;
    const found = uniqueNamed(components, given, (t) => t.id, (t) => t.label);
    if (!("problem" in found)) return found;
    return {
        problem:
            found.problem === "none"
                ? `没有设定组“${given}”；可用：${components.map((t) => `${t.label}（${t.namespace}）`).join("、")}。`
                : `“${given}”对应多个设定组：${components
                      .filter((t) => t.label === given)
                      .map((t) => `${t.id}（${t.namespace}）`)
                      .join("、")}，请写类型 id 或命名空间。`,
    };
}

function resolveField(
    given: string,
    view: EntryView,
    declarations: Record<string, ReadonlyArray<FieldDecl>>,
    components: ReadonlyArray<ComponentDecl>,
): {readonly path: string; readonly field?: FieldDecl; readonly item?: FieldDecl} | {readonly problem: string} {
    if (given === "名字" || given === "entry.name") return {path: "entry.name"};
    if (given === "简介" || given === "entry.summary") return {path: "entry.summary"};
    if (given === "别名" || given === "entry.aliases") return {path: "entry.aliases"};
    if (/^text\[[^\]]+\]$/u.test(given)) return {path: given};

    const match = /^([^.[\]]+)\.([^.[\]]+)(?:\[([^\]]+)\](?:\.([^.[\]]+))?)?$/u.exec(given.trim());
    if (match === null) {
        return {problem: `field 写“设定组.字段”或“设定组.字段[元素].子字段”，不是“${given}”。`};
    }
    const [, group, name, element, sub] = match;
    const present = components.filter((type) => declarations[type.namespace] !== undefined);
    const groups =
        Object.keys(declarations)
            .map((key) => `${components.find((t) => t.namespace === key)?.label ?? key}（${key}）`)
            .join("、") || "无";
    const named =
        declarations[group] !== undefined
            ? group
            : uniqueNamed(present, group, (t) => t.namespace, (t) => t.label);
    if (typeof named !== "string" && "problem" in named) {
        return {
            problem:
                named.problem === "none"
                    ? `条目上没有设定组“${group}”；当前有：${groups}。请先 addComponent。`
                    : `“${group}”对应多个设定组：${named.candidates.join("、")}，请写命名空间。`,
        };
    }
    const namespace = typeof named === "string" ? named : named.namespace;
    const fields = declarations[namespace] ?? [];
    const field = uniqueNamed(fields, name, (c) => c.id, (c) => c.label);
    if ("problem" in field) {
        return {
            problem:
                field.problem === "none"
                    ? `设定组 ${namespace} 里没有字段“${name}”；有：${fields.map((c) => c.label).join("、")}。`
                    : `“${name}”对应多个字段：${field.candidates.join("、")}，请写字段 id。`,
        };
    }
    if (element === undefined) return {path: `${namespace}.${field.id}`, field};
    const value = view.namespaces[namespace]?.fields[field.id]?.value;
    const items = Array.isArray(value) ? (value as Array<{readonly id: unknown; readonly label?: unknown}>) : [];
    const item = uniqueNamed(
        items,
        element,
        (c) => String(c.id),
        (c) => (typeof c.label === "string" ? c.label : undefined),
    );
    if ("problem" in item) {
        return {
            problem:
                item.problem === "none"
                    ? `列表 ${namespace}.${field.id} 里没有元素“${element}”。`
                    : `列表 ${namespace}.${field.id} 里有多项叫“${element}”：${item.candidates.join("、")}，请写元素 id。`,
        };
    }
    if (sub === undefined) return {path: `${namespace}.${field.id}[${String(item.id)}]`, field};
    const subField = uniqueNamed(field.item ?? [], sub, (c) => c.id, (c) => c.label);
    if ("problem" in subField) {
        return {
            problem:
                subField.problem === "none"
                    ? `元素没有子字段“${sub}”；有：${(field.item ?? []).map((c) => c.label).join("、")}。`
                    : `“${sub}”对应多个子字段：${subField.candidates.join("、")}，请写子字段 id。`,
        };
    }
    return {path: `${namespace}.${field.id}[${String(item.id)}].${subField.id}`, field, item: subField};
}

function resolveChapterId(chapters: ReadonlyArray<ChapterItem>, chapter: unknown): string | {readonly problem: string} {
    const found =
        typeof chapter === "number"
            ? chapters[chapter - 1]
            : chapters.find((item) => item.id === chapter) ??
              (typeof chapter === "string" && /^\d+$/u.test(chapter) ? chapters[Number(chapter) - 1] : undefined);
    if (found === undefined) {
        return {
            problem: `没有这一章：${String(chapter)}。章写 id 或从 1 数的序号，共 ${String(chapters.length)} 章。`,
        };
    }
    return found.id;
}

function resolvePosition(at: unknown, chapters: ReadonlyArray<ChapterItem>): ReadPosition | {readonly problem: string} {
    if (at === undefined || at === null) {
        const last = chapters.at(-1);
        return last === undefined ? {kind: "initial"} : {kind: "chapter", chapter: last.id, edge: "end"};
    }
    if (at === "initial") return {kind: "initial"};
    if (typeof at === "object") {
        const rec = at as {chapter?: unknown; edge?: unknown};
        const ch = resolveChapterId(chapters, rec.chapter);
        if (typeof ch !== "string") return ch;
        return {kind: "chapter", chapter: ch, edge: rec.edge === "start" ? "start" : "end"};
    }
    return {problem: 'at 写 "initial" 或 {chapter, edge}。'};
}

async function loadCanonContext(bridge: WorldBridgeClient, at: unknown): Promise<CanonContext | McpToolCallResult> {
    const [chaptersRes, componentsRes] = await Promise.all([
        bridge.canonCall<{readonly items: ReadonlyArray<ChapterItem>}>("chapters", {}),
        bridge.canonCall<{readonly items: ReadonlyArray<ComponentDecl>}>("components", {}),
    ]);
    if (!chaptersRes.ok) return errText(failureText(chaptersRes.failure));
    if (!componentsRes.ok) return errText(failureText(componentsRes.failure));

    const chapters = chaptersRes.value?.items ?? [];
    const components = componentsRes.value?.items ?? [];
    const pos = resolvePosition(at, chapters);
    if ("problem" in pos) return errText(pos.problem);

    return {bridge, chapters, components, position: pos};
}

interface FindEntryRow {
    readonly id: string;
    readonly name: string;
    readonly kind: string;
    readonly matchedAlias?: string;
    readonly appeared?: boolean;
}

function candidateText(item: FindEntryRow): string {
    return `${item.id} ${item.name}（${item.kind}${item.matchedAlias === undefined ? "" : `，别名 ${item.matchedAlias}`}${item.appeared === false ? "，还没出场" : ""}）`;
}

async function resolveEntry(
    ctx: CanonContext,
    given: string,
    keys: Map<string, string>,
): Promise<{readonly id: string} | {readonly problem: string}> {
    if (given.startsWith("$")) {
        const tmp = keys.get(given.slice(1));
        return tmp === undefined
            ? {problem: `没有代号 ${given}：代号由同一批前面的 create 用 key 起`}
            : {id: tmp};
    }
    if (ENTRY_ID_RE.test(given)) {
        const entryRes = await ctx.bridge.canonCall<{readonly view: EntryView | null}>("entry", {
            id: given,
            position: ctx.position,
            mode: "actual",
        });
        if (entryRes.ok && entryRes.value?.view !== null) return {id: given};
    }
    const found = await ctx.bridge.canonCall<{
        readonly items: ReadonlyArray<FindEntryRow>;
        readonly version: number;
        readonly inputDigest?: string;
    }>("findEntries", {
        query: given,
        position: ctx.position,
        limit: 10,
    });
    if (!found.ok) return {problem: failureText(found.failure)};
    const items = found.value?.items ?? [];
    const exact = items.filter((item) => item.name === given || item.matchedAlias === given);
    if (exact.length === 1) return {id: exact[0].id};
    if (exact.length > 1) {
        return {problem: `“${given}”对应多个条目：${exact.map(candidateText).join("；")}。请写 id。`};
    }
    return {
        problem: `没有叫“${given}”的条目${items.length === 0 ? "" : `；名字相近的：${items.slice(0, 3).map(candidateText).join("；")}`}。`,
    };
}

async function readEntry(
    ctx: CanonContext,
    id: string,
): Promise<{readonly view: EntryView; readonly declarations: Record<string, ReadonlyArray<FieldDecl>>} | {readonly problem: string}> {
    const res = await ctx.bridge.canonCall<{
        readonly view: EntryView | null;
        readonly declarations?: Record<string, ReadonlyArray<FieldDecl>>;
    }>("entry", {id, position: ctx.position, mode: "actual"});
    if (!res.ok) return {problem: failureText(res.failure)};
    if (!res.value?.view || res.value.view.deleted) return {problem: `条目 ${id} 不存在或已删除。`};
    return {view: res.value.view, declarations: res.value.declarations ?? {}};
}

async function resolveValue(
    ctx: CanonContext,
    decl: FieldDecl | undefined,
    value: unknown,
    keys: Map<string, string>,
): Promise<{readonly value: unknown} | {readonly problem: string}> {
    if (decl === undefined || value === null) return {value};
    switch (decl.kind) {
        case "enum":
            if (typeof value === "string" && decl.options !== undefined && !decl.options.includes(value)) {
                return {problem: `“${decl.label}”只能取：${decl.options.join("、")}。`};
            }
            return {value};
        case "number":
            if (decl.precision !== "semantic" && typeof value !== "number") {
                return {problem: `“${decl.label}”必须是数字。`};
            }
            if (typeof value === "number" && typeof decl.min === "number" && value < decl.min) {
                return {problem: `“${decl.label}”最小是 ${String(decl.min)}。`};
            }
            if (typeof value === "number" && typeof decl.max === "number" && value > decl.max) {
                return {problem: `“${decl.label}”最大是 ${String(decl.max)}。`};
            }
            return {value};
        case "ref": {
            if (typeof value === "object" && value !== null && "ref" in value) return {value};
            if (typeof value !== "string") {
                return {problem: `“${decl.label}”是引用字段，值请写条目名字或 id。`};
            }
            const resolved = await resolveEntry(ctx, value, keys);
            return "id" in resolved ? {value: {ref: resolved.id}} : resolved;
        }
        default:
            return {value};
    }
}

async function translateEdit(
    ctx: CanonContext,
    edit: Record<string, unknown>,
    index: number,
    keys: Map<string, string>,
): Promise<{readonly op: Record<string, unknown>} | {readonly problem: string}> {
    const opName = typeof edit.op === "string" ? edit.op : "";
    const atErr = (problem: string) => ({problem: `第 ${String(index + 1)} 项（${opName}）：${problem}`});

    if (opName === "create") {
        if (typeof edit.name !== "string" || !edit.name.trim() || typeof edit.kind !== "string" || !edit.kind.trim()) {
            return atErr("create 必须填写 name 与 kind。");
        }
        const key = typeof edit.key === "string" && edit.key.trim() ? edit.key.trim() : `#${String(index + 1)}`;
        if (keys.has(key)) {
            return atErr(`代号“${key}”在这一批里前面已经用过；每个新条目的 key 不能重复。`);
        }
        const tmp = `tmp:${key}`;
        keys.set(key, tmp);

        let parent: string | null = null;
        if (typeof edit.parent === "string" && edit.parent.trim()) {
            const resolved = await resolveEntry(ctx, edit.parent.trim(), keys);
            if ("problem" in resolved) return atErr(resolved.problem);
            parent = resolved.id;
        }

        const components: Array<{type: string; fields?: Record<string, unknown>}> = [];
        for (const name of Array.isArray(edit.components) ? edit.components : []) {
            const type = componentNamed(ctx.components, String(name));
            if ("problem" in type) return atErr(type.problem);
            if (components.some((c) => c.type === type.id)) {
                return atErr(`设定组“${String(name)}”列了两次。`);
            }
            components.push({type: type.id});
        }

        const rawFields =
            edit.fields && typeof edit.fields === "object" && !Array.isArray(edit.fields)
                ? (edit.fields as Record<string, unknown>)
                : {};
        for (const [path, value] of Object.entries(rawFields)) {
            const [group = "", fieldName = ""] = path.split(".");
            const type = componentNamed(ctx.components, group);
            if ("problem" in type) return atErr(`初值的字段“${path}”：${type.problem}`);
            const field = uniqueNamed(type.fields ?? [], fieldName, (c) => c.id, (c) => c.label);
            if ("problem" in field) {
                return atErr(
                    `初值的字段“${path}”：${
                        field.problem === "none"
                            ? `设定组 ${type.namespace} 里没有字段“${fieldName}”；有：${(type.fields ?? []).map((c) => c.label).join("、")}。`
                            : `“${fieldName}”对应多个字段：${field.candidates.join("、")}，请写字段 id。`
                    }`,
                );
            }
            const checked = await resolveValue(ctx, field, value, keys);
            if ("problem" in checked) return atErr(checked.problem);
            let target = components.find((c) => c.type === type.id);
            if (target === undefined) {
                target = {type: type.id};
                components.push(target);
            }
            target.fields = {...(target.fields ?? {}), [field.id]: checked.value};
        }

        return {
            op: {
                op: "create",
                id: tmp,
                entry: {
                    name: edit.name,
                    kind: edit.kind,
                    parent,
                    ...(typeof edit.folder === "string" ? {folder: edit.folder} : {}),
                    ...(typeof edit.summary === "string" ? {summary: edit.summary} : {}),
                    ...(Array.isArray(edit.aliases) ? {aliases: edit.aliases} : {}),
                    ...(components.length === 0 ? {} : {components}),
                    ...(typeof edit.text === "string" ? {text: [edit.text]} : {}),
                },
            },
        };
    }

    if (typeof edit.entry !== "string" || !edit.entry.trim()) {
        return atErr("必须写 entry。");
    }
    const resolvedEntry = await resolveEntry(ctx, edit.entry.trim(), keys);
    if ("problem" in resolvedEntry) return atErr(resolvedEntry.problem);
    const id = resolvedEntry.id;

    switch (opName) {
        case "delete":
        case "restore":
            return {op: {op: opName, entry: id}};
        case "aliases":
            return {
                op: {
                    op: "aliases",
                    entry: id,
                    ...(Array.isArray(edit.add) ? {add: edit.add} : {}),
                    ...(Array.isArray(edit.remove) ? {remove: edit.remove} : {}),
                },
            };
        case "addBlock":
            if (typeof edit.text !== "string") return atErr("addBlock 要写 text。");
            return {
                op: {
                    op: "addBlock",
                    entry: id,
                    source: edit.text,
                    ...(typeof edit.after === "string" || edit.after === null ? {after: edit.after} : {}),
                },
            };
        case "removeBlock":
            if (typeof edit.block !== "string") {
                return atErr('removeBlock 要写 block（块 id，nb_canon_read 的 show: ["text"] 里方括号中的 id）。');
            }
            return {op: {op: "removeBlock", at: {entry: id, path: `text[${edit.block}]`}}};
        case "addComponent":
        case "removeComponent": {
            const type = componentNamed(ctx.components, String(edit.component ?? ""));
            if ("problem" in type) return atErr(type.problem);
            return {
                op: {
                    op: "component",
                    entry: id,
                    type: type.id,
                    action: opName === "addComponent" ? "add" : "remove",
                },
            };
        }
        case "move": {
            let parent: string | null | undefined;
            if (edit.parent === null) {
                parent = null;
            } else if (typeof edit.parent === "string") {
                const r = await resolveEntry(ctx, edit.parent, keys);
                if ("problem" in r) return atErr(r.problem);
                parent = r.id;
            }
            let after: string | null | undefined;
            if (edit.after === null) {
                after = null;
            } else if (typeof edit.after === "string") {
                const r = await resolveEntry(ctx, edit.after, keys);
                if ("problem" in r) return atErr(r.problem);
                after = r.id;
            }
            return {
                op: {
                    op: "place",
                    entry: id,
                    ...(parent === undefined ? {} : {parent}),
                    ...(after === undefined ? {} : {after}),
                    ...(typeof edit.folder === "string" ? {folder: edit.folder} : {}),
                    ...(typeof edit.kind === "string" ? {kind: edit.kind} : {}),
                },
            };
        }
    }

    if (typeof edit.field !== "string" || !edit.field.trim()) {
        return atErr("必须写 field。");
    }
    if (id.startsWith("tmp:")) {
        return atErr("这一批新建的条目，初值要写在 create 的 fields 里。");
    }
    const read = await readEntry(ctx, id);
    if ("problem" in read) return atErr(read.problem);
    const address = resolveField(edit.field, read.view, read.declarations, ctx.components);
    if ("problem" in address) return atErr(address.problem);
    const target = {entry: id, path: address.path};

    switch (opName) {
        case "set": {
            const decl = address.item ?? (address.path.includes("[") ? undefined : address.field);
            const checked = await resolveValue(ctx, decl, edit.value, keys);
            if ("problem" in checked) return atErr(checked.problem);
            return {op: {op: "set", at: target, value: checked.value}};
        }
        case "replace":
            if (typeof edit.find !== "string" || typeof edit.with !== "string") {
                return atErr("replace 要写 find 与 with。");
            }
            return {op: {op: "replace", at: target, find: edit.find, with: edit.with}};
        case "add":
            if (typeof edit.delta !== "number") return atErr("add 要写 delta（数字）。");
            return {op: {op: "add", at: target, delta: edit.delta}};
        case "note":
            if (typeof edit.text !== "string") return atErr("note 要写 text。");
            return {op: {op: "note", at: target, text: edit.text}};
        case "listAdd": {
            const field = address.field;
            if (field?.kind !== "list" || address.path.includes("[")) {
                return atErr("listAdd 的 field 要写到列表字段本身。");
            }
            const element: Record<string, unknown> = {};
            const rawVal =
                edit.value && typeof edit.value === "object" && !Array.isArray(edit.value)
                    ? (edit.value as Record<string, unknown>)
                    : {};
            for (const [k, v] of Object.entries(rawVal)) {
                if (k === "label" || k === "名字") {
                    element.label = v;
                    continue;
                }
                const sub = (field.item ?? []).find((c) => c.id === k || c.label === k);
                if (sub === undefined) {
                    return atErr(
                        `元素没有字段“${k}”；有：${(field.item ?? []).map((c) => c.label).join("、")}${field.keyedBy === "ref" ? "" : "、label"}。`,
                    );
                }
                const checked = await resolveValue(ctx, sub, v, keys);
                if ("problem" in checked) return atErr(checked.problem);
                element[sub.id] = checked.value;
            }
            if (field.keyedBy === "ref") {
                if (typeof edit.target !== "string") {
                    return atErr("以条目为键的列表要写 target（这一行指向的条目 id 或名字）。");
                }
                const r = await resolveEntry(ctx, edit.target, keys);
                if ("problem" in r) return atErr(r.problem);
                element.id = r.id;
            } else if (typeof element.label !== "string") {
                return atErr("这个列表的元素要有名字：value 里请写 label。");
            }
            return {op: {op: "listAdd", at: target, element}};
        }
        case "listRemove":
            if (!address.path.endsWith("]")) {
                return atErr("listRemove 的 field 要写到元素：设定组.字段[元素]。");
            }
            return {op: {op: "listRemove", at: target}};
        default:
            return atErr(`不认识的 op“${opName}”。`);
    }
}

async function formatWrittenReply(
    bridge: WorldBridgeClient,
    written: {
        readonly revision: string;
        readonly version: number;
        readonly repeated?: boolean;
        readonly laterRecords?: number;
    },
): Promise<McpToolCallResult> {
    const revRes = await bridge.canonCall<{
        readonly revision?: {
            readonly idMap?: Record<string, string>;
            readonly impact?: {
                readonly values: ReadonlyArray<{readonly at: {readonly entry: string; readonly path: string}; readonly before: unknown; readonly after: unknown}>;
                readonly broken: ReadonlyArray<unknown>;
                readonly pendingAdded: ReadonlyArray<unknown>;
                readonly pendingResolved: ReadonlyArray<unknown>;
            };
        };
    }>("revision", {id: written.revision});
    const revision = revRes.ok ? revRes.value?.revision ?? null : null;
    const ids = revision?.idMap ?? {};
    const created = Object.entries(ids).map(([tmp, id]) => {
        const key = tmp.startsWith("tmp:") ? tmp.slice("tmp:".length) : tmp;
        return `${key.startsWith("#") ? `第 ${key.slice(1)} 项` : key} → ${id}`;
    });
    const impact = revision?.impact ? impactText(revision.impact) : "";
    const text = [
        `已写入：修订 ${written.revision}，版本 ${String(written.version)}${written.repeated ? "（同一次调用重发，返回第一次的结果）" : ""}。`,
        created.length === 0 ? "" : `新建：${created.join("；")}`,
        impact === "" ? "" : `带来的变化：\n${impact}`,
        written.laterRecords && written.laterRecords > 0
            ? `后面还有 ${String(written.laterRecords)} 条记录改过同一处，请确认是否也要调整。`
            : "",
    ]
        .filter((line) => line !== "")
        .join("\n");
    return okText(clip(text, 2000, "查看改动记录"));
}

async function executeCanonSchema(bridge: WorldBridgeClient): Promise<McpToolCallResult> {
    const [componentsRes, chaptersRes, linesRes] = await Promise.all([
        bridge.canonCall<{readonly items: ReadonlyArray<ComponentDecl>}>("components", {}),
        bridge.canonCall<{readonly items: ReadonlyArray<ChapterItem>}>("chapters", {}),
        bridge.canonCall<{readonly items?: ReadonlyArray<{readonly id: string; readonly name?: string}>}>("lines", {}),
    ]);
    if (!componentsRes.ok) return errText(failureText(componentsRes.failure));
    if (!chaptersRes.ok) return errText(failureText(chaptersRes.failure));

    const components = componentsRes.value?.items ?? [];
    const chapters = chaptersRes.value?.items ?? [];
    const lines = linesRes.ok ? (linesRes.value?.items ?? []) : [];

    const out: string[] = [];
    out.push(`## 已注册设定组（${String(components.length)} 个）`);
    for (const comp of components) {
        out.push(`### ${comp.label}（id: ${comp.id}, namespace: ${comp.namespace}）`);
        if (comp.instanceFields) {
            out.push("- 支持按条目自定义字段（instanceFields）");
        }
        for (const f of comp.fields ?? []) {
            const fname = f.label === f.id ? f.id : `${f.label}（${f.id}）`;
            out.push(`- ${comp.namespace}.${f.id}（${fname}）｜${kindText(f)}`);
        }
    }

    out.push("");
    out.push(`## 章节列表（${String(chapters.length)} 章）`);
    if (chapters.length === 0) {
        out.push("（当前尚未登记章节，可使用 at: \"initial\" 写入初值设定）");
    } else {
        for (const ch of chapters.slice(0, 100)) {
            out.push(`- 第 ${String(ch.index)} 章：id=${ch.id}${ch.title ? `「${ch.title}」` : ""}`);
        }
        if (chapters.length > 100) {
            out.push(`- ……共 ${String(chapters.length)} 章（前 100 章）`);
        }
    }

    if (lines.length > 0) {
        out.push("");
        out.push(`## 世界线（${String(lines.length)} 条）`);
        for (const line of lines) {
            out.push(`- ${line.id}${line.name ? `（${line.name}）` : ""}`);
        }
    }

    return okText(clip(out.join("\n"), 8000, "已截断部分设定组或章节"));
}

async function executeCanonLookup(
    bridge: WorldBridgeClient,
    args: Record<string, unknown>,
): Promise<McpToolCallResult> {
    if (!Array.isArray(args.names) || args.names.length === 0) {
        return errText("names 必须是非空字符串数组。");
    }
    const ctx = await loadCanonContext(bridge, args.at);
    if ("content" in ctx) return ctx;

    const lines: string[] = [];
    let version = 0;
    let digest = "";

    for (const rawName of args.names.slice(0, 20)) {
        const name = String(rawName);
        const found = await bridge.canonCall<{
            readonly items: ReadonlyArray<FindEntryRow>;
            readonly version: number;
            readonly inputDigest?: string;
        }>("findEntries", {query: name, position: ctx.position, limit: 10});
        if (!found.ok) return errText(failureText(found.failure));

        version = found.value?.version ?? 0;
        digest = found.value?.inputDigest ?? "";
        const items = found.value?.items ?? [];
        const exact = items.filter((item) => item.name === name || item.matchedAlias === name).slice(0, 5);
        if (exact.length === 0) {
            lines.push(
                `“${name}”：没有这个名字的条目${items.length === 0 ? "" : `；名字相近的：${items.slice(0, 3).map(candidateText).join("；")}`}`,
            );
            continue;
        }
        for (const item of exact) {
            const entry = await readEntry(ctx, item.id);
            const groups =
                "view" in entry
                    ? Object.keys(entry.view.namespaces)
                          .map((ns) => ctx.components.find((t) => t.namespace === ns)?.label ?? ns)
                          .join("、")
                    : "";
            const summary = "view" in entry && entry.view.summary !== "" ? `｜${entry.view.summary}` : "";
            const aliases =
                "view" in entry && entry.view.aliases.length > 0 ? `（别名：${entry.view.aliases.join("、")}）` : "";
            lines.push(
                `“${name}”：${item.id} ${item.kind}「${item.name}」${aliases}｜设定组：${groups || "无"}${summary}`.slice(
                    0,
                    180,
                ),
            );
        }
    }

    return okText(clip(`${head(ctx, version, digest)}\n${lines.join("\n")}`, 3500, "少查几个名字"));
}

async function executeCanonTree(
    bridge: WorldBridgeClient,
    args: Record<string, unknown>,
): Promise<McpToolCallResult> {
    const ctx = await loadCanonContext(bridge, args.at);
    if ("content" in ctx) return ctx;

    let parent: string | null = null;
    if (typeof args.parent === "string" && args.parent.trim() !== "") {
        const resolved = await resolveEntry(ctx, args.parent.trim(), new Map());
        if ("problem" in resolved) return errText(resolved.problem);
        parent = resolved.id;
    }

    const page = await bridge.canonCall<{
        readonly items: ReadonlyArray<{
            readonly id: string;
            readonly name: string;
            readonly nameAt?: string;
            readonly type: string;
            readonly hasChildren?: boolean;
            readonly deleted?: boolean;
            readonly appeared?: boolean;
        }>;
        readonly version: number;
        readonly inputDigest?: string;
        readonly cursor?: string;
        readonly remaining?: number;
    }>("tree", {
        parent,
        position: ctx.position,
        limit: typeof args.limit === "number" ? Math.min(50, Math.max(1, Math.floor(args.limit))) : 30,
        ...(typeof args.cursor === "string" && args.cursor ? {cursor: args.cursor} : {}),
    });
    if (!page.ok) return errText(failureText(page.failure));

    const items = page.value?.items ?? [];
    const lines = items.map(
        (item) =>
            `${item.id} ${item.nameAt ?? item.name} [${item.type}]${item.hasChildren ? " 有子条目" : ""}${
                item.deleted ? " 已删除" : item.appeared === false ? " 还没出场" : ""
            }`,
    );
    const more =
        page.value?.cursor === undefined
            ? ""
            : `\n还有 ${String(page.value.remaining ?? 0)} 项，cursor: ${page.value.cursor}`;
    return okText(
        clip(
            `${head(ctx, page.value?.version ?? 0, page.value?.inputDigest ?? "")}\n${lines.join("\n") || "（这一层没有条目）"}${more}`,
            3500,
            "用 cursor 续读",
        ),
    );
}

async function executeCanonRead(
    bridge: WorldBridgeClient,
    args: Record<string, unknown>,
): Promise<McpToolCallResult> {
    if (typeof args.entry !== "string" || !args.entry.trim()) {
        return errText("entry 不能为空。");
    }
    const ctx = await loadCanonContext(bridge, args.at);
    if ("content" in ctx) return ctx;

    const resolved = await resolveEntry(ctx, args.entry.trim(), new Map());
    if ("problem" in resolved) return errText(resolved.problem);

    const mode = args.mode === "planned" ? "planned" : "actual";
    const readRes = await bridge.canonCall<{
        readonly view: EntryView | null;
        readonly declarations?: Record<string, ReadonlyArray<FieldDecl>>;
        readonly version: number;
        readonly inputDigest?: string;
    }>("entry", {id: resolved.id, position: ctx.position, mode});
    if (!readRes.ok) return errText(failureText(readRes.failure));

    const view = readRes.value?.view ?? null;
    if (view === null) return errText(`条目 ${resolved.id} 不存在。`);
    const declarations = readRes.value?.declarations ?? {};
    const show = Array.isArray(args.show) && args.show.length > 0 ? args.show.map(String) : ["fields"];

    const parts: string[] = [
        head(ctx, readRes.value?.version ?? 0, readRes.value?.inputDigest ?? ""),
        `${resolved.id}「${view.name}」${view.deleted ? "（已删除）" : view.appeared === false ? "（还没出场）" : ""}${
            view.aliases.length > 0 ? ` 别名：${view.aliases.join("、")}` : ""
        }${view.summary === "" ? "" : `\n简介：${view.summary}`}`,
    ];

    let onlyField: string | undefined;
    if (typeof args.field === "string" && args.field.trim()) {
        const address = resolveField(args.field, view, declarations, ctx.components);
        if ("problem" in address) return errText(address.problem);
        onlyField = address.path;
    }

    if (show.includes("fields")) {
        parts.push(fieldsText(view, declarations, ctx.components, onlyField));
    }

    if (show.includes("text")) {
        const rendered = await bridge.canonCall<{
            readonly blocks?: ReadonlyArray<{readonly id?: string; readonly text?: string}>;
        }>("render", {entry: resolved.id, position: ctx.position, mode, audience: "agent"});
        if (!rendered.ok) return errText(failureText(rendered.failure));
        const blocks = rendered.value?.blocks ?? [];
        parts.push(
            `主文字：\n${blocks.map((b) => `[${b.id ?? ""}] ${b.text ?? ""}`).join("\n") || "（没有主文字）"}`,
        );
    }

    if (show.includes("origins")) {
        if (onlyField === undefined) return errText("show 含 origins 时必须给 field。");
        const origins = await bridge.canonCall<{
            readonly items: ReadonlyArray<unknown>;
            readonly total: number;
            readonly initial: {readonly value: unknown} | null;
            readonly cursor?: string;
        }>("origins", {
            at: {entry: resolved.id, path: onlyField},
            position: ctx.position,
            mode,
            limit: 15,
            ...(typeof args.cursor === "string" && args.cursor ? {cursor: args.cursor} : {}),
        });
        if (!origins.ok) return errText(failureText(origins.failure));
        const steps = (origins.value?.items ?? []).map((step) => `- ${JSON.stringify(step)}`.slice(0, 200));
        parts.push(
            `${onlyField} 的来历（从最近一步往前，共 ${String(origins.value?.total ?? 0)} 步）：\n${steps.join("\n")}${
                origins.value?.initial ? `\n- 初值：${JSON.stringify(origins.value.initial.value)}` : ""
            }${origins.value?.cursor ? `\n更早的：cursor ${origins.value.cursor}` : ""}`,
        );
    }

    if (show.includes("history")) {
        const revisions = await bridge.canonCall<{
            readonly items: ReadonlyArray<{
                readonly id: string;
                readonly version: number;
                readonly by: {readonly kind: string};
                readonly title: string;
            }>;
        }>("revisions", {filter: {entry: resolved.id}, limit: 10});
        if (!revisions.ok) return errText(failureText(revisions.failure));
        parts.push(
            `最近的修订：\n${
                (revisions.value?.items ?? [])
                    .map(
                        (r) =>
                            `- ${r.id} 版本 ${String(r.version)}｜${
                                r.by.kind === "author" ? "作者" : r.by.kind === "agent" ? "Agent" : r.by.kind
                            }｜${r.title}`,
                    )
                    .join("\n") || "（没有）"
            }`,
        );
    }

    return okText(
        clip(
            parts.join("\n\n"),
            show.includes("text") && show.length === 1 ? 4500 : 6500,
            "用 field 只读一个字段，或分开读 text",
        ),
    );
}

async function executeCanonWrite(
    bridge: WorldBridgeClient,
    args: Record<string, unknown>,
): Promise<McpToolCallResult> {
    const ctx = await loadCanonContext(bridge, args.at);
    if ("content" in ctx) return ctx;

    const by = {kind: "agent", session: "agy-writer"};
    const requestId = `agy:${randomUUID()}`;
    const title =
        typeof args.title === "string" && args.title.trim() !== "" ? args.title.trim().slice(0, 60) : "AGY 修改设定";

    if (args.revert && typeof args.revert === "object" && !Array.isArray(args.revert)) {
        const target = args.revert as {revision?: unknown; withDependents?: unknown};
        if (typeof target.revision !== "string" || !target.revision.trim()) {
            return errText("revert.revision 不能为空。");
        }
        const reverted = await bridge.canonCall<{readonly revision: string; readonly version: number}>(
            "revert",
            {
                revision: target.revision.trim(),
                withDependents: target.withDependents === true,
                requestId,
                by,
                title,
            },
            true,
        );
        if (!reverted.ok) return errText(failureText(reverted.failure));
        return okText(`已还原：修订 ${reverted.value.revision}，版本 ${String(reverted.value.version)}。`);
    }

    const rawEdits = Array.isArray(args.edits) ? args.edits : [];
    if (rawEdits.length === 0) return errText("edits 至少需要一项，或使用 revert。");
    if (rawEdits.length > 30) return errText("一次最多 30 项，请分批写入。");

    const edits: Array<Record<string, unknown>> = [];
    for (const item of rawEdits) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
            return errText("edits 每一项都必须是对象。");
        }
        edits.push(item as Record<string, unknown>);
    }

    const stamp = typeof args.version === "string" ? parseStamp(args.version) : null;
    if (typeof args.version === "string" && stamp === null) {
        return errText('version 请原样带回 nb_canon_read 第一行的版本，例如 "12·a1b2c3d4e5f6"。');
    }
    if (stamp === null && !edits.every((e) => e.op === "create")) {
        return errText("修改已有条目必须带 version（来自 nb_canon_read 或 nb_canon_lookup）；只新建条目时可不带。");
    }

    const keys = new Map<string, string>();
    const ops: Array<Record<string, unknown>> = [];
    for (const [index, edit] of edits.entries()) {
        const translated = await translateEdit(ctx, edit, index, keys);
        if ("problem" in translated) return errText(translated.problem);
        ops.push(translated.op);
    }

    const input: Record<string, unknown> = {
        requestId,
        by,
        what: "creative",
        title,
        ...(typeof args.why === "string" && args.why.trim() ? {why: args.why.trim()} : {}),
        intent: args.intent === "story" ? "story" : "creative",
        position: ctx.position,
        ...(stamp === null
            ? {}
            : {
                  baseVersion: stamp.version,
                  ...(stamp.input === null ? {} : {readStamp: {version: stamp.version, input: stamp.input}}),
              }),
        ops,
    };

    const written = await bridge.canonCall<{
        readonly revision: string;
        readonly version: number;
        readonly repeated?: boolean;
        readonly laterRecords?: ReadonlyArray<unknown>;
    }>("editEntries", {input}, true);

    if (!written.ok) return errText(failureText(written.failure));
    return formatWrittenReply(bridge, {
        revision: written.value.revision,
        version: written.value.version,
        repeated: written.value.repeated === true,
        laterRecords: written.value.laterRecords?.length,
    });
}

async function executePlotQuery(
    bridge: WorldBridgeClient,
    args: Record<string, unknown>,
): Promise<McpToolCallResult> {
    const kind = typeof args.kind === "string" ? args.kind : "";
    const ctx = await loadCanonContext(bridge, args.at);
    if ("content" in ctx) return ctx;

    const mode = args.mode === "planned" ? "planned" : "actual";
    const limit = typeof args.limit === "number" ? Math.min(200, Math.max(1, Math.floor(args.limit))) : undefined;
    const cursor = typeof args.cursor === "string" && args.cursor ? args.cursor : undefined;
    const paging = {
        ...(limit !== undefined ? {limit} : {}),
        ...(cursor !== undefined ? {cursor} : {}),
    };

    const resolveNameOpt = async (val: unknown): Promise<string | undefined | McpToolCallResult> => {
        if (typeof val !== "string" || !val.trim()) return undefined;
        const r = await resolveEntry(ctx, val.trim(), new Map());
        if ("problem" in r) return errText(r.problem);
        return r.id;
    };

    const emitJson = (res: WorldCallResult): McpToolCallResult => {
        if (!res.ok) return errText(failureText(res.failure));
        return okText(clip(JSON.stringify(res.value, null, 2), 12_000, "使用更窄过滤条件或 cursor 分页"));
    };

    switch (kind) {
        case "changes": {
            const entryId = await resolveNameOpt(args.entry);
            if (entryId && typeof entryId !== "string") return entryId;
            let chapterId: string | undefined;
            if (args.chapter !== undefined) {
                const ch = resolveChapterId(ctx.chapters, args.chapter);
                if (typeof ch !== "string") return errText(ch.problem);
                chapterId = ch;
            }
            const filter: Record<string, unknown> = {
                ...(chapterId ? {chapter: chapterId} : {}),
                ...(entryId ? {entry: entryId} : {}),
                ...(args.changeKind === "written" || args.changeKind === "plan" ? {kind: args.changeKind} : {}),
                ...(args.status === "active" || args.status === "held" || args.status === "undone"
                    ? {status: args.status}
                    : {}),
            };
            const res = await bridge.canonCall("changes", {
                ...(Object.keys(filter).length > 0 ? {filter} : {}),
                ...paging,
            });
            return emitJson(res);
        }

        case "ledger": {
            const filter: Record<string, unknown> = {
                ...(typeof args.stage === "string" ? {stage: args.stage} : {}),
                ...(typeof args.importance === "string" ? {importance: args.importance} : {}),
            };
            const res = await bridge.plotCall("ledger", {
                position: ctx.position,
                mode,
                ...(Object.keys(filter).length > 0 ? {filter} : {}),
                ...paging,
            });
            return emitJson(res);
        }

        case "goals": {
            const holderId = await resolveNameOpt(args.holder);
            if (holderId && typeof holderId !== "string") return holderId;
            const filter: Record<string, unknown> = {
                ...(holderId ? {holder: holderId} : {}),
                ...(typeof args.status === "string" ? {status: args.status} : {}),
            };
            const res = await bridge.plotCall("goals", {
                position: ctx.position,
                mode,
                ...(Object.keys(filter).length > 0 ? {filter} : {}),
                ...paging,
            });
            return emitJson(res);
        }

        case "knowing": {
            const personId = await resolveNameOpt(args.person);
            if (!personId) return errText("knowing 查询必须提供 person（人物名字或 id）。");
            if (typeof personId !== "string") return personId;
            const pointId = await resolveNameOpt(args.point);
            if (pointId && typeof pointId !== "string") return pointId;
            const res = await bridge.plotCall("knowing", {
                person: personId,
                ...(pointId ? {point: pointId} : {}),
                position: ctx.position,
                mode,
                ...paging,
            });
            return emitJson(res);
        }

        case "experience": {
            const personId = await resolveNameOpt(args.person);
            if (!personId) return errText("experience 查询必须提供 person（人物名字或 id）。");
            if (typeof personId !== "string") return personId;
            const res = await bridge.plotCall("experience", {
                person: personId,
                position: ctx.position,
                mode,
                ...paging,
            });
            return emitJson(res);
        }

        case "beforeWriting": {
            if (args.chapter === undefined) return errText("beforeWriting 查询必须提供 chapter（章序号或 id）。");
            const ch = resolveChapterId(ctx.chapters, args.chapter);
            if (typeof ch !== "string") return errText(ch.problem);
            return emitJson(await bridge.plotCall("beforeWriting", {chapter: ch}));
        }

        case "decisionsFor": {
            if (args.chapter === undefined) return errText("decisionsFor 查询必须提供 chapter（章序号或 id）。");
            const ch = resolveChapterId(ctx.chapters, args.chapter);
            if (typeof ch !== "string") return errText(ch.problem);
            return emitJson(await bridge.plotCall("decisionsFor", {chapter: ch, mode, ...paging}));
        }

        case "conflicts": {
            const goalId = await resolveNameOpt(args.goal);
            if (!goalId) return errText("conflicts 查询必须提供 goal（目标名字或 id）。");
            if (typeof goalId !== "string") return goalId;
            return emitJson(await bridge.plotCall("conflicts", {goal: goalId, position: ctx.position, mode}));
        }

        default:
            return errText(`不支持的剧情查询类型：${kind}`);
    }
}

export function listWorldMcpTools(worldBridge: WorldBridgeClient | null | undefined): ReadonlyArray<McpToolDef> {
    if (!worldBridge) return [];
    const tools: McpToolDef[] = [];
    if (worldBridge.canonAvailable) {
        tools.push(...NB_CANON_TOOLS);
    }
    if (worldBridge.plotAvailable || worldBridge.canonAvailable) {
        tools.push(...NB_PLOT_TOOLS);
    }
    return tools;
}

export async function executeNeuroBookWorldTool(
    worldBridge: WorldBridgeClient | null | undefined,
    name: string,
    rawArgs: unknown,
): Promise<McpToolCallResult> {
    if (!worldBridge || !worldBridge.canonAvailable) {
        return errText("当前 NeuroBook 实例未启用设定/剧情引擎接口（nbook.canon/world 不可用）。");
    }
    const args =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};

    try {
        switch (name) {
            case "nb_canon_schema":
                return await executeCanonSchema(worldBridge);
            case "nb_canon_lookup":
                return await executeCanonLookup(worldBridge, args);
            case "nb_canon_tree":
                return await executeCanonTree(worldBridge, args);
            case "nb_canon_read":
                return await executeCanonRead(worldBridge, args);
            case "nb_canon_write":
                return await executeCanonWrite(worldBridge, args);
            case "nb_plot_query":
                if (!worldBridge.plotAvailable && args.kind !== "changes") {
                    return errText("当前 NeuroBook 实例未启用剧情聚合查询接口（nbook.plot/world 不可用），可尝试 kind: \"changes\" 或使用 nb_canon_* 工具。");
                }
                return await executePlotQuery(worldBridge, args);
            default:
                return errText(`未知世界引擎工具: ${name}`);
        }
    } catch (error) {
        return errText(error instanceof Error ? error.message : String(error));
    }
}
