import { strict as assert } from "node:assert";
import {
    appendRecordContentWithNodes,
    emptyRecordContentDoc,
    isRecordContentEmpty,
    normalizeRecordContentDoc,
    prependRecordContentWithNodes,
    recordContentToMarkdown,
    replaceRecordContentWithNodes,
} from "./recordContent.js";

/**
 * Record body conversion: agent Markdown node lists → stored Tiptap document,
 * and stored Tiptap document → readable Markdown. The record detail drawer's
 * bottom editor is the UI this backs, so a wrong conversion would either lose
 * existing notes or show the agent's text as raw JSON.
 */

const paragraph = (text: string) => ({
    type: "paragraph",
    content: [{ type: "text", text }],
});

// Empty-body detection must ignore whitespace-only paragraphs, otherwise an
// append would leave a blank block at the top of the record.
assert.equal(isRecordContentEmpty(undefined), true);
assert.equal(isRecordContentEmpty(null), true);
assert.equal(isRecordContentEmpty(""), true);
assert.equal(isRecordContentEmpty("   "), true);
assert.equal(isRecordContentEmpty(emptyRecordContentDoc()), true);
assert.equal(
    isRecordContentEmpty({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "  " }] }],
    }),
    true,
    "whitespace-only paragraphs are empty"
);
assert.equal(
    isRecordContentEmpty({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "image", attrs: { src: "x" } }] }],
    }),
    false,
    "an image is content even without text"
);
assert.equal(
    isRecordContentEmpty({ type: "doc", content: [{ type: "unknownThing" }] }),
    false,
    "unknown content is never treated as empty"
);

assert.equal(
    recordContentToMarkdown({
        type: "doc",
        content: [
            {
                type: "heading",
                attrs: { level: 2 },
                content: [{ type: "text", text: "审计结论" }],
            },
            {
                type: "paragraph",
                content: [
                    { type: "text", text: "发现 " },
                    { type: "text", text: "SSH", marks: [{ type: "code" }] },
                    { type: "text", text: " 问题，" },
                    {
                        type: "text",
                        text: "详情",
                        marks: [
                            { type: "bold" },
                            { type: "link", attrs: { href: "https://example.com" } },
                        ],
                    },
                ],
            },
            {
                type: "bulletList",
                content: [
                    {
                        type: "listItem",
                        content: [
                            {
                                type: "paragraph",
                                content: [
                                    { type: "checkbox", attrs: { checked: true } },
                                    { type: "text", text: "修复" },
                                ],
                            },
                        ],
                    },
                    {
                        type: "listItem",
                        content: [paragraph("复核")],
                    },
                ],
            },
            {
                type: "codeBlock",
                attrs: { language: "bash" },
                content: [{ type: "text", text: "ssh -T git@example.com" }],
            },
        ],
    }),
    [
        "## 审计结论",
        "",
        "发现 `SSH` 问题，[**详情**](https://example.com)",
        "",
        "- [x] 修复",
        "- 复核",
        "",
        "```bash",
        "ssh -T git@example.com",
        "```",
    ].join("\n")
);

assert.equal(
    recordContentToMarkdown({
        type: "doc",
        content: [
            {
                type: "table",
                content: [
                    {
                        type: "tableRow",
                        content: [
                            {
                                type: "tableHeader",
                                content: [paragraph("字段")],
                            },
                            {
                                type: "tableHeader",
                                content: [paragraph("结论")],
                            },
                        ],
                    },
                    {
                        type: "tableRow",
                        content: [
                            {
                                type: "tableCell",
                                content: [paragraph("ssh-tool")],
                            },
                            {
                                type: "tableCell",
                                content: [paragraph("所有 success:false 返回被吞")],
                            },
                        ],
                    },
                ],
            },
        ],
    }),
    ["| 字段 | 结论 |", "| --- | --- |", "| ssh-tool | 所有 success:false 返回被吞 |"].join("\n")
);

assert.equal(
    recordContentToMarkdown({
        type: "doc",
        content: [
            {
                type: "orderedList",
                content: [
                    {
                        type: "listItem",
                        content: [paragraph("第一步")],
                    },
                    {
                        type: "listItem",
                        content: [
                            paragraph("第二步"),
                            {
                                type: "bulletList",
                                content: [
                                    {
                                        type: "listItem",
                                        content: [paragraph("子项")],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    }),
    ["1. 第一步", "2. 第二步", "   - 子项"].join("\n"),
    "nested lists keep their indentation"
);

// Legacy string bodies stay readable; unknown shapes must not be silently
// merged into.
assert.equal(recordContentToMarkdown("<p>legacy</p>"), "<p>legacy</p>");
assert.equal(appendRecordContentWithNodes("<p>legacy</p>", [paragraph("新增")]), null);
assert.equal(prependRecordContentWithNodes({ type: "legacy" }, [paragraph("新增")]), null);

assert.deepEqual(normalizeRecordContentDoc([paragraph("a")]), {
    type: "doc",
    content: [paragraph("a")],
});

const added = paragraph("追加的审计说明");

const appendedToEmpty = appendRecordContentWithNodes(
    { type: "doc", content: [{ type: "paragraph" }] },
    [added]
);
assert.deepEqual(
    appendedToEmpty,
    { type: "doc", content: [added] },
    "appending to a blank body drops the placeholder paragraph"
);

const appendedToExisting = appendRecordContentWithNodes(
    {
        type: "doc",
        content: [paragraph("已有内容"), { type: "paragraph" }],
    },
    [added]
);
assert.deepEqual(
    appendedToExisting!.content!.map((node) => recordContentToMarkdown({ type: "doc", content: [node] })),
    ["已有内容", "追加的审计说明"],
    "existing content is preserved and the trailing blank paragraph is reused"
);

const prepended = prependRecordContentWithNodes(
    { type: "doc", content: [{ type: "paragraph" }, paragraph("已有内容")] },
    [added]
);
assert.deepEqual(
    prepended!.content!.map((node) => recordContentToMarkdown({ type: "doc", content: [node] })),
    ["追加的审计说明", "已有内容"],
    "prepending drops a leading blank paragraph"
);

assert.deepEqual(
    appendRecordContentWithNodes(undefined, []),
    { type: "doc", content: [{ type: "paragraph" }] },
    "an empty append on an empty body still yields a valid document"
);

assert.deepEqual(
    replaceRecordContentWithNodes([added]),
    { type: "doc", content: [added] },
    "replace writes the new nodes"
);
assert.deepEqual(replaceRecordContentWithNodes([]), emptyRecordContentDoc());

console.log("recordContent check passed");
