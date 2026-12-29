/**
 * Color scheme engine — runtime "skinning" on top of the shadcn CSS-variable system.
 *
 * The base palette lives in globals.css (`:root` / `.dark`). This engine overrides it
 * at runtime by writing INLINE CSS variables on <html>, which win over the stylesheet
 * selectors. Light/dark need different values, so callers pass the resolved mode and the
 * engine applies the matching set. State is persisted to localStorage (key below) and is
 * orthogonal to the light/dark mode (`vite-ui-theme`).
 *
 * Used by ThemeProvider (applies on boot + on mode change) and by the theme plugin's
 * settings UI (writes a new scheme → all subscribers re-apply live).
 *
 * Besides the built-in presets, a scheme may carry user/agent-created themes
 * (`customThemes`). They are selected through the same `presetId`, so the UI, the apply
 * path and the theme plugin's agent tools all share one model.
 */

import {
    bestForeground,
    formatHsl,
    hexToHsl,
    hslToHex,
    isValidHslTriple,
    parseHslTriple,
} from "./color-math"

export { formatHsl, hexToHsl, hslToHex, isValidHslTriple }

export type ResolvedMode = "light" | "dark"

/** Map of CSS variable name → HSL triple string, e.g. `{ "--primary": "211 90% 48%" }`. */
export type ColorVars = Record<string, string>

export interface ThemePreset {
    id: string
    name: string
    /** Small preview swatch for cards (HSL triple strings). */
    swatch: { bg: string; primary: string }
    /** Variable overrides relative to globals.css. `default` preset leaves both empty. */
    light: ColorVars
    dark: ColorVars
    /** True for themes saved by the settings UI / agent. Built-in presets omit it. */
    custom?: boolean
}

export interface ColorScheme {
    /** Selected preset id (built-in or a custom theme id). */
    presetId: string
    /** Optional primary-color override as an HSL triple ("h s% l%"). Wins over the preset. */
    accent?: string
    /** Full palettes saved by the user or the agent. Selected like built-ins via `presetId`. */
    customThemes?: ThemePreset[]
}

const STORAGE_KEY = "kn-color-scheme"

/** Hard cap so an over-eager agent run cannot grow localStorage without bound. */
export const MAX_CUSTOM_THEMES = 32

/**
 * Every variable the engine may set. On each apply we first remove ALL of these, then set
 * only what the active preset/accent defines — guaranteeing a clean fall-back to globals.css
 * (e.g. when switching back to the `default` preset).
 *
 * Surfaces, brand, sidebar and chart colors are themable. Semantic status colors
 * (`--destructive`, `--success`) stay owned by globals.css so a custom theme can never
 * make errors look like success.
 */
export const MANAGED_VARS: string[] = [
    "--background",
    "--foreground",
    "--card",
    "--card-foreground",
    "--popover",
    "--popover-foreground",
    "--primary",
    "--primary-foreground",
    "--secondary",
    "--secondary-foreground",
    "--accent",
    "--accent-foreground",
    "--muted",
    "--muted-foreground",
    "--border",
    "--input",
    "--ring",
    "--chart-1",
    "--chart-2",
    "--chart-3",
    "--chart-4",
    "--chart-5",
    "--sidebar-background",
    "--sidebar-foreground",
    "--sidebar-primary",
    "--sidebar-primary-foreground",
    "--sidebar-accent",
    "--sidebar-accent-foreground",
    "--sidebar-border",
    "--sidebar-ring",
]

