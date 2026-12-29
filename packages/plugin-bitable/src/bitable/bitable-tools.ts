import { z } from "@kn/ui";
import { Editor } from "@kn/editor";
import { parseMarkdownToNodes } from "@kn/common";
import { FieldType, ViewType, ChartType, FieldConfig, ViewConfig, BitableAttrs } from "../types";
import { generateFieldId, generateViewId } from "../utils/id";
import { createRecords, sanitizeRecordValues } from "../utils/record";
import { OPTION_COLORS } from "../utils/colors";
import {
    normalizeOptions,
    normalizeRecordValuesBatch,
    resolveOptionId,
} from "../utils/selectValues";
import {
    findBitableNodes,
    findBitableByIndex,
    updateBitableAttrs,
    buildTitleToIdMap,
    buildFieldsConfig,
    buildDefaultViews,
    processInitialData,
} from "./tools/helpers";
import {
    appendRecordContentWithNodes,
    isRecordContentEmpty,
    prependRecordContentWithNodes,
    recordContentToMarkdown,
    replaceRecordContentWithNodes,
    type RecordContentNode,
} from "../utils/recordContent";

/**
 * Bitable Tool Definitions for AI Agent
 *
 * These tools allow AI agents to:
 * - Query bitable information and data
 * - Manage records (CRUD operations)
 * - Manage fields/columns
 * - Manage views
 * - Insert new bitables
 */

// ============================================================================
// Schema Definitions
// ============================================================================

const FieldTypeEnum = z.enum([
    "text", "number", "select", "multi_select", "date", "checkbox",
    "person", "attachment", "image", "url", "email", "phone", "rating", "progress",
    "formula", "relation", "created_time", "updated_time", "created_by", "updated_by", "auto_number", "id",
]);

const ViewTypeEnum = z.enum(["table", "kanban", "gallery", "calendar", "timeline", "form", "chart"]);

const ChartTypeEnum = z.enum(["bar", "line", "pie", "area", "radar", "scatter", "radial_bar", "donut", "stacked_bar", "stacked_area"]);

const SelectOptionSchema = z.object({
    id: z.string().optional().describe("选项ID，不提供则自动生成"),
    label: z.string().describe("选项显示名称"),
    color: z
        .string()
        .optional()
        .describe(
            `选项颜色，可用调色板色值 ${OPTION_COLORS.join(" / ")}，也接受 red/blue/green/amber/purple/pink/teal/orange/gray 等名称`
        ),
});

const FieldConfigSchema = z.object({
    id: z.string().optional().describe("字段ID，不提供则自动生成"),
    title: z.string().describe("字段标题/列名"),
    type: FieldTypeEnum.describe("字段类型"),
    width: z.number().optional().describe("列宽度，默认150"),
    isShow: z.boolean().optional().describe("是否显示，默认true"),
    options: z.array(SelectOptionSchema).optional().describe("选项列表，用于select/multi_select类型"),
    description: z.string().optional().describe("字段描述"),
});

const RecordDataSchema = z
    .record(z.string(), z.any())
    .describe(
        "记录数据，key为字段ID或字段标题，value为字段值。" +
            "select字段填选项文本或选项ID；multi_select字段填选项文本/选项ID的数组（也接受「前端, 后端」这类分隔字符串）。" +
            "填写的文本若与已有选项匹配（忽略大小写和首尾空格）会自动关联到该选项；未匹配的文本会自动创建为新选项，不会丢数据。"
    );

/** Compact, model-friendly description of options auto-created while writing data. */
function describeCreatedOptions(
    created: Array<{ fieldId: string; fieldTitle: string; option: { id: string; label: string } }>
): Array<{ fieldId: string; fieldTitle: string; optionId: string; optionLabel: string }> {
    return created.map((item) => ({
        fieldId: item.fieldId,
        fieldTitle: item.fieldTitle,
        optionId: item.option.id,
        optionLabel: item.option.label,
    }));
}

// ============================================================================
// Tool Definitions
// ============================================================================

