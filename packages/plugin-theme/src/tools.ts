/**
 * Agent tools for the theme plugin.
 *
 * The color-scheme engine lives in `@kn/ui` and is renderer-local. These tools are the
 * agent-facing surface over it: read the current scheme, derive a complete accessible
 * palette from a seed color, and (with user approval) save/select custom themes or
 * override the primary color.
 */

import type { AgentToolDefinition } from "@kn/common"
import {
    ACCENT_SWATCHES,
    MANAGED_VARS,
    addOrUpdateCustomTheme,
    checkThemeContrast,
    customThemeIdForName,
    deriveThemeFromBase,
    getAllPresets,
    getColorScheme,
    isValidHslTriple,
    removeCustomTheme,
    resolvePreset,
    sanitizeColorVars,
    selectPreset,
    setAccentOverride,
    z,
} from "@kn/ui"
import type { ColorVars, ResolvedMode, ThemePreset } from "@kn/ui"

function currentMode(): ResolvedMode {
    if (typeof document === "undefined") return "light"
    return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

function summarizePreset(preset: ThemePreset, includeVars: boolean) {
    return {
        id: preset.id,
        name: preset.name,
        custom: Boolean(preset.custom),
        swatch: preset.swatch,
        ...(includeVars
            ? {
                  light: sanitizeColorVars(preset.light),
                  dark: sanitizeColorVars(preset.dark),
              }
            : {}),
    }
}

/** Validate a `{ "--var": "h s% l%" }` map with actionable errors. */
function validateVars(
    input: unknown,
    mode: "light" | "dark"
): { vars: ColorVars; errors: string[] } {
    const vars: ColorVars = {}
    const errors: string[] = []
    if (input === undefined || input === null) return { vars, errors }
    if (typeof input !== "object" || Array.isArray(input)) {
        errors.push(`${mode} 必须是变量名到 HSL 值的对象`)
        return { vars, errors }
    }
    for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
        if (!MANAGED_VARS.includes(name)) {
            errors.push(`不支持的变量 "${name}"`)
            continue
        }
        if (typeof value !== "string" || !isValidHslTriple(value)) {
            errors.push(`变量 "${name}" 的值必须是 HSL 三元组，例如 "211 90% 48%"`)
            continue
        }
        vars[name] = value.trim()
    }
    return { vars, errors }
}

function errorResult(error: unknown) {
    return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
    }
}

const GET_THEME_SCHEME: AgentToolDefinition = {
    name: "getThemeScheme",
    description:
        "读取当前界面主题配色：当前预设与主色覆盖、当前浅色/深色变量、全部可选预设、可用主色和可管理的 CSS 变量名。想更换主题前先调用它。",
    inputSchema: z.object({
        includeVars: z
            .boolean()
            .optional()
            .describe("是否同时返回每个预设的完整浅色/深色变量，默认 false"),
    }),
    readOnly: true,
    priority: 6,
    scope: "any",
    create: () => async (params: { includeVars?: boolean } = {}) => {
        const scheme = getColorScheme()
        const active = resolvePreset(scheme.presetId, scheme)
        const includeVars = params.includeVars === true
        const mode = currentMode()
        const activeVars = sanitizeColorVars(mode === "dark" ? active.dark : active.light)
        return {
            ok: true,
            mode,
            scheme: {
                presetId: scheme.presetId,
                accent: scheme.accent ?? null,
            },
            activePreset: {
                ...summarizePreset(active, includeVars),
                vars: activeVars,
                contrast: checkThemeContrast(activeVars),
            },
            presets: getAllPresets(scheme).map((preset) => summarizePreset(preset, includeVars)),
            accentSwatches: ACCENT_SWATCHES,
            managedVars: MANAGED_VARS,
            notes: [
                "所有变量值都是 HSL 三元组（h s% l%），会按浅色/深色模式分别应用。",
                "内置预设只改主色相关变量；自定义主题可以覆盖 managedVars 中的任意变量。",
            ],
        }
    },
}

