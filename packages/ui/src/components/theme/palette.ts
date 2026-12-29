/**
 * Full-palette generation from a single seed color.
 *
 * The built-in presets only recolour the brand surfaces. Custom themes (including the
 * ones the theme agent designs) may override every managed variable, light and dark.
 * This module turns one seed into a complete, readable pair of palettes and reports WCAG
 * contrast so an agent can verify its design before applying it.
 */

import {
    bestForeground,
    contrastRatio,
    formatHsl,
    isValidHslTriple,
    parseColor,
    parseHslTriple,
    type Hsl,
} from "./color-math"
import {
    MANAGED_VARS,
    customThemeIdForName,
    type ColorVars,
    type ThemePreset,
} from "./color-scheme"

export type ThemeHarmony = "analogous" | "complementary" | "triadic"

export interface ContrastCheck {
    /** Human-readable pair, e.g. "主按钮文字". */
    label: string
    foregroundVar: string
    backgroundVar: string
    ratio: number | null
    /** Minimum WCAG ratio for normal text. */
    required: number
    ok: boolean
}

export interface DerivedTheme {
    theme: ThemePreset
    lightChecks: ContrastCheck[]
    darkChecks: ContrastCheck[]
    warnings: string[]
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value))
}

/** WCAG checks for every foreground/background pair a theme can define. */
const CONTRAST_PAIRS: Array<[string, string, string]> = [
    ["主按钮文字", "--primary-foreground", "--primary"],
    ["强调色文字", "--accent-foreground", "--accent"],
    ["正文", "--foreground", "--background"],
    ["卡片文字", "--card-foreground", "--card"],
    ["弱化文字", "--muted-foreground", "--background"],
    ["浮层文字", "--popover-foreground", "--popover"],
    ["次级按钮文字", "--secondary-foreground", "--secondary"],
    ["侧栏文字", "--sidebar-foreground", "--sidebar-background"],
]

/**
 * Check the pairs that are actually defined by `vars` (partial themes inherit the rest
 * from globals.css, so undefined pairs are skipped rather than guessed).
 */
export function checkThemeContrast(vars: ColorVars): ContrastCheck[] {
    const checks: ContrastCheck[] = []
    for (const [label, foregroundVar, backgroundVar] of CONTRAST_PAIRS) {
        const foreground = vars[foregroundVar]
        const background = vars[backgroundVar]
        if (!foreground || !background) continue
        const ratio = contrastRatio(foreground, background)
        checks.push({
            label,
            foregroundVar,
            backgroundVar,
            ratio,
            required: 4.5,
            ok: ratio !== null && ratio >= 4.5,
        })
    }
    return checks
}

function collectWarnings(mode: "light" | "dark", checks: ContrastCheck[]): string[] {
    const modeName = mode === "light" ? "浅色" : "深色"
    return checks
        .filter((check) => !check.ok)
        .map((check) => {
            const ratio = check.ratio === null ? "无法计算" : check.ratio.toFixed(2)
            return `${modeName}模式「${check.label}」对比度 ${ratio}，低于 ${check.required}（${check.foregroundVar} / ${check.backgroundVar}）`
        })
}

/** Reject unknown variables and non-HSL values with an actionable message. */
function applyOverrides(base: ColorVars, overrides: unknown, mode: string): ColorVars {
    if (overrides === undefined || overrides === null) return base
    if (typeof overrides !== "object" || Array.isArray(overrides)) {
        throw new Error(`${mode} overrides 必须是变量名到 HSL 值的对象`)
    }
    const out = { ...base }
    for (const [name, value] of Object.entries(overrides as Record<string, unknown>)) {
        if (!MANAGED_VARS.includes(name)) {
            throw new Error(
                `不支持的变量 "${name}"。可用变量：${MANAGED_VARS.join(", ")}`
            )
        }
        if (typeof value !== "string" || !isValidHslTriple(value)) {
            throw new Error(`变量 "${name}" 的值必须是 HSL 三元组，例如 "211 90% 48%"`)
        }
        out[name] = formatHsl(parseHslTriple(value)!)
    }
    return out
}

/**
 * Darken (light mode) or lighten (dark mode) a background until its best foreground
 * reaches WCAG AA. A mid-tone saturated seed can otherwise leave both white and dark
 * text below 4.5.
 */
