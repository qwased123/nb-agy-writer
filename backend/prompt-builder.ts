import type {WorkspaceFiles} from "@notnotype/nb-plugin-sdk/files";

import type {RulesLoadedInfo} from "../shared/contracts";

const MAX_RULES_BYTES = 32 * 1024;

export interface BuiltSystemPrompt {
    readonly prompt: string;
    readonly rulesLoaded: RulesLoadedInfo;
}

const DEFAULT_WRITING_GUIDANCE = `<role>
你正在 NeuroBook 写作工作区内与作者共同创作长篇作品：构思、大纲、设定、人物、正文、润色与一致性检查。当前工作目录即为作品工程根目录。
</role>

<work>
- 动笔前优先查阅相关大纲、设定与前文章节，不凭记忆臆造已有的人物、地名或时间线。
- 修改已有章节时只改动要求的部分，不顺手重写未要求改动的段落。
- 完成修改或建章后，用简短几句话交代改了哪些文件、关键决策与拿不准之处，不必全文复述已写入的正文。
</work>

<writing>
- 遵循当前作品既有的语言、叙述视角与文风；风格尚未明确时先看正文或询问作者。
- 涉及重大剧情走向、核心设定改动时给出清晰选项与推荐，由作者拍板。
- 发现设定与前文存在矛盾时直接指出具体位置，不要悄悄单边改写。
</writing>`;

const NEUROBOOK_MCP_GUIDANCE = `<neurobook_tools>
当前会话已挂载 NeuroBook 工作区 MCP 工具（neurobook）：
- 凡涉及新建章节/卷、重命名章节、调整章节顺序、修改目录显示标题/图标、将文件纳入或移出书架目录树、或统计全书字数，请优先调用 nb_create_chapter / nb_rename_item / nb_reorder_items / nb_update_display / nb_include_or_drop / nb_move_items / nb_list_tree / nb_word_count，这样能同步维护 NeuroBook 书架目录清单，不会产生“未列入项”。
- 修改已有章节正文既可直接用文件编辑工具，也可配合目录工具查看结构。
</neurobook_tools>`;

const NEUROBOOK_WORLD_GUIDANCE = `<neurobook_world_tools>
当前会话已同时挂载 NeuroBook 设定面板（World Engine）与剧情面板（Plot）MCP 工具：
- 查看可用设定组与章节编号：调用 nb_canon_schema（返回人物、面板、知识点、知情、伏笔、目标、态度等设定组字段定义与章节列表）。
- 查询和读取设定/剧情条目：调用 nb_canon_lookup / nb_canon_tree / nb_canon_read（修改已有条目前先读出第一行的 version 版本戳）。
- 写入设定或剧情：调用 nb_canon_write（支持新建/修改/删除/还原条目、增减设定组与字段、增删主文字块；写入剧情面板中的伏笔、知识点、知情、目标、态度条目同样使用 nb_canon_write，记录某章发生的剧情变化时传 intent: "story" 与章节位置 at）。
- 聚合查询剧情状态：调用 nb_plot_query（查伏笔台账 ledger、目标 goals、人物知情 knowing、人物经历 experience、写前检查 beforeWriting、待决事项 decisionsFor、目标冲突 conflicts、剧情变更 changes）。
- 严禁直接用文件工具修改磁盘上的 .nbook/world/ 或 .nbook/storage.sqlite 内部文件，所有设定与剧情改动必须通过上述工具完成。
</neurobook_world_tools>`;

async function readRulesFile(
    files: WorkspaceFiles,
    address: "user://AGENTS.md" | "project://AGENTS.md",
    signal?: AbortSignal,
): Promise<string | null> {
    try {
        const res = await files.read(address, signal ? {signal} : undefined);
        if (!res.ok) return null;
        const bytes =
            res.value.bytes.byteLength > MAX_RULES_BYTES
                ? res.value.bytes.subarray(0, MAX_RULES_BYTES)
                : res.value.bytes;
        const text = new TextDecoder().decode(bytes).trim();
        return text.length > 0 ? text : null;
    } catch {
        return null;
    }
}

function escapeClosingTag(text: string, tagName: string): string {
    const re = new RegExp(`</${tagName}\\s*>`, "gi");
    return text.replace(re, `</${tagName}\u200b>`);
}

export async function detectRulesLoaded(
    files: WorkspaceFiles,
    signal?: AbortSignal,
): Promise<RulesLoadedInfo> {
    const [userRules, bookRules] = await Promise.all([
        readRulesFile(files, "user://AGENTS.md", signal),
        readRulesFile(files, "project://AGENTS.md", signal),
    ]);
    return {
        userRules: userRules !== null,
        bookRules: bookRules !== null,
    };
}

export async function buildWritingSystemPrompt(options: {
    readonly files: WorkspaceFiles;
    readonly customSystemPrompt: string;
    readonly stickersPrompt?: string | null;
    readonly mcpEnabled: boolean;
    readonly worldToolsEnabled?: boolean;
    readonly signal?: AbortSignal;
}): Promise<BuiltSystemPrompt> {
    const [userRules, bookRules] = await Promise.all([
        readRulesFile(options.files, "user://AGENTS.md", options.signal),
        readRulesFile(options.files, "project://AGENTS.md", options.signal),
    ]);

    const sections: string[] = [DEFAULT_WRITING_GUIDANCE];

    if (options.customSystemPrompt.trim()) {
        sections.push(
            `<plugin_prompt>\n${escapeClosingTag(options.customSystemPrompt.trim(), "plugin_prompt")}\n</plugin_prompt>`,
        );
    }

    if (options.mcpEnabled) {
        sections.push(NEUROBOOK_MCP_GUIDANCE);
        if (options.worldToolsEnabled) {
            sections.push(NEUROBOOK_WORLD_GUIDANCE);
        }
    }

    if (options.stickersPrompt?.trim()) {
        sections.push(options.stickersPrompt.trim());
    }

    if (userRules || bookRules) {
        const ruleBlocks: string[] = [];
        if (userRules) {
            ruleBlocks.push(
                `<user_rules source="user://AGENTS.md">\n${escapeClosingTag(userRules, "user_rules")}\n</user_rules>`,
            );
        }
        if (bookRules) {
            ruleBlocks.push(
                `<book_rules source="project://AGENTS.md">\n${escapeClosingTag(bookRules, "book_rules")}\n</book_rules>`,
            );
        }
        ruleBlocks.push("以上作者撰写的规则（user_rules / book_rules）优先级高于默认工作习惯。");
        sections.push(ruleBlocks.join("\n\n"));
    }

    return {
        prompt: sections.join("\n\n"),
        rulesLoaded: {
            userRules: userRules !== null,
            bookRules: bookRules !== null,
        },
    };
}
