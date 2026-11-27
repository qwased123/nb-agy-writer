export interface StickerToken {
    readonly raw: string;
    readonly pack: string | null;
    readonly name: string;
}

export type InlineNode =
    | {readonly type: "text"; readonly value: string}
    | {readonly type: "code"; readonly value: string; readonly projectPath?: string}
    | {readonly type: "strong"; readonly children: InlineNode[]}
    | {readonly type: "em"; readonly children: InlineNode[]}
    | {readonly type: "del"; readonly children: InlineNode[]}
    | {
          readonly type: "link";
          readonly href: string;
          readonly kind: "external" | "project";
          readonly children: InlineNode[];
      }
    | {readonly type: "image"; readonly src: string; readonly alt: string}
    | {readonly type: "sticker"; readonly token: StickerToken}
    | {readonly type: "break"};

export interface ListItemNode {
    readonly checked: boolean | null;
    readonly inlines: InlineNode[];
    readonly children: BlockNode[];
}

export type TableAlign = "left" | "center" | "right" | null;

export type BlockNode =
    | {readonly type: "heading"; readonly level: 1 | 2 | 3 | 4 | 5 | 6; readonly children: InlineNode[]}
    | {readonly type: "paragraph"; readonly children: InlineNode[]}
    | {readonly type: "stickerBlock"; readonly tokens: StickerToken[]}
    | {readonly type: "codeBlock"; readonly language: string; readonly code: string; readonly closed: boolean}
    | {readonly type: "blockquote"; readonly children: BlockNode[]}
    | {readonly type: "list"; readonly ordered: boolean; readonly start: number; readonly items: ListItemNode[]}
    | {
          readonly type: "table";
          readonly headers: InlineNode[][];
          readonly aligns: TableAlign[];
          readonly rows: InlineNode[][][];
      }
    | {readonly type: "hr"};

const STICKER_NAME_MAX = 32;
const STICKER_SHAPE = /:(?:([a-z0-9._-]{1,128})\/)?([\p{L}_][\p{L}\p{M}\p{N}_-]*):/uy;
const STICKER_NAME_RE = /^[\p{L}_][\p{L}\p{N}_-]*$/u;

export function matchStickerAt(text: string, index: number): StickerToken | null {
    if (text.charCodeAt(index) !== 58) return null; // ':'
    STICKER_SHAPE.lastIndex = index;
    const match = STICKER_SHAPE.exec(text);
    if (!match) return null;
    const normalized = match[2].normalize("NFC");
    if (!STICKER_NAME_RE.test(normalized) || [...normalized].length > STICKER_NAME_MAX) {
        return null;
    }
    return {
        raw: match[0],
        pack: match[1] ?? null,
        name: normalized,
    };
}

/**
 * Matches native NeuroBook bare-sticker rule: 1–3 stickers separated only by whitespace.
 */
export function extractBareStickers(text: string): StickerToken[] | null {
    const tokens: StickerToken[] = [];
    let i = 0;
    const len = text.length;
    while (i < len) {
        while (i < len && /\s/.test(text[i])) i += 1;
        if (i >= len) break;
        const tok = matchStickerAt(text, i);
        if (!tok) return null;
        tokens.push(tok);
        if (tokens.length > 3) return null;
        i += tok.raw.length;
    }
    return tokens.length >= 1 && tokens.length <= 3 ? tokens : null;
}

const SAFE_EXTERNAL_URL_RE = /^(?:https?:\/\/|mailto:)/i;
const SAFE_IMAGE_URL_RE = /^(?:https?:\/\/|\/api\/)/i;
const SCHEME_PREFIX_RE = /^[a-z][a-z0-9+.-]*:/i;
const PROJECT_PATH_EXT_RE = /\.(?:md|markdown|txt|json|ya?ml)$/i;

