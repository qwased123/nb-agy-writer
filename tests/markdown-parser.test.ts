import assert from "node:assert/strict";
import {describe, it} from "node:test";

import {extractBareStickers, normalizeProjectHref, parseMarkdown} from "../web/markdown-parser";

describe("markdown-parser", () => {
    it("parses headings, formatting, task lists, nested lists, and tables", () => {
        const md = [
            "## 第一章 设定梳理",
            "",
            "包含 **加粗**、*斜体*、~~删除~~ 与 `行内代码`。",
            "",
            "- [x] 完成大纲",
            "- [ ] 润色对话",
            "  - 补充细节描写",
            "",
            "| 角色 | 阵营 | 备注 |",
            "| :--- | :---: | ---: |",
            "| 林渊 | 正派 | 主角 |",
        ].join("\n");

        const blocks = parseMarkdown(md);
        assert.equal(blocks[0].type, "heading");
        if (blocks[0].type === "heading") {
            assert.equal(blocks[0].level, 2);
        }

        assert.equal(blocks[1].type, "paragraph");
        assert.equal(blocks[2].type, "list");
        if (blocks[2].type === "list") {
            assert.equal(blocks[2].items.length, 2);
            assert.equal(blocks[2].items[0].checked, true);
            assert.equal(blocks[2].items[1].checked, false);
            assert.equal(blocks[2].items[1].children.length, 1);
            assert.equal(blocks[2].items[1].children[0].type, "list");
        }

        assert.equal(blocks[3].type, "table");
        if (blocks[3].type === "table") {
            assert.deepEqual(blocks[3].aligns, ["left", "center", "right"]);
            assert.equal(blocks[3].headers.length, 3);
            assert.equal(blocks[3].rows.length, 1);
        }
    });

    it("tolerates unclosed streaming fenced code blocks", () => {
        const blocks = parseMarkdown("```ts\nconst x = 1;\nconst y = 2;");
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].type, "codeBlock");
        if (blocks[0].type === "codeBlock") {
            assert.equal(blocks[0].language, "ts");
            assert.equal(blocks[0].closed, false);
            assert.equal(blocks[0].code, "const x = 1;\nconst y = 2;");
        }
    });

    it("neutralizes javascript: XSS links and classifies safe external/project links", () => {
        const md = [
            "[危险](javascript:alert(1))",
            "[官网](https://example.com/docs)",
            "[第一章](project://chapters/ch01.md)",
            "[大纲](outline.md)",
            "[越权](../etc/passwd)",
        ].join(" ");

        const blocks = parseMarkdown(md);
        assert.equal(blocks.length, 1);
        assert.equal(blocks[0].type, "paragraph");
        if (blocks[0].type === "paragraph") {
            const links = blocks[0].children.filter((n) => n.type === "link");
            assert.equal(links.length, 3);
            assert.deepEqual(
                links.map((l) => ({kind: l.kind, href: l.href})),
                [
                    {kind: "external", href: "https://example.com/docs"},
                    {kind: "project", href: "chapters/ch01.md"},
                    {kind: "project", href: "outline.md"},
                ],
            );
        }
        assert.equal(normalizeProjectHref("../secret.md"), null);
        assert.equal(normalizeProjectHref("chapters/%E7%AC%AC1%E7%AB%A0.md"), "chapters/第1章.md");
    });

    it("promotes 1-3 standalone stickers to stickerBlock and keeps 4+ or mixed text inline", () => {
        const bare2 = parseMarkdown(":cat/happy: :cat/wave:");
        assert.equal(bare2.length, 1);
        assert.equal(bare2[0].type, "stickerBlock");
        if (bare2[0].type === "stickerBlock") {
            assert.equal(bare2[0].tokens.length, 2);
            assert.equal(bare2[0].tokens[0].pack, "cat");
            assert.equal(bare2[0].tokens[0].name, "happy");
        }

        const bare4 = parseMarkdown(":a/x: :a/y: :a/z: :a/w:");
        assert.equal(bare4[0].type, "paragraph");

        const mixed = parseMarkdown("写得不错 :cat/happy:");
        assert.equal(mixed[0].type, "paragraph");
        if (mixed[0].type === "paragraph") {
            assert.ok(mixed[0].children.some((n) => n.type === "sticker"));
        }

        assert.equal(extractBareStickers(":cat/happy:")?.length, 1);
        assert.equal(extractBareStickers("你好 :cat/happy:"), null);
    });

    it("handles single-dash GFM tables, exact backtick code runs, and bold containing inline code", () => {
        const tableMd = ["| A | B |", "| - | :-: |", "| 1 | 2 |"].join("\n");
        const tableBlocks = parseMarkdown(tableMd);
        assert.equal(tableBlocks[0].type, "table");

        const inlineMd = "重点 **前缀 `**` 后缀** 与 ``含 ` 反引号``";
        const blocks = parseMarkdown(inlineMd);
        assert.equal(blocks[0].type, "paragraph");
        if (blocks[0].type === "paragraph") {
            const strong = blocks[0].children.find((n) => n.type === "strong");
            assert.ok(strong && strong.type === "strong");
            assert.ok(strong.children.some((n) => n.type === "code" && n.value === "**"));
            const multiTickCode = blocks[0].children.find((n) => n.type === "code");
            assert.ok(multiTickCode && multiTickCode.type === "code" && multiTickCode.value.includes("`"));
        }

        // Emphasis containing inline code with `*` and ATX heading preserving `#` in `C#`
        const edgeMd = "# C# 语法\n\n*斜体 `a*b` 结尾*";
        const edgeBlocks = parseMarkdown(edgeMd);
        assert.equal(edgeBlocks[0].type, "heading");
        if (edgeBlocks[0].type === "heading") {
            assert.equal(edgeBlocks[0].children[0]?.type, "text");
            if (edgeBlocks[0].children[0]?.type === "text") {
                assert.equal(edgeBlocks[0].children[0].value, "C# 语法");
            }
        }
        assert.equal(edgeBlocks[1].type, "paragraph");
        if (edgeBlocks[1].type === "paragraph") {
            const em = edgeBlocks[1].children.find((n) => n.type === "em");
            assert.ok(em && em.type === "em");
            assert.ok(em.children.some((n) => n.type === "code" && n.value === "a*b"));
        }
    });
});