export const PRESETS: ThemePreset[] = [
    {
        id: "default",
        name: "默认",
        swatch: { bg: "0 0% 100%", primary: "30 6% 16%" },
        light: {},
        dark: {},
    },
    {
        id: "ocean",
        name: "海洋蓝",
        swatch: { bg: "0 0% 100%", primary: "211 90% 48%" },
        light: {
            "--primary": "211 90% 48%",
            "--primary-foreground": "0 0% 100%",
            "--ring": "211 90% 48%",
            "--accent": "211 80% 95%",
            "--accent-foreground": "211 60% 25%",
            "--sidebar-primary": "211 90% 48%",
            "--sidebar-primary-foreground": "0 0% 100%",
            "--sidebar-ring": "211 90% 48%",
            "--chart-1": "211 90% 48%",
            "--chart-2": "190 70% 45%",
            "--chart-3": "230 65% 60%",
        },
        dark: {
            "--primary": "211 85% 62%",
            "--primary-foreground": "211 60% 12%",
            "--ring": "211 85% 62%",
            "--accent": "211 40% 22%",
            "--accent-foreground": "211 80% 88%",
            "--sidebar-primary": "211 85% 62%",
            "--sidebar-primary-foreground": "211 60% 12%",
            "--sidebar-ring": "211 85% 62%",
            "--chart-1": "211 85% 62%",
            "--chart-2": "190 70% 55%",
            "--chart-3": "230 65% 68%",
        },
    },
    {
        id: "forest",
        name: "森林绿",
        swatch: { bg: "0 0% 100%", primary: "152 55% 38%" },
        light: {
            "--primary": "152 55% 38%",
            "--primary-foreground": "0 0% 100%",
            "--ring": "152 55% 38%",
            "--accent": "152 45% 93%",
            "--accent-foreground": "152 50% 22%",
            "--sidebar-primary": "152 55% 38%",
            "--sidebar-primary-foreground": "0 0% 100%",
            "--sidebar-ring": "152 55% 38%",
            "--chart-1": "152 55% 38%",
            "--chart-2": "173 58% 39%",
            "--chart-3": "120 40% 50%",
        },
        dark: {
            "--primary": "152 50% 55%",
            "--primary-foreground": "152 60% 10%",
            "--ring": "152 50% 55%",
            "--accent": "152 30% 20%",
            "--accent-foreground": "152 60% 85%",
            "--sidebar-primary": "152 50% 55%",
            "--sidebar-primary-foreground": "152 60% 10%",
            "--sidebar-ring": "152 50% 55%",
            "--chart-1": "152 50% 55%",
            "--chart-2": "173 58% 50%",
            "--chart-3": "120 40% 58%",
        },
    },
    {
        id: "sunset",
        name: "暖橙",
        swatch: { bg: "0 0% 100%", primary: "24 90% 52%" },
        light: {
            "--primary": "24 90% 52%",
            "--primary-foreground": "0 0% 100%",
            "--ring": "24 90% 52%",
            "--accent": "24 90% 95%",
            "--accent-foreground": "24 70% 30%",
            "--sidebar-primary": "24 90% 52%",
            "--sidebar-primary-foreground": "0 0% 100%",
            "--sidebar-ring": "24 90% 52%",
            "--chart-1": "24 90% 52%",
            "--chart-2": "43 74% 56%",
            "--chart-3": "12 76% 61%",
        },
        dark: {
            "--primary": "24 85% 60%",
            "--primary-foreground": "24 60% 12%",
            "--ring": "24 85% 60%",
            "--accent": "24 40% 22%",
            "--accent-foreground": "24 80% 85%",
            "--sidebar-primary": "24 85% 60%",
            "--sidebar-primary-foreground": "24 60% 12%",
            "--sidebar-ring": "24 85% 60%",
            "--chart-1": "24 85% 60%",
            "--chart-2": "43 74% 60%",
            "--chart-3": "12 76% 64%",
        },
    },
    {
        id: "violet",
        name: "雅紫",
        swatch: { bg: "0 0% 100%", primary: "262 60% 55%" },
        light: {
            "--primary": "262 60% 55%",
            "--primary-foreground": "0 0% 100%",
            "--ring": "262 60% 55%",
            "--accent": "262 60% 95%",
            "--accent-foreground": "262 50% 32%",
            "--sidebar-primary": "262 60% 55%",
            "--sidebar-primary-foreground": "0 0% 100%",
            "--sidebar-ring": "262 60% 55%",
            "--chart-1": "262 60% 55%",
            "--chart-2": "291 60% 55%",
            "--chart-3": "220 65% 60%",
        },
        dark: {
            "--primary": "262 70% 70%",
            "--primary-foreground": "262 60% 12%",
            "--ring": "262 70% 70%",
            "--accent": "262 35% 24%",
            "--accent-foreground": "262 70% 88%",
            "--sidebar-primary": "262 70% 70%",
            "--sidebar-primary-foreground": "262 60% 12%",
            "--sidebar-ring": "262 70% 70%",
            "--chart-1": "262 70% 70%",
            "--chart-2": "291 60% 68%",
            "--chart-3": "220 65% 68%",
        },
    },
]

/** Curated, readable primary colors for the quick-pick row (HSL triple strings). */
export const ACCENT_SWATCHES: string[] = [
    "211 90% 48%", // blue
    "152 55% 38%", // green
    "24 90% 52%", // orange
    "262 60% 55%", // violet
    "340 75% 55%", // pink
    "0 72% 51%", // red
    "47 95% 50%", // amber
    "190 80% 42%", // teal
]

export const DEFAULT_SCHEME: ColorScheme = { presetId: "default" }

/* ------------------------------------------------------------------ validation */

