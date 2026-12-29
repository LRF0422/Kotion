/**
 * Pure-logic checks for the color-scheme engine and palette generator.
 * Run with `pnpm --filter @kn/ui check:theme` (no DOM / browser required).
 */
import { contrastRatio, parseColor } from "./color-math"
import {
    ACCENT_SWATCHES,
    MANAGED_VARS,
    addOrUpdateCustomTheme,
    getAllPresets,
    getColorScheme,
    isValidHslTriple,
    removeCustomTheme,
    sanitizeScheme,
    sanitizeThemePreset,
    selectPreset,
    setAccentOverride,
} from "./color-scheme"
import { checkThemeContrast, deriveThemeFromBase } from "./palette"

let passed = 0
function assert(condition: unknown, message: string): asserts condition {
    if (!condition) {
        throw new Error("FAILED: " + message)
    }
    passed++
}
function assertEqual<T>(actual: T, expected: T, message: string): void {
    if (actual !== expected) {
        throw new Error(`FAILED: ${message} (expected ${String(expected)}, got ${String(actual)})`)
    }
    passed++
}

// --- color math -------------------------------------------------------------
assertEqual(parseColor("#2383e2") !== null, true, "hex seed parses")
assertEqual(parseColor("211 76% 51%") !== null, true, "hsl seed parses")
assertEqual(parseColor("not-a-color"), null, "garbage seed rejected")
assertEqual(contrastRatio("0 0% 0%", "0 0% 100%"), 21, "black/white contrast is 21")
assert(isValidHslTriple("211 90% 48%"), "valid hsl triple accepted")
assert(!isValidHslTriple("211 90 48"), "missing percent signs rejected")
assert(!isValidHslTriple("211 190% 48%"), "out-of-range saturation rejected")

// --- palette derivation -----------------------------------------------------
const seeds = ["#2383e2", "#163a2f", "#e8b4b8", "#808080", "#f2b705", "#7a1f1f"]
for (const seed of seeds) {
    const derived = deriveThemeFromBase({ name: `theme-${seed}`, base: seed })
    const { theme } = derived
    assert(theme.custom === true, "derived theme is custom")
    assert(theme.id.startsWith("custom-"), "derived theme has custom id")
    assertEqual(Object.keys(theme.light).length, MANAGED_VARS.length, `light palette covers all vars for ${seed}`)
    assertEqual(Object.keys(theme.dark).length, MANAGED_VARS.length, `dark palette covers all vars for ${seed}`)
    assert(derived.warnings.length === 0, `derived theme is accessible for ${seed}: ${derived.warnings.join("; ")}`)
    assert(derived.lightChecks.every((check) => check.ok), `light checks pass for ${seed}`)
    assert(derived.darkChecks.every((check) => check.ok), `dark checks pass for ${seed}`)
    assert(isValidHslTriple(theme.swatch.bg), "swatch bg is valid")
    assert(isValidHslTriple(theme.swatch.primary), "swatch primary is valid")
    const roundTrip = sanitizeThemePreset(theme)
    assert(roundTrip !== null, `derived theme survives sanitize for ${seed}`)
    assertEqual(roundTrip!.id, theme.id, "sanitize preserves custom id")
}

// Neutral seeds stay neutral instead of being forced to a hue.
const neutral = deriveThemeFromBase({ name: "neutral", base: "#808080" }).theme
assertEqual(neutral.light["--primary"].split(" ")[1], "0%", "neutral seed keeps saturation at 0")

// Overrides merge, and unknown variables are rejected with a readable error.
const overridden = deriveThemeFromBase({
    name: "override",
    base: "#2383e2",
    light: { "--primary": "211 80% 40%", "--background": "40 20% 97%" },
})
assertEqual(overridden.theme.light["--primary"], "211 80% 40%", "override applies")
assertEqual(overridden.theme.light["--background"], "40 20% 97%", "override applies to background")
let threw = false
try {
    deriveThemeFromBase({ name: "bad", base: "#2383e2", light: { "--radius": "0.5rem" } })
} catch {
    threw = true
}
assert(threw, "unmanaged variable override throws")
threw = false
try {
    deriveThemeFromBase({ name: "bad", base: "#2383e2", light: { "--primary": "#ff0000" } })
} catch {
    threw = true
}
assert(threw, "raw hex override throws (must be an HSL triple)")

// Contrast warnings are surfaced when an override makes text unreadable.
const unreadable = deriveThemeFromBase({
    name: "unreadable",
    base: "#2383e2",
    light: { "--foreground": "40 10% 90%" },
})
assert(unreadable.warnings.some((warning) => warning.includes("正文")), "low contrast is reported")

// --- scheme validation ------------------------------------------------------
const friendly = sanitizeScheme({
    presetId: "gone",
    accent: "211 90 48",
    customThemes: [
        { id: "default", name: "evil", light: { "--primary": "0 0% 0%" } },
        { id: "custom-x", name: "x", light: { "--primary": "0 0% 0%", "--radius": "1rem" } },
        "nope",
    ],
})
assertEqual(friendly.presetId, "default", "unknown preset falls back to default")
assertEqual(friendly.accent, undefined, "malformed accent dropped")
assertEqual(friendly.customThemes?.length, 1, "only valid custom themes survive")
assertEqual(friendly.customThemes?.[0].light["--primary"], "0 0% 0%", "custom theme vars kept")
assertEqual(friendly.customThemes?.[0].light["--radius"], undefined, "unmanaged var stripped")

// --- custom theme lifecycle (in-memory: no window in Node) --------------------
const before = getColorScheme()
const saved = addOrUpdateCustomTheme(overridden.theme, { select: true })
assert(saved !== null, "custom theme can be added")
const scheme = getColorScheme()
assertEqual(scheme.presetId, saved!.id, "selecting custom theme activates it")
assertEqual(scheme.accent, undefined, "selecting custom theme clears accent override")
assert(getAllPresets(scheme).some((preset) => preset.id === saved!.id), "custom theme is selectable")
assert(ACCENT_SWATCHES.every(isValidHslTriple), "accent swatches are valid")

assertEqual(setAccentOverride("#2383e2"), "210 77% 51%", "accent accepts hex")
assertEqual(getColorScheme().accent, "210 77% 51%", "accent persists in scheme")
assertEqual(setAccentOverride(null), null, "accent can be cleared")
assertEqual(getColorScheme().accent, undefined, "cleared accent removed from scheme")
assertEqual(setAccentOverride("nonsense"), undefined, "invalid accent returns undefined")
assertEqual(removeCustomTheme(saved!.id), true, "custom theme removable")
assertEqual(getAllPresets(getColorScheme()).some((preset) => preset.id === saved!.id), false, "removed theme gone")
assertEqual(getColorScheme().presetId, "default", "removing active theme falls back to default")
assertEqual(removeCustomTheme(saved!.id), false, "removing unknown custom theme is a no-op")
assertEqual(selectPreset("ocean"), true, "built-in preset selectable")
assertEqual(selectPreset("does-not-exist"), false, "unknown preset rejected")

// leave the module in its original state for other checks
for (const theme of getColorScheme().customThemes ?? []) removeCustomTheme(theme.id)
if (getColorScheme().accent) setAccentOverride(null)
selectPreset(before.presetId)

// checkThemeContrast only evaluates defined pairs
const partialChecks = checkThemeContrast({ "--primary": "0 0% 0%" })
assertEqual(partialChecks.length, 0, "partial palette skips undefined pairs")

console.log(`color-scheme checks passed: ${passed} assertions`)
