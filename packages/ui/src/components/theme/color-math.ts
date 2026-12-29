/**
 * Pure color math used by the color-scheme engine, the palette generator and the
 * theme plugin's agent tools. No DOM / CSS access, so every helper here is safe
 * to call from tests and from the agent side.
 *
 * Values are HSL triples in the exact shape the app's CSS variables use:
 * `"h s% l%"` (e.g. `"211 90% 48%"`).
 */

export interface Hsl {
    h: number
    s: number
    l: number
}

const HSL_TRIPLE = /^\s*(-?[\d.]+)\s+([\d.]+)%\s+([\d.]+)%\s*$/

/** Normalize hue into [0, 360). */
export function normalizeHue(h: number): number {
    if (!Number.isFinite(h)) return 0
    return ((h % 360) + 360) % 360
}

function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min
    return Math.min(max, Math.max(min, value))
}

/** Parse an HSL triple string into numbers, or null when malformed. */
export function parseHslTriple(value: string): Hsl | null {
    if (typeof value !== "string") return null
    const m = HSL_TRIPLE.exec(value)
    if (!m) return null
    const h = Number(m[1])
    const s = Number(m[2])
    const l = Number(m[3])
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) return null
    if (s < 0 || s > 100 || l < 0 || l > 100) return null
    return { h: normalizeHue(h), s, l }
}

export function isValidHslTriple(value: unknown): boolean {
    return typeof value === "string" && parseHslTriple(value) !== null
}

/** Format numbers back into the app's CSS-variable triple shape. */
export function formatHsl(hsl: Hsl): string {
    const h = Math.round(normalizeHue(hsl.h))
    const s = Math.round(clamp(hsl.s, 0, 100))
    const l = Math.round(clamp(hsl.l, 0, 100))
    return `${h} ${s}% ${l}%`
}

/** Parse "#rgb" / "#rrggbb" into 0..255 channels, or null when invalid. */
export function parseHexColor(hex: string): [number, number, number] | null {
    if (typeof hex !== "string") return null
    const raw = hex.trim().replace(/^#/, "")
    if (/^[0-9a-f]{3}$/i.test(raw)) {
        return [
            parseInt(raw[0] + raw[0], 16),
            parseInt(raw[1] + raw[1], 16),
            parseInt(raw[2] + raw[2], 16),
        ]
    }
    if (!/^[0-9a-f]{6}$/i.test(raw)) return null
    const int = parseInt(raw, 16)
    return [(int >> 16) & 255, (int >> 8) & 255, int & 255]
}

/** Convert "#rrggbb" → an HSL triple string "h s% l%". */
export function hexToHsl(hex: string): string | null {
    const rgb = parseHexColor(hex)
    if (!rgb) return null
    const [r, g, b] = rgb.map((v) => v / 255)
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const l = (max + min) / 2
    let h = 0
    let s = 0
    const d = max - min
    if (d !== 0) {
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
        switch (max) {
            case r:
                h = (g - b) / d + (g < b ? 6 : 0)
                break
            case g:
                h = (b - r) / d + 2
                break
            default:
                h = (r - g) / d + 4
        }
        h /= 6
    }
    return formatHsl({ h: h * 360, s: s * 100, l: l * 100 })
}

/** Convert an HSL triple string "h s% l%" → "#rrggbb" (for native <input type=color>). */
export function hslToHex(hsl: string): string {
    const parsed = parseHslTriple(hsl)
    if (!parsed) return "#000000"
    const h = parsed.h / 360
    const s = parsed.s / 100
    const l = parsed.l / 100
    const hue = (p: number, q: number, t: number) => {
        if (t < 0) t += 1
        if (t > 1) t -= 1
        if (t < 1 / 6) return p + (q - p) * 6 * t
        if (t < 1 / 2) return q
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
        return p
    }
    let r: number
    let g: number
    let b: number
    if (s === 0) {
        r = g = b = l
    } else {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s
        const p = 2 * l - q
        r = hue(p, q, h + 1 / 3)
        g = hue(p, q, h)
        b = hue(p, q, h - 1 / 3)
    }
    const toHex = (v: number) =>
        Math.round(Math.max(0, Math.min(1, v)) * 255)
            .toString(16)
            .padStart(2, "0")
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/**
 * Accept either a hex color or an HSL triple and return a normalized HSL triple.
 * Used by agent-facing inputs, where a user might type "#2383e2" or "211 76% 51%".
 */
export function parseColor(input: string): string | null {
    if (typeof input !== "string") return null
    const value = input.trim()
    if (!value) return null
    if (value.startsWith("#") || /^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(value)) {
        return hexToHsl(value)
    }
    const hsl = parseHslTriple(value)
    return hsl ? formatHsl(hsl) : null
}

/** Convert an HSL triple to 0..255 RGB channels, or null when malformed. */
export function hslToRgb(hsl: string): [number, number, number] | null {
    const parsed = parseHslTriple(hsl)
    if (!parsed) return null
    const hex = hslToHex(formatHsl(parsed))
    return parseHexColor(hex)
}

/** WCAG relative luminance of a color (0 = black, 1 = white). */
export function relativeLuminance(hsl: string): number | null {
    const rgb = hslToRgb(hsl)
    if (!rgb) return null
    const [r, g, b] = rgb.map((v) => {
        const c = v / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio between two colors (1–21), or null when malformed. */
export function contrastRatio(a: string, b: string): number | null {
    const la = relativeLuminance(a)
    const lb = relativeLuminance(b)
    if (la === null || lb === null) return null
    const lighter = Math.max(la, lb)
    const darker = Math.min(la, lb)
    return (lighter + 0.05) / (darker + 0.05)
}

/**
 * Pick the more readable foreground (near-white or the app's warm near-black) for
 * a given background. Choosing by measured contrast, rather than by a lightness
 * threshold, keeps mid-tone custom colors legible.
 */
export function bestForeground(background: string): string {
    const WHITE = "0 0% 100%"
    const DARK = "30 6% 16%"
    const onWhite = contrastRatio(background, WHITE)
    const onDark = contrastRatio(background, DARK)
    if (onWhite === null && onDark === null) return WHITE
    return (onWhite ?? 0) >= (onDark ?? 0) ? WHITE : DARK
}