const DERIVE_THEME_PALETTE: AgentToolDefinition = {
    name: "deriveThemePalette",
    description:
        "只计算、不应用：根据一个种子色生成完整的浅色+深色主题（背景、文字、主色、强调色、侧栏、图表色等）并返回 WCAG 对比度报告。用于预览、微调或核对可读性；确认后可把返回的 light/dark 传给 saveCustomTheme，或直接调用 applyGeneratedTheme。",
    inputSchema: z.object({
        name: z.string().describe("主题名称（中文即可），例如「雨夜森林」"),
        base: z.string().describe('种子色：hex（如 "#2383e2"）或 HSL 三元组（如 "211 90% 48%"）'),
        harmony: z
            .enum(["analogous", "complementary", "triadic"])
            .optional()
            .describe("图表色的配色关系，默认 analogous（邻近色）"),
        light: z
            .record(z.string(), z.string())
            .optional()
            .describe("浅色模式的额外覆盖，如 { \"--background\": \"40 20% 97%\" }"),
        dark: z
            .record(z.string(), z.string())
            .optional()
            .describe("深色模式的额外覆盖"),
    }),
    readOnly: true,
    priority: 5,
    scope: "any",
    create: () => async (params: {
        name?: string
        base?: string
        harmony?: "analogous" | "complementary" | "triadic"
        light?: Record<string, string>
        dark?: Record<string, string>
    } = {}) => {
        try {
            if (!params.base) return { ok: false, error: "缺少种子色 base" }
            const derived = deriveThemeFromBase({
                name: params.name || "自定义主题",
                base: params.base,
                harmony: params.harmony,
                light: params.light,
                dark: params.dark,
            })
            return {
                ok: true,
                theme: derived.theme,
                lightChecks: derived.lightChecks,
                darkChecks: derived.darkChecks,
                warnings: derived.warnings,
            }
        } catch (error) {
            return errorResult(error)
        }
    },
}

const APPLY_GENERATED_THEME: AgentToolDefinition = {
    name: "applyGeneratedTheme",
    description:
        "一步生成并应用一套自定义主题：根据种子色派生完整浅色/深色配色，保存为自定义主题并立即选中生效（会清除旧的主色覆盖）。适合用户描述氛围（如「雨夜森林」「日落海边」）时直接使用。写入操作需要用户批准。",
    inputSchema: z.object({
        name: z.string().describe("主题名称，例如「雨夜森林」"),
        base: z.string().describe('种子色：hex（如 "#2383e2"）或 HSL 三元组（如 "211 90% 48%"）'),
        harmony: z
            .enum(["analogous", "complementary", "triadic"])
            .optional()
            .describe("图表色的配色关系，默认 analogous"),
        light: z
            .record(z.string(), z.string())
            .optional()
            .describe("浅色模式的额外覆盖；键必须在 managedVars 中，值为 HSL 三元组"),
        dark: z
            .record(z.string(), z.string())
            .optional()
            .describe("深色模式的额外覆盖"),
        select: z
            .boolean()
            .optional()
            .describe("是否立即切换到这个主题，默认 true"),
    }),
    priority: 6,
    scope: "any",
    create: () => async (params: {
        name?: string
        base?: string
        harmony?: "analogous" | "complementary" | "triadic"
        light?: Record<string, string>
        dark?: Record<string, string>
        select?: boolean
    } = {}) => {
        try {
            if (!params.base) return { ok: false, error: "缺少种子色 base" }
            const derived = deriveThemeFromBase({
                name: params.name || "自定义主题",
                base: params.base,
                harmony: params.harmony,
                light: params.light,
                dark: params.dark,
            })
            const saved = addOrUpdateCustomTheme(derived.theme, {
                select: params.select !== false,
            })
            if (!saved) {
                return {
                    ok: false,
                    error: "主题校验失败：需要至少一个合法的浅色或深色变量",
                }
            }
            return {
                ok: true,
                applied: params.select !== false,
                themeId: saved.id,
                name: saved.name,
                swatch: saved.swatch,
                lightChecks: derived.lightChecks,
                darkChecks: derived.darkChecks,
                warnings: derived.warnings,
                message:
                    params.select !== false
                        ? `已生成并应用自定义主题「${saved.name}」。`
                        : `已保存自定义主题「${saved.name}」，但未切换当前主题。`,
            }
        } catch (error) {
            return errorResult(error)
        }
    },
}