function ensureReadableBackground(hsl: Hsl, mode: "light" | "dark"): string {
    const step = mode === "light" ? -3 : 3
    let candidate: Hsl = { ...hsl }
    for (let i = 0; i <= 12; i++) {
        const value = formatHsl(candidate)
        const best = bestForeground(value)
        const ratio = contrastRatio(value, best) ?? 0
        if (ratio >= 4.5) return value
        candidate = { ...candidate, l: clamp(candidate.l + step, 5, 95) }
    }
    return formatHsl(hsl)
}

function chartHues(hue: number, harmony: ThemeHarmony): number[] {
    switch (harmony) {
        case "complementary":
            return [hue, hue + 180, hue + 150, hue + 210, hue + 30]
        case "triadic":
            return [hue, hue + 120, hue + 240, hue + 60, hue + 300]
        case "analogous":
        default:
            return [hue, hue + 28, hue - 28, hue + 56, hue - 56]
    }
}

export interface DeriveThemeInput {
    name: string
    /** Seed color as `#rrggbb` (or `#rgb`) or an HSL triple. */
    base: string
    /** Chart-color relationship. Defaults to `analogous`. */
    harmony?: ThemeHarmony
    /** Extra/overriding light-mode variables (must be managed vars with HSL values). */
    light?: Record<string, string>
    /** Extra/overriding dark-mode variables (must be managed vars with HSL values). */
    dark?: Record<string, string>
}

/**
 * Build a complete light + dark palette from a seed color. The seed's hue drives the
 * whole family; its saturation is respected so a neutral seed yields a neutral theme.
 * Throws with a readable message when the seed or an override is invalid.
 */