export const bitableTools = [
    // ========================================================================
    // Query Tools
    // ========================================================================
    {
        name: "getBitableList",
        description: "获取文档中所有多维表格的列表信息，包括位置、字段、视图和记录数量",
        inputSchema: z.object({}),
        execute: (editor: Editor) => async () => {
            const bitables = findBitableNodes(editor);

            if (bitables.length === 0) {
                return { success: true, count: 0, message: "文档中没有多维表格", bitables: [] };
            }

            return {
                success: true,
                count: bitables.length,
                bitables: bitables.map((bt, index) => ({
                    index,
                    pos: bt.pos,
                    fieldCount: bt.attrs.fields?.length || 0,
                    viewCount: bt.attrs.views?.length || 0,
                    recordCount: bt.attrs.data?.length || 0,
                    currentView: bt.attrs.currentView,
                    fields: bt.attrs.fields?.map((f) => ({ id: f.id, title: f.title, type: f.type })),
                    views: bt.attrs.views?.map((v) => ({ id: v.id, name: v.name, type: v.type })),
                })),
            };
        },
    },

    {
        name: "getBitableData",
        description: "获取指定多维表格的完整数据，包括字段配置、视图配置和所有记录",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引（从0开始），使用 getBitableList 获取"),
            includeRecords: z.boolean().optional().describe("是否包含记录数据，默认true"),
            recordLimit: z.number().optional().describe("返回的记录数量限制，默认全部"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; includeRecords?: boolean; recordLimit?: number }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const includeRecords = params.includeRecords !== false;
            const records = attrs.data || [];
            const limitedRecords = params.recordLimit ? records.slice(0, params.recordLimit) : records;

            return {
                success: true,
                bitableIndex: params.bitableIndex,
                pos: bitable.pos,
                fields: attrs.fields,
                views: attrs.views,
                currentView: attrs.currentView,
                recordCount: records.length,
                ...(includeRecords && { records: limitedRecords }),
            };
        },
    },

    {
        name: "queryBitableRecords",
        description: "查询多维表格中的记录，支持按字段值筛选",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            filters: z.array(z.object({
                fieldId: z.string().describe("字段ID"),
                operator: z.enum(["equals", "contains", "gt", "lt", "gte", "lte", "isEmpty", "isNotEmpty"]).describe("比较操作符"),
                value: z.any().optional().describe("比较值"),
            })).optional().describe("筛选条件"),
            sortBy: z.object({
                fieldId: z.string().describe("排序字段ID"),
                direction: z.enum(["asc", "desc"]).describe("排序方向"),
            }).optional().describe("排序配置"),
            limit: z.number().optional().describe("返回数量限制"),
        }),
        execute: (editor: Editor) => async (params: {
            bitableIndex: number;
            filters?: Array<{ fieldId: string; operator: string; value?: any }>;
            sortBy?: { fieldId: string; direction: "asc" | "desc" };
            limit?: number;
        }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            let records = [...(bitable.attrs.data || [])];
            const filterFields = new Map((bitable.attrs.fields || []).map((field) => [field.id, field]));

            // Select cells store option ids while callers filter with labels;
            // resolve both sides so "已完成" matches the stored option id. Every
            // other field type keeps the original strict comparison.
            const matchesValue = (stored: any, expected: any, fieldId: string): boolean => {
                const field = filterFields.get(fieldId);
                const isSelectField =
                    field?.type === FieldType.SELECT || field?.type === FieldType.MULTI_SELECT;
                if (!isSelectField || !field) return stored === expected;
                if (String(stored) === String(expected)) return true;
                const expectedId = resolveOptionId(field.options, expected);
                if (!expectedId) return false;
                if (String(stored) === String(expectedId)) return true;
                const storedId = resolveOptionId(field.options, stored);
                return Boolean(storedId) && storedId === expectedId;
            };

            if (params.filters && params.filters.length > 0) {
                records = records.filter((record) =>
                    params.filters!.every((filter) => {
                        const value = record[filter.fieldId];
                        switch (filter.operator) {
                            case "equals":
                                return Array.isArray(value)
                                    ? value.some((item) => matchesValue(item, filter.value, filter.fieldId))
                                    : matchesValue(value, filter.value, filter.fieldId);
                            case "contains":
                                if (Array.isArray(value)) {
                                    return value.some((item) => matchesValue(item, filter.value, filter.fieldId));
                                }
                                if (matchesValue(value, filter.value, filter.fieldId)) return true;
                                return String(value).toLowerCase().includes(String(filter.value).toLowerCase());
                            case "gt": return value > filter.value;
                            case "lt": return value < filter.value;
                            case "gte": return value >= filter.value;
                            case "lte": return value <= filter.value;
                            case "isEmpty": return value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
                            case "isNotEmpty": return !(value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0));
                            default: return true;
                        }
                    })
                );
            }

            if (params.sortBy) {
                records.sort((a, b) => {
                    const aVal = a[params.sortBy!.fieldId];
                    const bVal = b[params.sortBy!.fieldId];
                    const direction = params.sortBy!.direction === "asc" ? 1 : -1;
                    if (aVal < bVal) return -1 * direction;
                    if (aVal > bVal) return 1 * direction;
                    return 0;
                });
            }

            if (params.limit) records = records.slice(0, params.limit);

            return { success: true, totalMatched: records.length, records };
        },
    },

    {
        name: "getBitableRecordContent",
        description:
            "读取多维表格某条记录的正文富文本（记录详情面板底部的编辑区，保存在 record.content，不是表格里的列）。返回 Markdown 便于阅读；正文为空时 hasContent=false。",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            recordId: z
                .union([z.string(), z.number()])
                .describe("记录ID，使用 getBitableData/queryBitableRecords 返回的 records[].id"),
            includeJson: z.boolean().optional().describe("是否附带原始 Tiptap JSON，默认 false"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; recordId: string | number; includeJson?: boolean }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const record = (bitable.attrs.data || []).find(
                (item) => String(item.id) === String(params.recordId)
            );
            if (!record) return { success: false, error: `找不到ID为 ${params.recordId} 的记录` };

            const markdown = recordContentToMarkdown(record.content);
            return {
                success: true,
                recordId: record.id,
                hasContent: !isRecordContentEmpty(record.content),
                markdown,
                ...(params.includeJson && { content: record.content }),
            };
        },
    },

    // ========================================================================
    // Insert Bitable Tools (deduplicated via buildFieldsConfig / buildDefaultViews)
    // ========================================================================
    {
        name: "insertBitable",
        priority: 9, // inserting into the document must never lose the tool ceiling race
        description: '在文档中插入一个新的多维表格，可以指定字段和初始数据。数据的key应使用字段标题（如"名称"、"状态"）',
        inputSchema: z.object({
            fields: z.array(FieldConfigSchema).optional().describe("自定义字段配置，不提供则使用默认字段"),
            initialData: z.array(RecordDataSchema).optional().describe("初始数据记录，key为字段标题"),
            defaultViewType: ViewTypeEnum.optional().describe("默认视图类型，默认为table"),
        }),
        execute: (editor: Editor) => async (params: {
            fields?: Array<{ id?: string; title: string; type: string; width?: number; isShow?: boolean; options?: Array<{ id?: string; label: string; color?: string }>; description?: string }>;
            initialData?: Array<Record<string, any>>;
            defaultViewType?: string;
        }) => {
            const { fields, titleToIdMap } = buildFieldsConfig(params.fields as any);
            const processed = processInitialData(params.initialData, titleToIdMap, fields);
            const defaultViews = buildDefaultViews(processed.fields);

            editor.commands.insertContent({
                type: "bitable",
                attrs: { fields: processed.fields, views: defaultViews, currentView: defaultViews[0]?.id, data: processed.data },
            });

            return {
                success: true,
                message: "多维表格已插入",
                fieldCount: processed.fields.length,
                recordCount: processed.data.length,
                recordIds: processed.data.map((r) => r.id),
                fieldMapping: titleToIdMap,
                ...(processed.createdOptions.length > 0 && {
                    createdOptions: describeCreatedOptions(processed.createdOptions),
                }),
            };
        },
    },

    {
        name: "insertBitableAtPosition",
        priority: 9, // inserting into the document must never lose the tool ceiling race
        description: '在文档的指定位置插入一个新的多维表格，可以指定字段和初始数据。数据的key应使用字段标题（如"名称"、"状态"）',
        inputSchema: z.object({
            position: z.number().describe("插入位置的文档坐标"),
            fields: z.array(FieldConfigSchema).optional().describe("自定义字段配置，不提供则使用默认字段"),
            initialData: z.array(RecordDataSchema).optional().describe("初始数据记录，key为字段标题"),
            defaultViewType: ViewTypeEnum.optional().describe("默认视图类型，默认为table"),
        }),
        execute: (editor: Editor) => async (params: {
            position: number;
            fields?: Array<{ id?: string; title: string; type: string; width?: number; isShow?: boolean; options?: Array<{ id?: string; label: string; color?: string }>; description?: string }>;
            initialData?: Array<Record<string, any>>;
            defaultViewType?: string;
        }) => {
            const { fields, titleToIdMap } = buildFieldsConfig(params.fields as any);
            const processed = processInitialData(params.initialData, titleToIdMap, fields);
            const defaultViews = buildDefaultViews(processed.fields);

            editor.commands.insertContentAt(params.position, {
                type: "bitable",
                attrs: { fields: processed.fields, views: defaultViews, currentView: defaultViews[0]?.id, data: processed.data },
            });

            return {
                success: true,
                message: `多维表格已插入到位置 ${params.position}`,
                fieldCount: processed.fields.length,
                recordCount: processed.data.length,
                recordIds: processed.data.map((r) => r.id),
                fieldMapping: titleToIdMap,
                position: params.position,
                ...(processed.createdOptions.length > 0 && {
                    createdOptions: describeCreatedOptions(processed.createdOptions),
                }),
            };
        },
    },

    // ========================================================================
    // Record Management Tools
    // ========================================================================
    {
        name: "addBitableRecord",
        description: "向多维表格添加一条或多条新记录，数据的key可以使用字段标题或字段ID",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            records: z.array(RecordDataSchema).describe("要添加的记录数据列表，key可以是字段标题或ID"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; records: Array<Record<string, any>> }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const existingData = attrs.data || [];
            const fields = attrs.fields || [];
            const titleToIdMap = buildTitleToIdMap(fields);
            const values = params.records.map((record) => {
                const transformedRecord: Record<string, any> = {};
                Object.entries(record).forEach(([key, value]) => {
                    transformedRecord[titleToIdMap[key] || key] = value;
                });
                return transformedRecord;
            });
            const normalized = normalizeRecordValuesBatch(fields, values, { createMissingOptions: true });
            const newRecords = createRecords(normalized.fields, existingData, normalized.valuesList);
            const newData = [...existingData, ...newRecords];
            updateBitableAttrs(editor, bitable.pos, {
                data: newData,
                // Labels that had no option grew `fields.options`, so persist it too.
                ...(normalized.fields !== fields && { fields: normalized.fields }),
            });

            return {
                success: true,
                addedCount: newRecords.length,
                newRecordIds: newRecords.map((r) => r.id),
                totalRecords: newData.length,
                ...(normalized.createdOptions.length > 0 && {
                    createdOptions: describeCreatedOptions(normalized.createdOptions),
                }),
            };
        },
    },

    {
        name: "updateBitableRecord",
        description:
            "更新多维表格中的记录字段值（表格列），更新数据的key可以使用字段标题或字段ID。记录详情底部的正文富文本请用 updateBitableRecordContent。",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            recordId: z
                .union([z.string(), z.number()])
                .describe("要更新的记录ID，使用 getBitableData/queryBitableRecords 返回的 records[].id"),
            updates: RecordDataSchema.describe("要更新的字段值，key可以是字段标题或ID"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; recordId: string | number; updates: Record<string, any> }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const existingData = attrs.data || [];
            const fields = attrs.fields || [];
            const recordIndex = existingData.findIndex(
                (record) => String(record.id) === String(params.recordId)
            );
            if (recordIndex === -1) return { success: false, error: `找不到ID为 ${params.recordId} 的记录` };

            const titleToIdMap = buildTitleToIdMap(fields);
            const transformedUpdates: Record<string, any> = {};
            Object.entries(params.updates).forEach(([key, value]) => {
                transformedUpdates[titleToIdMap[key] || key] = value;
            });
            // Resolve select labels onto option ids first, so the sanitizer (and
            // the cell renderer) sees ids; unknown labels create their option.
            const normalized = normalizeRecordValuesBatch(fields, [transformedUpdates], {
                createMissingOptions: true,
            });
            const safeUpdates = sanitizeRecordValues(normalized.fields, normalized.valuesList[0] || {});

            const newData = existingData.map((record, idx) =>
                idx === recordIndex ? { ...record, ...safeUpdates, updatedTime: new Date().toISOString() } : record
            );

            updateBitableAttrs(editor, bitable.pos, {
                data: newData,
                ...(normalized.fields !== fields && { fields: normalized.fields }),
            });

            return {
                success: true,
                recordId: params.recordId,
                updatedFields: Object.keys(params.updates),
                ...(normalized.createdOptions.length > 0 && {
                    createdOptions: describeCreatedOptions(normalized.createdOptions),
                }),
            };
        },
    },

    {
        name: "updateBitableRecordContent",
        description:
            "写入多维表格某条记录的正文富文本（记录详情面板底部的编辑区，保存在 record.content，不是表格里的列）。markdown 参数使用 Markdown 文本；mode=replace 覆盖正文（默认，不影响该记录的其他字段），append 追加到现有正文末尾，prepend 插入到正文开头。修改表格列请用 updateBitableRecord。",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            recordId: z
                .union([z.string(), z.number()])
                .describe("记录ID，使用 getBitableData/queryBitableRecords 返回的 records[].id"),
            markdown: z.string().describe("要写入的正文内容，支持 Markdown（标题、列表、代码块、表格、链接等）"),
            mode: z
                .enum(["replace", "append", "prepend"])
                .optional()
                .describe("写入方式，默认 replace"),
        }),
        execute: (editor: Editor) => async (params: {
            bitableIndex: number;
            recordId: string | number;
            markdown: string;
            mode?: "replace" | "append" | "prepend";
        }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const existingData = bitable.attrs.data || [];
            const record = existingData.find(
                (item) => String(item.id) === String(params.recordId)
            );
            if (!record) return { success: false, error: `找不到ID为 ${params.recordId} 的记录` };

            const mode = params.mode || "replace";
            const nodes = parseMarkdownToNodes(params.markdown) as RecordContentNode[];
            const nextContent =
                mode === "replace"
                    ? replaceRecordContentWithNodes(nodes)
                    : mode === "append"
                      ? appendRecordContentWithNodes(record.content, nodes)
                      : prependRecordContentWithNodes(record.content, nodes);
            if (!nextContent) {
                return {
                    success: false,
                    error: "该记录现有正文不是标准 Tiptap 文档，无法安全追加；请先用 mode=replace 覆盖正文",
                };
            }

            const updatedTime = new Date().toISOString();
            const newData = existingData.map((item) =>
                String(item.id) === String(record.id)
                    ? { ...item, content: nextContent, updatedTime }
                    : item
            );
            if (!updateBitableAttrs(editor, bitable.pos, { data: newData })) {
                return { success: false, error: "写入失败：多维表格节点已不存在" };
            }

            // Read the stored value back so the result reflects what the editor
            // will render, not just what this call intended to write.
            const stored = newData.find((item) => String(item.id) === String(record.id));
            const storedMarkdown = recordContentToMarkdown(stored?.content);
            return {
                success: true,
                recordId: record.id,
                mode,
                hasContent: !isRecordContentEmpty(stored?.content),
                characters: storedMarkdown.length,
                preview:
                    storedMarkdown.length > 200
                        ? `${storedMarkdown.slice(0, 200)}…`
                        : storedMarkdown,
                updatedTime,
            };
        },
    },

    {
        name: "deleteBitableRecords",
        description: "删除多维表格中的一条或多条记录",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            recordIds: z
                .array(z.union([z.string(), z.number()]))
                .describe("要删除的记录ID列表，使用 records[].id"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; recordIds: (string | number)[] }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const existingData = bitable.attrs.data || [];
            const recordIdsSet = new Set(params.recordIds.map((id) => String(id)));
            const newData = existingData.filter((r: any) => !recordIdsSet.has(String(r.id)));
            const deletedCount = existingData.length - newData.length;

            updateBitableAttrs(editor, bitable.pos, { data: newData });

            return { success: true, deletedCount, remainingRecords: newData.length };
        },
    },

    // ========================================================================
    // Field Management Tools
    // ========================================================================
    {
        name: "addBitableField",
        description: "向多维表格添加新字段/列",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            field: FieldConfigSchema.describe("字段配置"),
        }),
        execute: (editor: Editor) => async (params: {
            bitableIndex: number;
            field: { id?: string; title: string; type: string; width?: number; isShow?: boolean; options?: Array<{ id?: string; label: string; color?: string }>; description?: string };
        }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const fieldId = params.field.id || generateFieldId();
            const options = params.field.options ? normalizeOptions(params.field.options) : undefined;

            const newField: FieldConfig = {
                id: fieldId,
                title: params.field.title,
                type: params.field.type as FieldType,
                width: params.field.width || 150,
                isShow: params.field.isShow !== false,
                ...(options && { options }),
                ...(params.field.description && { description: params.field.description }),
            };

            updateBitableAttrs(editor, bitable.pos, { fields: [...(attrs.fields || []), newField] });

            return {
                success: true,
                fieldId,
                fieldTitle: params.field.title,
                fieldType: params.field.type,
                ...(options && { options: options.map((option) => ({ id: option.id, label: option.label })) }),
            };
        },
    },

    {
        name: "updateBitableField",
        description: "更新多维表格的字段配置",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            fieldId: z.string().describe("字段ID"),
            updates: z.object({
                title: z.string().optional().describe("新标题"),
                width: z.number().optional().describe("新宽度"),
                isShow: z.boolean().optional().describe("是否显示"),
                options: z.array(SelectOptionSchema).optional().describe("新选项列表"),
                description: z.string().optional().describe("字段描述"),
            }).describe("要更新的属性"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; fieldId: string; updates: Partial<FieldConfig> }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const fieldIndex = attrs.fields?.findIndex((f) => f.id === params.fieldId);
            if (fieldIndex === undefined || fieldIndex === -1) return { success: false, error: `找不到ID为 ${params.fieldId} 的字段` };

            const currentField = attrs.fields![fieldIndex];
            const updates: Partial<FieldConfig> = { ...params.updates };
            if (updates.options) {
                // Keep the ids of options whose label is unchanged: record values
                // already reference them, and losing the id empties those cells.
                updates.options = normalizeOptions(updates.options, currentField.options || []);
            }

            const newFields = attrs.fields!.map((field, idx) =>
                idx === fieldIndex ? { ...field, ...updates } : field
            );

            updateBitableAttrs(editor, bitable.pos, { fields: newFields });

            return {
                success: true,
                fieldId: params.fieldId,
                updatedProperties: Object.keys(params.updates),
                ...(updates.options && {
                    options: updates.options.map((option) => ({ id: option.id, label: option.label })),
                }),
            };
        },
    },

    {
        name: "deleteBitableField",
        description: "删除多维表格的字段/列（ID字段不可删除）",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            fieldId: z.string().describe("要删除的字段ID"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; fieldId: string }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const field = attrs.fields?.find((f) => f.id === params.fieldId);
            if (!field) return { success: false, error: `找不到ID为 ${params.fieldId} 的字段` };
            if (field.type === FieldType.ID) return { success: false, error: "ID字段不可删除" };

            const newFields = attrs.fields!.filter((f) => f.id !== params.fieldId);
            const newData = (attrs.data || []).map((record: any) => {
                const { [params.fieldId]: _, ...rest } = record;
                return rest;
            });

            updateBitableAttrs(editor, bitable.pos, { fields: newFields, data: newData });

            return { success: true, deletedFieldId: params.fieldId, deletedFieldTitle: field.title };
        },
    },

    // ========================================================================
    // View Management Tools
    // ========================================================================
    {
        name: "addBitableView",
        description: "向多维表格添加新视图",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            viewType: ViewTypeEnum.describe("视图类型"),
            viewName: z.string().optional().describe("视图名称，不提供则使用默认名称"),
            config: z.object({
                kanbanGroupByField: z.string().optional().describe("看板视图分组字段ID"),
                calendarDateField: z.string().optional().describe("日历视图日期字段ID"),
                timelineStartField: z.string().optional().describe("甘特图开始日期字段ID"),
                timelineEndField: z.string().optional().describe("甘特图结束日期字段ID"),
                chartType: ChartTypeEnum.optional().describe("图表类型"),
                chartXField: z.string().optional().describe("图表X轴字段ID"),
                chartAggregation: z.enum(["sum", "count", "avg", "min", "max"]).optional().describe("聚合方式"),
            }).optional().describe("视图特定配置"),
        }),
        execute: (editor: Editor) => async (params: {
            bitableIndex: number;
            viewType: string;
            viewName?: string;
            config?: { kanbanGroupByField?: string; calendarDateField?: string; timelineStartField?: string; timelineEndField?: string; chartType?: string; chartXField?: string; chartAggregation?: string };
        }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const viewId = generateViewId();
            const viewType = params.viewType as ViewType;

            const viewTypeNames: Record<ViewType, string> = {
                [ViewType.TABLE]: "表格视图",
                [ViewType.KANBAN]: "看板视图",
                [ViewType.GALLERY]: "画廊视图",
                [ViewType.CALENDAR]: "日历视图",
                [ViewType.TIMELINE]: "甘特图视图",
                [ViewType.FORM]: "表单视图",
                [ViewType.CHART]: "图表视图",
            };

            const newView: ViewConfig = {
                id: viewId,
                name: params.viewName || viewTypeNames[viewType] || "新视图",
                type: viewType,
                filters: [], sorts: [], groups: [], hiddenFields: [], fieldOrder: [],
            };

            if (viewType === ViewType.KANBAN && params.config?.kanbanGroupByField) {
                newView.kanbanConfig = { groupByField: params.config.kanbanGroupByField };
            } else if (viewType === ViewType.CALENDAR && params.config?.calendarDateField) {
                newView.calendarConfig = { dateField: params.config.calendarDateField };
            } else if (viewType === ViewType.TIMELINE) {
                newView.timelineConfig = {
                    startDateField: params.config?.timelineStartField || "dueDate",
                    endDateField: params.config?.timelineEndField,
                    scaleUnit: "day",
                };
            } else if (viewType === ViewType.CHART) {
                newView.chartConfig = {
                    chartType: (params.config?.chartType as ChartType) || ChartType.BAR,
                    xAxisField: params.config?.chartXField || "",
                    yAxisFields: [],
                    aggregation: (params.config?.chartAggregation as any) || "count",
                    showLegend: true,
                    showGrid: true,
                };
            } else if (viewType === ViewType.GALLERY) {
                newView.galleryConfig = { coverField: "", fitType: "cover", cardSize: "medium" };
            }

            updateBitableAttrs(editor, bitable.pos, { views: [...(attrs.views || []), newView], currentView: viewId });

            return { success: true, viewId, viewName: newView.name, viewType: params.viewType };
        },
    },

    {
        name: "updateBitableView",
        description: "更新多维表格的视图配置",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            viewId: z.string().describe("视图ID"),
            updates: z.object({
                name: z.string().optional().describe("视图名称"),
                hiddenFields: z.array(z.string()).optional().describe("隐藏的字段ID列表"),
                fieldOrder: z.array(z.string()).optional().describe("字段显示顺序"),
            }).describe("要更新的属性"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; viewId: string; updates: Partial<ViewConfig> }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const viewIndex = attrs.views?.findIndex((v) => v.id === params.viewId);
            if (viewIndex === undefined || viewIndex === -1) return { success: false, error: `找不到ID为 ${params.viewId} 的视图` };

            const newViews = attrs.views!.map((view, idx) =>
                idx === viewIndex ? { ...view, ...params.updates } : view
            );

            updateBitableAttrs(editor, bitable.pos, { views: newViews });

            return { success: true, viewId: params.viewId, updatedProperties: Object.keys(params.updates) };
        },
    },

    {
        name: "deleteBitableView",
        description: "删除多维表格的视图（至少保留一个视图）",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            viewId: z.string().describe("要删除的视图ID"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; viewId: string }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            if ((attrs.views?.length || 0) <= 1) return { success: false, error: "至少需要保留一个视图" };

            const viewToDelete = attrs.views?.find((v) => v.id === params.viewId);
            if (!viewToDelete) return { success: false, error: `找不到ID为 ${params.viewId} 的视图` };

            const newViews = attrs.views!.filter((v) => v.id !== params.viewId);
            const newCurrentView = attrs.currentView === params.viewId ? newViews[0]?.id : attrs.currentView;

            updateBitableAttrs(editor, bitable.pos, { views: newViews, currentView: newCurrentView });

            return { success: true, deletedViewId: params.viewId, deletedViewName: viewToDelete.name, remainingViews: newViews.length };
        },
    },

    {
        name: "switchBitableView",
        description: "切换多维表格的当前视图",
        inputSchema: z.object({
            bitableIndex: z.number().describe("多维表格索引"),
            viewId: z.string().describe("要切换到的视图ID"),
        }),
        execute: (editor: Editor) => async (params: { bitableIndex: number; viewId: string }) => {
            const bitable = findBitableByIndex(editor, params.bitableIndex);
            if (!bitable) return { success: false, error: `找不到索引为 ${params.bitableIndex} 的多维表格` };

            const { attrs } = bitable;
            const view = attrs.views?.find((v) => v.id === params.viewId);
            if (!view) return { success: false, error: `找不到ID为 ${params.viewId} 的视图` };

            updateBitableAttrs(editor, bitable.pos, { currentView: params.viewId });

            return { success: true, currentViewId: params.viewId, currentViewName: view.name, currentViewType: view.type };
        },
    },
];