const SAVE_CUSTOM_THEME: AgentToolDefinition = {
    name: "saveCustomTheme",
    description:
        "保存（新建或覆盖同名）一套自定义主题并立即应用。只需提供想覆盖的变量；未提供的 light/dark 部分沿用同名的现有主题。适合精细手工配色（先 deriveThemePalette 预览再微调）。写入操作需要用户批准。",
    inputSchema: z.object({
        name: z.string().describe("主题名称；同名主题会被覆盖"),
        light: z
            .record(z.string(), z.string())
            .optional()
            .describe("浅色模式变量（HSL 三元组）；省略则沿用同名主题原有的浅色变量"),
        dark: z
            .record(z.string(), z.string())
            .optional()
            .describe("深色模式变量（HSL 三元组）；省略则沿用同名主题原有的深色变量"),
    }),
    priority: 4,
    scope: "any",
    create: () => async (params: {
        name?: string
        light?: Record<string, string>
        dark?: Record<string, string>
    } = {}) => {
        const name = (params.name || "").trim().slice(0, 60)
        if (!name) return { ok: false, error: "缺少主题名称 name" }
        const lightResult = validateVars(params.light, "light")
        const darkResult = validateVars(params.dark, "dark")
        const errors = [...lightResult.errors, ...darkResult.errors]
        if (errors.length) return { ok: false, errors, error: errors.join("；") }

        const id = customThemeIdForName(name)
        const existing = getColorScheme().customThemes?.find((theme) => theme.id === id)
        const light = params.light !== undefined ? lightResult.vars : existing?.light ?? {}
        const dark = params.dark !== undefined ? darkResult.vars : existing?.dark ?? {}
        if (!Object.keys(light).length && !Object.keys(dark).length) {
            return {
                ok: false,
                error: "light / dark 至少提供一个带合法变量的配色（不能是空主题）",
            }
        }

        const swatchBg =
            light["--background"] || dark["--background"] || existing?.swatch.bg || "0 0% 100%"
        const swatchPrimary =
            light["--primary"] || dark["--primary"] || existing?.swatch.primary || "30 6% 16%"
        const saved = addOrUpdateCustomTheme(
            {
                id,
                name,
                swatch: { bg: swatchBg, primary: swatchPrimary },
                light,
                dark,
                custom: true,
            },
            { select: true }
        )
        if (!saved) {
            return { ok: false, error: "主题校验失败：没有合法的可管理变量" }
        }
        const lightChecks = checkThemeContrast(saved.light)
        const darkChecks = checkThemeContrast(saved.dark)
        return {
            ok: true,
            applied: true,
            themeId: saved.id,
            name: saved.name,
            swatch: saved.swatch,
            lightChecks,
            darkChecks,
            warnings: [
                ...lightChecks.filter((check) => !check.ok).map((check) => `浅色模式「${check.label}」对比度不足`),
                ...darkChecks.filter((check) => !check.ok).map((check) => `深色模式「${check.label}」对比度不足`),
            ],
            message: `已保存并应用自定义主题「${saved.name}」。`,
        }
    },
}