/** Keep only managed, valid HSL-triple entries and normalize their formatting. */
export function sanitizeColorVars(input: unknown): ColorVars {
    const out: ColorVars = {}
    if (!input || typeof input !== "object") return out
    for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
        if (!MANAGED_VARS.includes(name)) continue
        if (typeof value !== "string") continue
        const parsed = parseHslTriple(value)
        if (!parsed) continue
        out[name] = formatHsl(parsed)
    }
    return out
}

function slugifyName(name: string): string {
    return name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24)
}

function hashString(value: string): string {
    let h = 5381
    for (let i = 0; i < value.length; i++) {
        h = ((h << 5) + h) ^ value.charCodeAt(i)
    }
    return (h >>> 0).toString(36)
}

/** Stable id for a custom theme name, so re-generating the same theme updates it. */
export function customThemeIdForName(name: string): string {
    const slug = slugifyName(name) || "theme"
    return `custom-${slug}-${hashString(name)}`
}

const BUILTIN_IDS = new Set(PRESETS.map((preset) => preset.id))

/** Validate an untrusted custom theme (storage, tool input, …). Returns null when unusable. */
export function sanitizeThemePreset(input: unknown): ThemePreset | null {
    if (!input || typeof input !== "object") return null
    const raw = input as Record<string, unknown>
    const rawId = typeof raw.id === "string" ? raw.id.trim().slice(0, 96) : ""
    const rawName = typeof raw.name === "string" ? raw.name.trim().slice(0, 60) : ""
    if (!rawId || !rawName || BUILTIN_IDS.has(rawId)) return null
    if (!rawId.startsWith("custom-")) return null

    const light = sanitizeColorVars(raw.light)
    const dark = sanitizeColorVars(raw.dark)
    if (!Object.keys(light).length && !Object.keys(dark).length) return null

    const fallbackBg = light["--background"] || dark["--background"] || "0 0% 100%"
    const fallbackPrimary = light["--primary"] || dark["--primary"] || "30 6% 16%"
    const rawSwatch = raw.swatch && typeof raw.swatch === "object"
        ? (raw.swatch as Record<string, unknown>)
        : {}
    const swatchBg = typeof rawSwatch.bg === "string" && isValidHslTriple(rawSwatch.bg)
        ? formatHsl(parseHslTriple(rawSwatch.bg)!)
        : fallbackBg
    const swatchPrimary =
        typeof rawSwatch.primary === "string" && isValidHslTriple(rawSwatch.primary)
            ? formatHsl(parseHslTriple(rawSwatch.primary)!)
            : fallbackPrimary

    return {
        id: rawId,
        name: rawName,
        swatch: { bg: swatchBg, primary: swatchPrimary },
        light,
        dark,
        custom: true,
    }
}

/** Normalize a scheme read from storage or handed to the setter. Unknown presets fall back. */
export function sanitizeScheme(input: unknown): ColorScheme {
    const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
    const scheme: ColorScheme = {
        presetId:
            typeof raw.presetId === "string" && raw.presetId.trim()
                ? raw.presetId.trim()
                : "default",
    }
    if (typeof raw.accent === "string") {
        const parsed = parseHslTriple(raw.accent)
        if (parsed) scheme.accent = formatHsl(parsed)
    }
    const themes: ThemePreset[] = []
    const seenIds = new Set<string>()
    if (Array.isArray(raw.customThemes)) {
        for (const candidate of raw.customThemes) {
            const theme = sanitizeThemePreset(candidate)
            if (!theme || seenIds.has(theme.id)) continue
            seenIds.add(theme.id)
            themes.push(theme)
        }
    }
    if (themes.length) scheme.customThemes = themes.slice(-MAX_CUSTOM_THEMES)

    const known = BUILTIN_IDS.has(scheme.presetId) ||
        Boolean(scheme.customThemes?.some((theme) => theme.id === scheme.presetId))
    if (!known) scheme.presetId = "default"
    return scheme
}

/* ------------------------------------------------------------------ lookups */

function getPreset(id: string): ThemePreset {
    return (
        current.customThemes?.find((theme) => theme.id === id) ||
        PRESETS.find((preset) => preset.id === id) ||
        PRESETS[0]
    )
}

/** Resolve a preset id against a scheme (falls back to the default preset). */
export function resolvePreset(id: string, scheme: ColorScheme = current): ThemePreset {
    const custom = scheme.customThemes?.find((theme) => theme.id === id)
    if (custom) return custom
    return PRESETS.find((preset) => preset.id === id) || PRESETS[0]
}

/** All selectable presets: built-ins first, then saved custom themes. */
export function getAllPresets(scheme: ColorScheme = current): ThemePreset[] {
    return [...PRESETS, ...(scheme.customThemes ?? [])]
}

/* ------------------------------------------------------------------ persistence */

