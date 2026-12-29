/**
 * Helpers for the rich-text body stored on a bitable record.
 *
 * A record body is a Tiptap/ProseMirror JSON document in `record.content`.
 * Agent tools speak Markdown so the model never has to author ProseMirror
 * JSON, while the UI keeps storing the editor-native document. The helpers
 * here are editor-free so the record-content tools and their checks can use
 * them without booting a Tiptap instance.
 */

export interface RecordContentNode {
    type?: string;
    text?: string;
    attrs?: Record<string, any>;
    marks?: Array<{ type?: string; attrs?: Record<string, any> }>;
    content?: RecordContentNode[];
}

export interface RecordContentDoc extends RecordContentNode {
    type: "doc";
    content?: RecordContentNode[];
}

/** A fresh empty document — the shape the record editor uses for a blank body. */
export function emptyRecordContentDoc(): RecordContentDoc {
    return { type: "doc", content: [{ type: "paragraph" }] };
}

/**
 * Coerce stored content into a document shape. Returns null for anything that
 * is neither a doc nor a bare node list, so callers can refuse to overwrite
 * unknown legacy data instead of silently discarding it.
 */
export function normalizeRecordContentDoc(content: unknown): RecordContentDoc | null {
    if (!content || typeof content !== "object") return null;
    if (Array.isArray(content)) {
        return { type: "doc", content: content as RecordContentNode[] };
    }
    const node = content as RecordContentNode;
    if (node.type !== "doc") return null;
    return {
        type: "doc",
        content: Array.isArray(node.content) ? node.content : [],
    };
}

function isBlankTextBlock(node: RecordContentNode): boolean {
    if (node.type !== "paragraph" && node.type !== "heading") return false;
    return (node.content ?? []).every((child) => {
        if (child.type === "text") return !child.text || !child.text.trim();
        return child.type === "hardBreak";
    });
}

/** True when the body has no visible content (blank paragraphs/whitespace only). */
export function isRecordContentEmpty(content: unknown): boolean {
    if (content === null || content === undefined || content === "") return true;
    if (typeof content === "string") return content.trim() === "";
    const doc = normalizeRecordContentDoc(content);
    // Unknown shapes are treated as content: never "empty", never overwritten
    // implicitly by an append/prepend.
    if (!doc) return false;
    return (doc.content ?? []).every(isBlankTextBlock);
}

function marksOf(node: RecordContentNode, type: string) {
    return (node.marks ?? []).find((mark) => mark.type === type);
}

function serializeTextNode(node: RecordContentNode): string {
    let text = node.text ?? "";
    if (!text) return "";

    if (marksOf(node, "code")) {
        text = `\`${text}\``;
    } else {
        if (marksOf(node, "bold")) text = `**${text}**`;
        if (marksOf(node, "italic")) text = `*${text}*`;
        if (marksOf(node, "strike")) text = `~~${text}~~`;
    }

    const link = marksOf(node, "link");
    const href = link?.attrs?.href;
    if (href) text = `[${text}](${href})`;
    return text;
}

/** Serialize inline content (the children of a paragraph/heading). */
export function recordContentInlineToMarkdown(nodes: RecordContentNode[] | undefined): string {
    return (nodes ?? [])
        .map((node) => {
            if (node.type === "text") return serializeTextNode(node);
            if (node.type === "hardBreak") return "  \n";
            if (node.type === "checkbox") return node.attrs?.checked ? "[x] " : "[ ] ";
            if (node.type === "image") {
                const alt = node.attrs?.alt || node.attrs?.title || "";
                const src = node.attrs?.src || "";
                return `![${alt}](${src})`;
            }
            if (node.type === "mention") {
                const label = node.attrs?.label || node.attrs?.name || node.attrs?.id;
                return label ? `@${label}` : "";
            }
            return node.content ? recordContentInlineToMarkdown(node.content) : "";
        })
        .join("");
}

function serializeList(node: RecordContentNode, ordered: boolean, taskList = false): string {
    return (node.content ?? [])
        .map((item, index) => {
            const marker = taskList
                ? item.attrs?.checked
                    ? "- [x] "
                    : "- [ ] "
                : ordered
                  ? `${index + 1}. `
                  : "- ";
            const children = item.content ?? [];
            const lines: string[] = [];
            let hasMarkerLine = false;

            children.forEach((child) => {
                if (
                    !hasMarkerLine &&
                    (child.type === "paragraph" || child.type === "heading")
                ) {
                    lines.push(marker + recordContentInlineToMarkdown(child.content));
                    hasMarkerLine = true;
                    return;
                }

                const block = serializeBlock(child);
                if (!block) return;
                if (!hasMarkerLine) {
                    lines.push(marker.trimEnd());
                    hasMarkerLine = true;
                }
                const indent = " ".repeat(marker.length);
                lines.push(
                    block
                        .split("\n")
                        .map((line) => indent + line)
                        .join("\n")
                );
            });

            if (!hasMarkerLine) lines.push(marker.trimEnd());
            return lines.join("\n");
        })
        .join("\n");
}

function serializeTableCell(cell: RecordContentNode): string {
    return (cell.content ?? [])
        .map((child) =>
            child.type === "paragraph" || child.type === "heading"
                ? recordContentInlineToMarkdown(child.content)
                : serializeBlock(child)
        )
        .join(" ")
        .replace(/\|/g, "\\|")
        .replace(/\n+/g, "<br>")
        .trim();
}