const SELECT_THEME_PRESET: AgentToolDefinition = {
    name: "selectThemePreset",
    description:
        "切换到指定预设（内置预设或已保存的自定义主题）。会清除主色覆盖，让所选主题完整生效。用户明确点名某个预设时使用。",
    inputSchema: z.object({
        presetId: z
            .string()
            .describe("预设 id（可用 getThemeScheme 获取），如 default、ocean、forest、sunset、violet 或 custom-…"),
    }),
    priority: 4,
    scope: "any",
    create: () => async (params: { presetId?: string } = {}) => {
        const presetId = typeof params.presetId === "string" ? params.presetId.trim() : ""
        if (!presetId) return { ok: false, error: "缺少 presetId" }
        const before = getColorScheme()
        const known = getAllPresets(before).find((preset) => preset.id === presetId)
        if (!known) {
            return {
                ok: false,
                error: `找不到预设 "${presetId}"。可用：${getAllPresets(before)
                    .map((preset) => preset.id)
                    .join(", ")}`,
            }
        }
        selectPreset(presetId)
        return {
            ok: true,
            applied: true,
            presetId,
            name: known.name,
            accentCleared: Boolean(before.accent),
            message: `已切换到「${known.name}」配色。`,
        }
    },
}

const SET_THEME_ACCENT: AgentToolDefinition = {
    name: "setThemeAccent",
    description:
        "设置或清除主色覆盖（按钮、链接、高亮、侧边栏主色）。接受 hex（#2383e2）或 HSL 三元组（211 90% 48%）；传 null 恢复当前预设主色。只改主色、保留当前预设的其他配色。",
    inputSchema: z.object({
        accent: z
            .union([z.string(), z.null()])
            .describe("新的主色（hex 或 HSL 三元组）；传 null 清除覆盖"),
    }),
    priority: 4,
    scope: "any",
    create: () => async (params: { accent?: string | null } = {}) => {
        if (params.accent === undefined) {
            return { ok: false, error: "缺少 accent；要清除覆盖请传 null" }
        }
        const result = setAccentOverride(params.accent)
        if (result === undefined) {
            return {
                ok: false,
                error: `无法解析颜色 "${String(params.accent)}"。请使用 hex 或 HSL 三元组。`,
            }
        }
        return {
            ok: true,
            applied: true,
            accent: result,
            cleared: result === null,
            message:
                result === null
                    ? "已清除主色覆盖，恢复当前预设主色。"
                    : `已将主色改为 ${result}。`,
        }
    },
}

const DELETE_CUSTOM_THEME: AgentToolDefinition = {
    name: "deleteCustomTheme",
    description: "删除一个自定义主题。若它正在使用则回退到默认预设；内置预设不能删除。",
    inputSchema: z.object({
        id: z.string().describe("自定义主题 id（custom-…）"),
    }),
    priority: 3,
    scope: "any",
    create: () => async (params: { id?: string } = {}) => {
        const id = typeof params.id === "string" ? params.id.trim() : ""
        if (!id) return { ok: false, error: "缺少自定义主题 id" }
        const scheme = getColorScheme()
        const target = scheme.customThemes?.find((theme) => theme.id === id)
        if (!target) {
            return { ok: false, error: `找不到自定义主题 "${id}"（内置预设不能删除）` }
        }
        const wasActive = scheme.presetId === id
        removeCustomTheme(id)
        const after = getColorScheme()
        return {
            ok: true,
            removed: id,
            name: target.name,
            wasActive,
            presetId: after.presetId,
            message: wasActive
                ? `已删除自定义主题「${target.name}」并回退到默认预设。`
                : `已删除自定义主题「${target.name}」。`,
        }
    },
}

export const themeTools: AgentToolDefinition[] = [
    GET_THEME_SCHEME,
    DERIVE_THEME_PALETTE,
    APPLY_GENERATED_THEME,
    SAVE_CUSTOM_THEME,
    SELECT_THEME_PRESET,
    SET_THEME_ACCENT,
    DELETE_CUSTOM_THEME,
]