function readStorage(): ColorScheme {
    if (typeof window === "undefined") return DEFAULT_SCHEME
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return DEFAULT_SCHEME
        return sanitizeScheme(JSON.parse(raw))
    } catch {
        /* ignore malformed value */
    }
    return DEFAULT_SCHEME
}

let current: ColorScheme = readStorage()
const listeners = new Set<() => void>()

export function getColorScheme(): ColorScheme {
    return current
}

export function setColorScheme(next: ColorScheme): void {
    current = sanitizeScheme(next)
    if (typeof window !== "undefined") {
        try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current))
        } catch {
            /* storage may be unavailable (private mode) — apply in-memory only */
        }
    }
    listeners.forEach((fn) => fn())
}

/** Subscribe to scheme changes. Returns an unsubscribe function. */
export function subscribe(fn: () => void): () => void {
    listeners.add(fn)
    return () => {
        listeners.delete(fn)
    }
}

/* ------------------------------------------------------------------ mutations */

/**
 * Insert or update a custom theme and persist the scheme. When `select` is true the new
 * theme becomes active and any primary-color override is cleared, so the full palette is
 * what the user actually sees.
 */
export function addOrUpdateCustomTheme(
    theme: ThemePreset,
    options: { select?: boolean } = {}
): ThemePreset | null {
    const clean = sanitizeThemePreset({ ...theme, custom: true })
    if (!clean) return null
    const existing = current.customThemes ?? []
    let next = existing.filter(
        (item) =>
            item.id !== clean.id &&
            item.name.toLowerCase() !== clean.name.toLowerCase()
    )
    next.push(clean)
    if (next.length > MAX_CUSTOM_THEMES) next = next.slice(next.length - MAX_CUSTOM_THEMES)
    const scheme: ColorScheme = { ...current, customThemes: next }
    if (options.select) {
        scheme.presetId = clean.id
        delete scheme.accent
    }
    setColorScheme(scheme)
    return clean
}

/**
 * Remove a custom theme. If it was active, fall back to the default preset but keep
 * remaining custom themes.
 */
export function removeCustomTheme(id: string): boolean {
    const existing = current.customThemes ?? []
    if (!existing.some((theme) => theme.id === id)) return false
    const next = existing.filter((theme) => theme.id !== id)
    const scheme: ColorScheme = { ...current, customThemes: next }
    if (scheme.presetId === id) scheme.presetId = "default"
    setColorScheme(scheme)
    return true
}

/**
 * Select a built-in or custom preset. Clears the primary-color override so selecting a
 * preset actually shows that preset.
 */
export function selectPreset(presetId: string): boolean {
    const known = PRESETS.some((preset) => preset.id === presetId) ||
        Boolean(current.customThemes?.some((theme) => theme.id === presetId))
    if (!known) return false
    const scheme: ColorScheme = { ...current, presetId }
    delete scheme.accent
    setColorScheme(scheme)
    return true
}

/**
 * Set (or clear, with `null`) the primary-color override. `accent` accepts hex or HSL.
 * Returns the normalized value, `null` when cleared, or `undefined` when unparseable.
 */
export function setAccentOverride(accent: string | null): string | null | undefined {
    const scheme: ColorScheme = { ...current }
    if (accent === null || accent.trim() === "") {
        delete scheme.accent
        setColorScheme(scheme)
        return null
    }
    const value = accent.trim()
    let normalized: string | null = null
    if (isValidHslTriple(value)) {
        normalized = formatHsl(parseHslTriple(value)!)
    } else if (value.startsWith("#")) {
        normalized = hexToHsl(value)
    }
    if (!normalized) return undefined
    scheme.accent = normalized
    setColorScheme(scheme)
    return normalized
}

/* ------------------------------------------------------------------ apply */

/**
 * Apply the current scheme for the given resolved mode by writing inline CSS variables
 * on <html>. Removes all managed vars first so unset ones fall back to globals.css.
 */
export function applyColorScheme(mode: ResolvedMode): void {
    if (typeof document === "undefined") return
    const root = document.documentElement
    const preset = getPreset(current.presetId)
    const vars = sanitizeColorVars(mode === "dark" ? preset.dark : preset.light)

    for (const name of MANAGED_VARS) root.style.removeProperty(name)
    for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value)

    if (current.accent) {
        const fg = bestForeground(current.accent)
        root.style.setProperty("--primary", current.accent)
        root.style.setProperty("--primary-foreground", fg)
        root.style.setProperty("--ring", current.accent)
        root.style.setProperty("--sidebar-primary", current.accent)
        root.style.setProperty("--sidebar-primary-foreground", fg)
        root.style.setProperty("--sidebar-ring", current.accent)
    }
}