export function deriveThemeFromBase(input: DeriveThemeInput): DerivedTheme {
    const baseHslString = parseColor(input.base)
    if (!baseHslString) {
        throw new Error('无法解析颜色。请使用 "#rrggbb" 或 HSL 三元组（例如 "211 90% 48%"）')
    }
    const base = parseHslTriple(baseHslString)!
    const name = (input.name || "自定义主题").trim().slice(0, 60) || "自定义主题"
    const harmony: ThemeHarmony = input.harmony || "analogous"
    const neutral = base.s < 8

    const hue = base.h
    const sLight = neutral ? clamp(base.s, 0, 8) : clamp(base.s, 38, 88)
    const sDark = neutral ? clamp(base.s, 0, 8) : clamp(base.s, 35, 80)

    const lightPrimary = ensureReadableBackground(
        { h: hue, s: sLight, l: clamp(base.l, 34, 52) },
        "light"
    )
    const darkPrimary = ensureReadableBackground(
        { h: hue, s: sDark, l: clamp(base.l + 18, 58, 72) },
        "dark"
    )

    const chartLight = chartHues(hue, harmony).map((h, index) =>
        formatHsl({
            h,
            s: neutral ? clamp(sLight, 8, 20) : clamp(sLight, 42, 72),
            l: index === 0 ? 52 : [52, 56, 50, 60, 48][index],
        })
    )
    const chartDark = chartHues(hue, harmony).map((h, index) =>
        formatHsl({
            h,
            s: neutral ? clamp(sDark, 8, 22) : clamp(sDark, 42, 76),
            l: index === 0 ? 64 : [64, 68, 62, 70, 60][index],
        })
    )

    const lightBg = formatHsl({ h: hue, s: neutral ? 0 : clamp(sLight, 10, 30), l: 98 })
    const lightFg = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 8, 18), l: 16 })
    const lightCard = formatHsl({ h: hue, s: neutral ? 0 : clamp(sLight, 4, 14), l: 100 })
    const lightSecondary = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 8, 18), l: 95 })
    const lightSecondaryFg = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 8, 20), l: 22 })
    const lightMuted = formatHsl({ h: hue, s: neutral ? 3 : clamp(sLight, 6, 14), l: 96 })
    const lightMutedFg = formatHsl({ h: hue, s: neutral ? 3 : clamp(sLight, 4, 10), l: 42 })
    const lightAccent = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 10, 48), l: 92 })
    const lightAccentFg = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 12, 55), l: 28 })
    const lightBorder = formatHsl({ h: hue, s: neutral ? 4 : clamp(sLight, 6, 16), l: 89 })

    const darkBg = formatHsl({ h: hue, s: neutral ? 0 : clamp(sDark, 8, 20), l: 9 })
    const darkFg = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 4, 10), l: 88 })
    const darkCard = formatHsl({ h: hue, s: neutral ? 0 : clamp(sDark, 6, 16), l: 11 })
    const darkPopover = formatHsl({ h: hue, s: neutral ? 0 : clamp(sDark, 6, 16), l: 13 })
    const darkSecondary = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 6, 14), l: 16 })
    const darkMuted = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 6, 12), l: 15 })
    const darkMutedFg = formatHsl({ h: hue, s: neutral ? 3 : clamp(sDark, 4, 8), l: 60 })
    const darkAccent = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 8, 34), l: 20 })
    const darkAccentFg = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 10, 60), l: 88 })
    const darkBorder = formatHsl({ h: hue, s: neutral ? 4 : clamp(sDark, 6, 12), l: 19 })

    let light: ColorVars = {
        "--background": lightBg,
        "--foreground": lightFg,
        "--card": lightCard,
        "--card-foreground": lightFg,
        "--popover": lightCard,
        "--popover-foreground": lightFg,
        "--primary": lightPrimary,
        "--primary-foreground": bestForeground(lightPrimary),
        "--secondary": lightSecondary,
        "--secondary-foreground": lightSecondaryFg,
        "--muted": lightMuted,
        "--muted-foreground": lightMutedFg,
        "--accent": lightAccent,
        "--accent-foreground": lightAccentFg,
        "--border": lightBorder,
        "--input": lightBorder,
        "--ring": lightPrimary,
        "--chart-1": lightPrimary,
        "--chart-2": chartLight[1],
        "--chart-3": chartLight[2],
        "--chart-4": chartLight[3],
        "--chart-5": chartLight[4],
        "--sidebar-background": formatHsl({
            h: hue,
            s: neutral ? 2 : clamp(sLight, 6, 22),
            l: 97,
        }),
        "--sidebar-foreground": formatHsl({
            h: hue,
            s: neutral ? 4 : clamp(sLight, 6, 14),
            l: 28,
        }),
        "--sidebar-primary": lightPrimary,
        "--sidebar-primary-foreground": bestForeground(lightPrimary),
        "--sidebar-accent": lightAccent,
        "--sidebar-accent-foreground": lightAccentFg,
        "--sidebar-border": lightBorder,
        "--sidebar-ring": lightPrimary,
    }

    let dark: ColorVars = {
        "--background": darkBg,
        "--foreground": darkFg,
        "--card": darkCard,
        "--card-foreground": darkFg,
        "--popover": darkPopover,
        "--popover-foreground": darkFg,
        "--primary": darkPrimary,
        "--primary-foreground": bestForeground(darkPrimary),
        "--secondary": darkSecondary,
        "--secondary-foreground": darkFg,
        "--muted": darkMuted,
        "--muted-foreground": darkMutedFg,
        "--accent": darkAccent,
        "--accent-foreground": darkAccentFg,
        "--border": darkBorder,
        "--input": darkBorder,
        "--ring": darkPrimary,
        "--chart-1": darkPrimary,
        "--chart-2": chartDark[1],
        "--chart-3": chartDark[2],
        "--chart-4": chartDark[3],
        "--chart-5": chartDark[4],
        "--sidebar-background": formatHsl({
            h: hue,
            s: neutral ? 2 : clamp(sDark, 6, 16),
            l: 12,
        }),
        "--sidebar-foreground": formatHsl({
            h: hue,
            s: neutral ? 4 : clamp(sDark, 6, 12),
            l: 80,
        }),
        "--sidebar-primary": darkPrimary,
        "--sidebar-primary-foreground": bestForeground(darkPrimary),
        "--sidebar-accent": darkAccent,
        "--sidebar-accent-foreground": darkAccentFg,
        "--sidebar-border": darkBorder,
        "--sidebar-ring": darkPrimary,
    }

    light = applyOverrides(light, input.light, "light")
    dark = applyOverrides(dark, input.dark, "dark")

    const theme: ThemePreset = {
        id: customThemeIdForName(name),
        name,
        swatch: {
            bg: light["--background"] || dark["--background"] || "0 0% 100%",
            primary: light["--primary"] || dark["--primary"] || "30 6% 16%",
        },
        light,
        dark,
        custom: true,
    }

    const lightChecks = checkThemeContrast(light)
    const darkChecks = checkThemeContrast(dark)
    return {
        theme,
        lightChecks,
        darkChecks,
        warnings: [
            ...collectWarnings("light", lightChecks),
            ...collectWarnings("dark", darkChecks),
        ],
    }
}