export function normalizeProjectHref(rawHref: string): string | null {
    const trimmed = rawHref.trim();
    if (!trimmed) return null;
    let candidate = trimmed;
    if (/^project:\/\//i.test(candidate)) {
        candidate = candidate.replace(/^project:\/\//i, "");
    } else if (SCHEME_PREFIX_RE.test(candidate)) {
        return null;
    }
    // Strip anchor/query fragments and decode percent-encoded UTF-8 segments
    const noHash = candidate.split("#")[0]?.split("?")[0] ?? "";
    let decoded = noHash;
    try {
        decoded = decodeURIComponent(noHash);
    } catch {
        decoded = noHash;
    }
    const cleaned = decoded.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
    if (!cleaned || cleaned.includes("\0")) return null;
    const segments = cleaned.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
    if (!/^project:\/\//i.test(trimmed) && !PROJECT_PATH_EXT_RE.test(cleaned)) {
        return null;
    }
    return segments.join("/");
}

function classifyLinkHref(rawHref: string): {kind: "external" | "project"; href: string} | null {
    const trimmed = rawHref.trim();
    if (!trimmed) return null;
    if (SAFE_EXTERNAL_URL_RE.test(trimmed)) {
        return {kind: "external", href: trimmed};
    }
    const projectPath = normalizeProjectHref(trimmed);
    if (projectPath) {
        return {kind: "project", href: projectPath};
    }
    return null;
}

function classifyImageSrc(rawSrc: string): string | null {
    const trimmed = rawSrc.trim();
    if (!trimmed) return null;
    if (SAFE_IMAGE_URL_RE.test(trimmed)) return trimmed;
    return null;
}

function findMatchingBracket(src: string, openIdx: number): number {
    let depth = 0;
    for (let i = openIdx; i < src.length; i += 1) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < src.length) {
            i += 1;
            continue;
        }
        if (ch === "[") depth += 1;
        else if (ch === "]") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findMatchingParen(src: string, openIdx: number): number {
    let depth = 0;
    for (let i = openIdx; i < src.length; i += 1) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < src.length) {
            i += 1;
            continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findClosingInlineCode(src: string, startIdx: number, ticks: number): number {
    let i = startIdx;
    const len = src.length;
    while (i < len) {
        if (src[i] === "`") {
            let run = 1;
            while (i + run < len && src[i + run] === "`") run += 1;
            if (run === ticks) return i;
            i += run;
            continue;
        }
        i += 1;
    }
    return -1;
}

function findClosingDelimiter(src: string, startIdx: number, marker: string): number {
    const len = src.length;
    const mLen = marker.length;
    let i = startIdx;
    while (i <= len - mLen) {
        const ch = src[i];
        if (ch === "\\" && i + 1 < len) {
            i += 2;
            continue;
        }
        if (ch === "`") {
            let ticks = 1;
            while (i + ticks < len && src[i + ticks] === "`") ticks += 1;
            const closeCode = findClosingInlineCode(src, i + ticks, ticks);
            i = closeCode !== -1 ? closeCode + ticks : i + ticks;
            continue;
        }
        if (src.startsWith(marker, i)) {
            return i;
        }
        i += 1;
    }
    return -1;
}

function pushText(nodes: InlineNode[], value: string): void {
    if (!value) return;
    const last = nodes.at(-1);
    if (last && last.type === "text") {
        nodes[nodes.length - 1] = {type: "text", value: last.value + value};
    } else {
        nodes.push({type: "text", value});
    }
}

export function parseInlines(input: string, depth = 0): InlineNode[] {
    if (depth > 8) return input ? [{type: "text", value: input}] : [];
    const nodes: InlineNode[] = [];
    const len = input.length;
    let i = 0;

    while (i < len) {
        const ch = input[i];

        // Line break inside paragraph
        if (ch === "\n") {
            nodes.push({type: "break"});
            i += 1;
            continue;
        }

        // Backslash escape
        if (ch === "\\" && i + 1 < len) {
            const next = input[i + 1];
            if (next === "\n") {
                nodes.push({type: "break"});
                i += 2;
                continue;
            }
            if (/[\\`*_{}[\]()#+\-.!~|:]/.test(next)) {
                pushText(nodes, next);
                i += 2;
                continue;
            }
        }

        // Inline code span (exact backtick-run count per CommonMark)
        if (ch === "`") {
            let ticks = 1;
            while (i + ticks < len && input[i + ticks] === "`") ticks += 1;
            const closeIdx = findClosingInlineCode(input, i + ticks, ticks);
            if (closeIdx !== -1) {
                let codeText = input.slice(i + ticks, closeIdx);
                if (codeText.length >= 2 && codeText.startsWith(" ") && codeText.endsWith(" ") && codeText.trim()) {
                    codeText = codeText.slice(1, -1);
                }
                const projectPath = /^project:\/\//i.test(codeText.trim())
                    ? normalizeProjectHref(codeText.trim()) ?? undefined
                    : undefined;
                nodes.push({
                    type: "code",
                    value: codeText,
                    ...(projectPath ? {projectPath} : {}),
                });
                i = closeIdx + ticks;
                continue;
            }
            pushText(nodes, "`".repeat(ticks));
            i += ticks;
            continue;
        }

        // Image ![alt](src)
        if (ch === "!" && i + 1 < len && input[i + 1] === "[") {
            const closeBracket = findMatchingBracket(input, i + 1);
            if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
                const closeParen = findMatchingParen(input, closeBracket + 1);
                if (closeParen !== -1) {
                    const alt = input.slice(i + 2, closeBracket);
                    const rawSrc = input.slice(closeBracket + 2, closeParen).trim().replace(/^<|>$/g, "");
                    const safeSrc = classifyImageSrc(rawSrc);
                    if (safeSrc) {
                        nodes.push({type: "image", src: safeSrc, alt});
                    } else {
                        pushText(nodes, alt || input.slice(i, closeParen + 1));
                    }
                    i = closeParen + 1;
                    continue;
                }
            }
        }

        // Link [label](href)
        if (ch === "[") {
            const closeBracket = findMatchingBracket(input, i);
            if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
                const closeParen = findMatchingParen(input, closeBracket + 1);
                if (closeParen !== -1) {
                    const labelText = input.slice(i + 1, closeBracket);
                    const rawTarget = input.slice(closeBracket + 2, closeParen).trim();
                    // Strip optional title `"title"` after whitespace
                    const hrefPart = rawTarget.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").replace(/^<|>$/g, "");
                    const classified = classifyLinkHref(hrefPart);
                    const children = parseInlines(labelText, depth + 1);
                    if (classified) {
                        nodes.push({
                            type: "link",
                            href: classified.href,
                            kind: classified.kind,
                            children: children.length > 0 ? children : [{type: "text", value: classified.href}],
                        });
                    } else {
                        // Unsafe link scheme (e.g. javascript:) downgraded to plain text
                        for (const child of children) nodes.push(child);
                    }
                    i = closeParen + 1;
                    continue;
                }
            }
        }

        // Sticker :pack/name: or :name:
        if (ch === ":") {
            const tok = matchStickerAt(input, i);
            if (tok) {
                nodes.push({type: "sticker", token: tok});
                i += tok.raw.length;
                continue;
            }
        }

        // Strikethrough ~~text~~
        if (ch === "~" && input[i + 1] === "~") {
            const closeIdx = findClosingDelimiter(input, i + 2, "~~");
            if (closeIdx > i + 2) {
                nodes.push({
                    type: "del",
                    children: parseInlines(input.slice(i + 2, closeIdx), depth + 1),
                });
                i = closeIdx + 2;
                continue;
            }
        }

        // Strong + Emphasis ***text***
        if ((ch === "*" || ch === "_") && input[i + 1] === ch && input[i + 2] === ch) {
            const marker = ch.repeat(3);
            const closeIdx = findClosingDelimiter(input, i + 3, marker);
            if (closeIdx > i + 3) {
                nodes.push({
                    type: "strong",
                    children: [{type: "em", children: parseInlines(input.slice(i + 3, closeIdx), depth + 1)}],
                });
                i = closeIdx + 3;
                continue;
            }
        }

        // Strong **text** or __text__
        if ((ch === "*" || ch === "_") && input[i + 1] === ch) {
            const marker = ch + ch;
            const closeIdx = findClosingDelimiter(input, i + 2, marker);
            if (closeIdx > i + 2) {
                nodes.push({
                    type: "strong",
                    children: parseInlines(input.slice(i + 2, closeIdx), depth + 1),
                });
                i = closeIdx + 2;
                continue;
            }
        }

        // Emphasis *text* or _text_ (avoid intra-word underscores like foo_bar_baz)
        if (ch === "*" || ch === "_") {
            const prev = i > 0 ? input[i - 1] : "";
            const next = i + 1 < len ? input[i + 1] : "";
            const canOpen =
                next !== "" &&
                !/\s/.test(next) &&
                (ch === "*" || !/[a-zA-Z0-9_]/.test(prev));
            if (canOpen) {
                let closeIdx = -1;
                for (let j = i + 1; j < len; j += 1) {
                    if (input[j] === "\\" && j + 1 < len) {
                        j += 1;
                        continue;
                    }
                    if (input[j] === "`") {
                        let ticks = 1;
                        while (j + ticks < len && input[j + ticks] === "`") ticks += 1;
                        const closeCode = findClosingInlineCode(input, j + ticks, ticks);
                        j = closeCode !== -1 ? closeCode + ticks - 1 : j + ticks - 1;
                        continue;
                    }
                    if (input[j] === ch && input[j + 1] !== ch && !/\s/.test(input[j - 1])) {
                        if (ch === "_" && j + 1 < len && /[a-zA-Z0-9_]/.test(input[j + 1])) continue;
                        closeIdx = j;
                        break;
                    }
                }
                if (closeIdx > i + 1) {
                    nodes.push({
                        type: "em",
                        children: parseInlines(input.slice(i + 1, closeIdx), depth + 1),
                    });
                    i = closeIdx + 1;
                    continue;
                }
            }
        }

        // Bare http(s) autolink
        if (ch === "h" && (input.startsWith("https://", i) || input.startsWith("http://", i))) {
            const m = /^https?:\/\/[^\s<>"'`)\]]+/.exec(input.slice(i));
            if (m) {
                let url = m[0];
                while (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
                nodes.push({
                    type: "link",
                    href: url,
                    kind: "external",
                    children: [{type: "text", value: url}],
                });
                i += url.length;
                continue;
            }
        }

        pushText(nodes, ch);
        i += 1;
    }

    return nodes;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR_RE = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const UL_ITEM_RE = /^( *)[-*+][ \t]+(.*)$/;
const OL_ITEM_RE = /^( *)(\d{1,9})[.)][ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/;
const TABLE_DELIM_RE = /^\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*:?-{1,}:?[ \t]*\|?$|^\|[ \t]*:?-{1,}:?[ \t]*\|$/;

function splitTableCells(line: string): string[] {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
    const cells: string[] = [];
    let current = "";
    for (let i = 0; i < trimmed.length; i += 1) {
        if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
            current += "|";
            i += 1;
        } else if (trimmed[i] === "|") {
            cells.push(current.trim());
            current = "";
        } else {
            current += trimmed[i];
        }
    }
    cells.push(current.trim());
    return cells;
}

function parseTableAligns(delimLine: string): TableAlign[] {
    return splitTableCells(delimLine).map((cell) => {
        const left = cell.startsWith(":");
        const right = cell.endsWith(":");
        if (left && right) return "center";
        if (right) return "right";
        if (left) return "left";
        return null;
    });
}

function isTableStart(lines: string[], idx: number): boolean {
    if (idx + 1 >= lines.length) return false;
    const header = lines[idx];
    const delim = lines[idx + 1];
    if (!header.includes("|")) return false;
    if (!TABLE_DELIM_RE.test(delim.trim())) return false;
    return splitTableCells(header).length === splitTableCells(delim).length;
}

function isBlockBoundary(lines: string[], idx: number): boolean {
    const line = lines[idx];
    if (!line.trim()) return true;
    if (FENCE_OPEN_RE.test(line)) return true;
    if (HEADING_RE.test(line)) return true;
    if (HR_RE.test(line)) return true;
    if (BLOCKQUOTE_RE.test(line)) return true;
    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) return true;
    if (isTableStart(lines, idx)) return true;
    return false;
}

function parseListBlock(lines: string[], startIdx: number, baseIndent: number, depth: number): {node: BlockNode; nextIdx: number} {
    const firstUl = UL_ITEM_RE.exec(lines[startIdx]);
    const firstOl = OL_ITEM_RE.exec(lines[startIdx]);
    const ordered = firstOl !== null && firstUl === null;
    const startNum = ordered && firstOl ? Number.parseInt(firstOl[2], 10) : 1;
    const items: ListItemNode[] = [];
    let i = startIdx;

    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
            // Blank line ends list unless next non-blank line continues same list at same indent
            let lookahead = i + 1;
            while (lookahead < lines.length && !lines[lookahead].trim()) lookahead += 1;
            if (lookahead >= lines.length) break;
            const nextMatch = ordered ? OL_ITEM_RE.exec(lines[lookahead]) : UL_ITEM_RE.exec(lines[lookahead]);
            if (nextMatch && nextMatch[1].length === baseIndent) {
                i = lookahead;
                continue;
            }
            break;
        }

        const ulMatch = UL_ITEM_RE.exec(line);
        const olMatch = OL_ITEM_RE.exec(line);
        const match = ordered ? olMatch : ulMatch;
        if (!match || match[1].length !== baseIndent) break;

        let contentText = ordered ? match[3] : match[2];
        let checked: boolean | null = null;
        if (!ordered) {
            const taskMatch = TASK_PREFIX_RE.exec(contentText);
            if (taskMatch) {
                checked = taskMatch[1].toLowerCase() === "x";
                contentText = taskMatch[2];
            }
        }

        i += 1;
        const subLines: string[] = [];
        const minSubIndent = baseIndent + 2;

        while (i < lines.length) {
            const sub = lines[i];
            if (!sub.trim()) {
                // Keep blank line only if nested content follows
                let peek = i + 1;
                while (peek < lines.length && !lines[peek].trim()) peek += 1;
                if (peek < lines.length) {
                    const indent = sub.length;
                    const peekIndent = lines[peek].length - lines[peek].trimStart().length;
                    if (peekIndent >= minSubIndent && indent >= 0) {
                        subLines.push("");
                        i += 1;
                        continue;
                    }
                }
                break;
            }
            const curIndent = sub.length - sub.trimStart().length;
            if (curIndent >= minSubIndent) {
                subLines.push(sub.slice(minSubIndent));
                i += 1;
            } else {
                break;
            }
        }

        // Separate plain continuation text from nested blocks
        const childBlocks = subLines.length > 0 ? parseBlocks(subLines, depth + 1) : [];
        items.push({
            checked,
            inlines: parseInlines(contentText),
            children: childBlocks,
        });
    }

    return {
        node: {type: "list", ordered, start: startNum, items},
        nextIdx: i,
    };
}

function parseBlocks(lines: string[], depth = 0): BlockNode[] {
    if (depth > 8) {
        const joined = lines.join("\n").trim();
        return joined ? [{type: "paragraph", children: [{type: "text", value: joined}]}] : [];
    }

    const blocks: BlockNode[] = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
            i += 1;
            continue;
        }

        // Fenced code block
        const fenceMatch = FENCE_OPEN_RE.exec(line);
        if (fenceMatch) {
            const fenceChar = fenceMatch[1][0];
            const fenceLen = fenceMatch[1].length;
            const language = fenceMatch[2].trim().split(/\s+/)[0] ?? "";
            const codeLines: string[] = [];
            i += 1;
            let closed = false;
            const closeRe = new RegExp(`^ {0,3}${fenceChar}{${String(fenceLen)},}[ \\t]*$`);
            while (i < lines.length) {
                if (closeRe.test(lines[i])) {
                    closed = true;
                    i += 1;
                    break;
                }
                codeLines.push(lines[i]);
                i += 1;
            }
            blocks.push({
                type: "codeBlock",
                language,
                code: codeLines.join("\n"),
                closed,
            });
            continue;
        }

        // ATX Heading
        const headingMatch = HEADING_RE.exec(line);
        if (headingMatch) {
            const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
            const text = (headingMatch[2] ?? "").trim();
            blocks.push({
                type: "heading",
                level,
                children: parseInlines(text),
            });
            i += 1;
            continue;
        }

        // Horizontal rule
        if (HR_RE.test(line)) {
            blocks.push({type: "hr"});
            i += 1;
            continue;
        }

        // Blockquote
        const bqMatch = BLOCKQUOTE_RE.exec(line);
        if (bqMatch) {
            const innerLines: string[] = [];
            while (i < lines.length) {
                const m = BLOCKQUOTE_RE.exec(lines[i]);
                if (!m) break;
                innerLines.push(m[1]);
                i += 1;
            }
            blocks.push({
                type: "blockquote",
                children: parseBlocks(innerLines, depth + 1),
            });
            continue;
        }

        // GFM Table
        if (isTableStart(lines, i)) {
            const headers = splitTableCells(lines[i]).map((cell) => parseInlines(cell));
            const aligns = parseTableAligns(lines[i + 1]);
            const rows: InlineNode[][][] = [];
            i += 2;
            while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
                const rawCells = splitTableCells(lines[i]);
                const padded = headers.map((_, colIdx) => parseInlines(rawCells[colIdx] ?? ""));
                rows.push(padded);
                i += 1;
            }
            blocks.push({type: "table", headers, aligns, rows});
            continue;
        }

        // Unordered or ordered list
        const ulMatch = UL_ITEM_RE.exec(line);
        const olMatch = OL_ITEM_RE.exec(line);
        if (ulMatch || olMatch) {
            const indent = (ulMatch ?? olMatch)![1].length;
            const parsed = parseListBlock(lines, i, indent, depth);
            blocks.push(parsed.node);
            i = parsed.nextIdx;
            continue;
        }

        // Paragraph (accumulates lines until blank line or block boundary)
        const paraLines: string[] = [line];
        i += 1;
        while (i < lines.length && !isBlockBoundary(lines, i)) {
            paraLines.push(lines[i]);
            i += 1;
        }
        const rawPara = paraLines.join("\n").trim();
        const bareStickers = extractBareStickers(rawPara);
        if (bareStickers) {
            blocks.push({type: "stickerBlock", tokens: bareStickers});
        } else {
            blocks.push({type: "paragraph", children: parseInlines(rawPara)});
        }
    }

    return blocks;
}

export function parseMarkdown(source: string): BlockNode[] {
    if (!source || !source.trim()) return [];
    const lines = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    return parseBlocks(lines, 0);
}