function serializeTable(node: RecordContentNode): string {
    const rows = (node.content ?? [])
        .filter((row) => Array.isArray(row.content))
        .map((row) => (row.content ?? []).map(serializeTableCell));
    if (rows.length === 0) return "";

    const columns = Math.max(...rows.map((row) => row.length), 1);
    const pad = (row: string[]) => [
        ...row,
        ...Array(Math.max(0, columns - row.length)).fill(""),
    ];
    const [header, ...body] = rows.map(pad);
    const lines = [
        `| ${header!.join(" | ")} |`,
        `| ${Array(columns).fill("---").join(" | ")} |`,
    ];
    body.forEach((row) => lines.push(`| ${row.join(" | ")} |`));
    return lines.join("\n");
}

function isBlockNode(node: RecordContentNode): boolean {
    return new Set([
        "paragraph",
        "heading",
        "bulletList",
        "orderedList",
        "taskList",
        "blockquote",
        "codeBlock",
        "horizontalRule",
        "table",
    ]).has(node.type ?? "");
}

function serializeBlock(node: RecordContentNode): string {
    switch (node.type) {
        case "doc":
            return serializeBlocks(node.content);
        case "paragraph":
            return recordContentInlineToMarkdown(node.content);
        case "heading": {
            const level = Math.min(
                6,
                Math.max(1, Number(node.attrs?.level) || 1)
            );
            return `${"#".repeat(level)} ${recordContentInlineToMarkdown(node.content)}`.trimEnd();
        }
        case "bulletList":
            return serializeList(node, false);
        case "orderedList":
            return serializeList(node, true);
        case "taskList":
            return serializeList(node, false, true);
        case "codeBlock": {
            const language = node.attrs?.language || "";
            const code = (node.content ?? [])
                .map((child) => child.text ?? "")
                .join("\n");
            return "```" + language + "\n" + code + "\n```";
        }
        case "blockquote":
            return serializeBlocks(node.content)
                .split("\n")
                .map((line) => (line ? `> ${line}` : ">"))
                .join("\n");
        case "horizontalRule":
            return "---";
        case "table":
            return serializeTable(node);
        case "image":
            return recordContentInlineToMarkdown([node]);
        default: {
            if (!node.content || node.content.length === 0) {
                const attrs = node.attrs ?? {};
                const fallback =
                    attrs.label ?? attrs.name ?? attrs.title ?? attrs.text ?? attrs.href ?? attrs.src ?? attrs.url;
                return typeof fallback === "string" ? fallback : node.text ?? "";
            }
            return node.content.some(isBlockNode)
                ? serializeBlocks(node.content)
                : recordContentInlineToMarkdown(node.content);
        }
    }
}

function serializeBlocks(nodes: RecordContentNode[] | undefined): string {
    return (nodes ?? [])
        .map(serializeBlock)
        .filter((block) => block.length > 0)
        .join("\n\n");
}

/**
 * Readable Markdown for the record body. Used as the agent-facing read result
 * and as a human-readable preview after writes. Legacy non-document content is
 * returned as-is if it is already a string.
 */
export function recordContentToMarkdown(content: unknown): string {
    if (typeof content === "string") return content;
    const doc = normalizeRecordContentDoc(content);
    if (!doc) return "";
    return serializeBlocks(doc.content).trim();
}

/** Build the document to persist for an agent-supplied node list. */
export function replaceRecordContentWithNodes(nodes: RecordContentNode[]): RecordContentDoc {
    return nodes.length > 0
        ? { type: "doc", content: nodes }
        : emptyRecordContentDoc();
}

function existingContentNodes(content: unknown): RecordContentNode[] | null {
    if (isRecordContentEmpty(content)) return [];
    const doc = normalizeRecordContentDoc(content);
    if (!doc) return null;
    return [...(doc.content ?? [])];
}

/**
 * Append agent nodes to the existing body. Returns null when the existing body
 * is a legacy shape we cannot safely merge into; callers should then require
 * an explicit replace instead of dropping content.
 */
export function appendRecordContentWithNodes(
    content: unknown,
    nodes: RecordContentNode[]
): RecordContentDoc | null {
    const base = existingContentNodes(content);
    if (base === null) return null;
    if (nodes.length === 0) return replaceRecordContentWithNodes(base);
    if (base.length === 0) return replaceRecordContentWithNodes(nodes);

    while (base.length > 0 && isBlankTextBlock(base[base.length - 1]!)) {
        base.pop();
    }
    return {
        type: "doc",
        content: [...base, ...nodes],
    };
}

/** Prepend agent nodes. Same failure contract as append. */
export function prependRecordContentWithNodes(
    content: unknown,
    nodes: RecordContentNode[]
): RecordContentDoc | null {
    const base = existingContentNodes(content);
    if (base === null) return null;
    if (nodes.length === 0) return replaceRecordContentWithNodes(base);
    if (base.length === 0) return replaceRecordContentWithNodes(nodes);

    while (base.length > 0 && isBlankTextBlock(base[0]!)) {
        base.shift();
    }
    return {
        type: "doc",
        content: [...nodes, ...base],
    };
}
