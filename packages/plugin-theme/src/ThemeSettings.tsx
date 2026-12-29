import React, { useCallback, useEffect, useRef, useState } from "react"
import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
    Label,
    Separator,
    Button,
    Textarea,
    cn,
    useColorScheme,
    ACCENT_SWATCHES,
    hexToHsl,
    hslToHex,
    selectPreset,
    removeCustomTheme,
    setAccentOverride,
} from "@kn/ui"
import {
    usePluginAgentRuntime,
    useTranslation,
    type PluginAgentApproval,
    type PluginAgentRunHandle,
} from "@kn/common"
import { Palette, Check, RotateCcw, Sparkles, Loader2, X, ShieldAlert } from "@kn/icon"

const PROMPT_SUGGESTION_KEYS = [
    "theme.suggestions.rainForest",
    "theme.suggestions.sunsetBeach",
    "theme.suggestions.morandi",
    "theme.suggestions.terminal",
]

const TOOL_ACTIVITY_KEYS: Record<string, string> = {
    getThemeScheme: "theme.ai.activity.getThemeScheme",
    deriveThemePalette: "theme.ai.activity.deriveThemePalette",
    applyGeneratedTheme: "theme.ai.activity.applyGeneratedTheme",
    saveCustomTheme: "theme.ai.activity.saveCustomTheme",
    selectThemePreset: "theme.ai.activity.selectThemePreset",
    setThemeAccent: "theme.ai.activity.setThemeAccent",
    deleteCustomTheme: "theme.ai.activity.deleteCustomTheme",
}

const TOOL_APPROVAL_TITLE_KEYS: Record<string, string> = {
    applyGeneratedTheme: "theme.ai.approvalTitles.applyGeneratedTheme",
    saveCustomTheme: "theme.ai.approvalTitles.saveCustomTheme",
    selectThemePreset: "theme.ai.approvalTitles.selectThemePreset",
    setThemeAccent: "theme.ai.approvalTitles.setThemeAccent",
    deleteCustomTheme: "theme.ai.approvalTitles.deleteCustomTheme",
}

function resolvedMode(): "light" | "dark" {
    if (typeof document === "undefined") return "light"
    return document.documentElement.classList.contains("dark") ? "dark" : "light"
}

export const ThemeSettings: React.FC<{ pluginKey?: string }> = ({ pluginKey }) => {
    const { scheme, presets } = useColorScheme()
    const activeAccent = scheme.accent
    const runtime = usePluginAgentRuntime(pluginKey || "Theme")
    const { t } = useTranslation()

    const [prompt, setPrompt] = useState("")
    const [running, setRunning] = useState(false)
    const [activity, setActivity] = useState("")
    const [output, setOutput] = useState("")
    const [error, setError] = useState<string | null>(null)
    const [approvals, setApprovals] = useState<PluginAgentApproval[]>([])
    const handleRef = useRef<PluginAgentRunHandle | null>(null)
    const mountedRef = useRef(true)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    // Pending write approvals raised by this plugin's runs (e.g. applying a theme).
    useEffect(() => {
        if (!runtime) {
            setApprovals([])
            return
        }
        const sync = () => setApprovals(runtime.approvals.list())
        sync()
        return runtime.approvals.subscribe(sync)
    }, [runtime])

    const runAgent = useCallback(async () => {
        const request = prompt.trim()
        if (!runtime || !request || running) return
        setRunning(true)
        setError(null)
        setOutput("")
        setActivity(t("theme.ai.understanding"))
        try {
            const handle = await runtime.run({
                prompt: `${t("theme.ai.agentPromptPrefix")}\n${request}`,
                context: {
                    surface: "theme-settings",
                    userRequest: request,
                    currentScheme: { presetId: scheme.presetId, accent: scheme.accent ?? null },
                    mode: resolvedMode(),
                },
                instructions: t("theme.ai.agentInstructions"),
                tools: "own",
                approval: "require",
                maxSteps: 8,
            })
            handleRef.current = handle
            let text = ""
            for await (const event of handle.events) {
                if (event.type === "text.delta") {
                    text += event.content
                    if (mountedRef.current) {
                        setOutput(text)
                        setActivity("")
                    }
                } else if (event.type === "tool.requested") {
                    if (mountedRef.current) {
                        const activityKey = TOOL_ACTIVITY_KEYS[event.tool]
                        setActivity(
                            activityKey ? t(activityKey) : t("theme.ai.processing")
                        )
                    }
                } else if (event.type === "tool.completed") {
                    if (mountedRef.current) {
                        setActivity("")
                        if (!event.ok) {
                            setError(
                                event.error ||
                                    t("theme.ai.toolFailed", { tool: event.tool })
                            )
                        }
                    }
                }
            }
            const answer = await handle.result
            if (mountedRef.current) {
                setActivity("")
                const finalText = text || answer.text || ""
                if (finalText) setOutput(finalText)
                if (answer.status === "failed") {
                    setError(answer.error || t("theme.ai.runFailed"))
                } else if (answer.status === "cancelled" && !finalText) {
                    setOutput(t("theme.ai.cancelled"))
                }
            }
        } catch (err) {
            if (mountedRef.current) {
                setActivity("")
                setError(err instanceof Error ? err.message : String(err))
            }
        } finally {
            handleRef.current = null
            if (mountedRef.current) {
                setRunning(false)
                setActivity("")
            }
        }
    }, [prompt, running, runtime, scheme.accent, scheme.presetId, t])

    const cancelAgent = useCallback(() => {
        void handleRef.current?.cancel(t("theme.ai.cancel"))
    }, [t])

    const decideApproval = useCallback(
        (callId: string, allowed: boolean) => {
            runtime?.approvals.decide(callId, {
                allowed,
                reason: allowed ? undefined : t("theme.ai.deny"),
            })
        },
        [runtime, t]
    )

    return (
        <div className="space-y-4">
            <Card>
                <CardHeader className="pb-3">
                    <div className="flex items-center gap-2">
                        <div className="rounded-lg bg-primary/10 p-1.5">
                            <Sparkles className="h-3.5 w-3.5 text-primary" />
                        </div>
                        <div className="min-w-0">
                            <CardTitle className="text-sm">{t("theme.ai.title")}</CardTitle>
                            <CardDescription className="text-xs">
                                {t("theme.ai.description")}
                            </CardDescription>
                        </div>
                    </div>
                </CardHeader>
                <CardContent className="space-y-2.5">
                    <Textarea
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        onKeyDown={(e) => {
                            if (
                                e.key === "Enter" &&
                                !e.shiftKey &&
                                !e.nativeEvent.isComposing
                            ) {
                                e.preventDefault()
                                void runAgent()
                            }
                        }}
                        aria-label={t("theme.ai.inputLabel")}
                        placeholder={t("theme.ai.placeholder")}
                        rows={2}
                        disabled={running}
                        className="min-h-[56px] resize-none text-xs"
                    />
                    <div className="flex flex-wrap gap-1.5">
                        {PROMPT_SUGGESTION_KEYS.map((suggestionKey) => {
                            const suggestion = t(suggestionKey)
                            return (
                                <button
                                    key={suggestionKey}
                                    type="button"
                                    disabled={running}
                                    onClick={() => setPrompt(suggestion)}
                                    className="rounded-full border border-border px-2.5 py-1 text-[10px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
                                >
                                    {suggestion}
                                </button>
                            )
                        })}
                    </div>
                    <div className="flex items-center gap-2">
                        <Button
                            size="sm"
                            className="h-8 text-xs"
                            onClick={() => void runAgent()}
                            disabled={!runtime || running || !prompt.trim()}
                        >
                            {running ? (
                                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                            ) : (
                                <Sparkles className="mr-1.5 h-3.5 w-3.5" />
                            )}
                            {running ? t("theme.ai.running") : t("theme.ai.action")}
                        </Button>
                        {running && (
                            <Button
                                size="sm"
                                variant="ghost"
                                className="h-8 text-xs"
                                onClick={cancelAgent}
                            >
                                <X className="mr-1 h-3.5 w-3.5" />
                                {t("theme.ai.cancel")}
                            </Button>
                        )}
                        {!runtime && (
                            <span className="text-[10px] text-muted-foreground">
                                {t("theme.ai.runtimeUnavailable")}
                            </span>
                        )}
                    </div>

                    {(activity || output || error) && (
                        <div className="space-y-1 rounded-md border bg-muted/30 p-2.5">
                            {activity && (
                                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                    {activity}
                                </div>
                            )}
                            {output && (
                                <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">
                                    {output}
                                </p>
                            )}
                            {error && (
                                <p className="whitespace-pre-wrap text-[11px] text-destructive">
                                    {error}
                                </p>
                            )}
                        </div>
                    )}

                    {approvals.length > 0 && (
                        <div className="space-y-2">
                            {approvals.map((approval) => (
                                <div
                                    key={approval.callId}
                                    className="space-y-1.5 rounded-md border border-primary/30 bg-primary/5 p-2.5"
                                >
                                    <div className="flex items-start gap-1.5">
                                        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                                        <div className="min-w-0">
                                            <p className="text-xs font-medium">
                                                {TOOL_APPROVAL_TITLE_KEYS[approval.tool || ""]
                                                    ? t(
                                                          TOOL_APPROVAL_TITLE_KEYS[
                                                              approval.tool || ""
                                                          ]
                                                      )
                                                    : approval.title}
                                            </p>
                                            <p className="mt-0.5 whitespace-pre-wrap break-words text-[11px] text-muted-foreground">
                                                {t("theme.ai.approvalHint")}
                                            </p>
                                        </div>
                                    </div>
                                    <div className="flex gap-1.5">
                                        <Button
                                            size="sm"
                                            className="h-6 px-2 text-[11px]"
                                            onClick={() =>
                                                decideApproval(approval.callId, true)
                                            }
                                        >
                                            {t("theme.ai.allowApply")}
                                        </Button>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            className="h-6 px-2 text-[11px]"
                                            onClick={() =>
                                                decideApproval(approval.callId, false)
                                            }
                                        >
                                            {t("theme.ai.deny")}
                                        </Button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </CardContent>
            </Card>

            <Card>
                <CardHeader className="pb-3">
                    <div className="flex items-center gap-2">
                        <div className="p-1.5 rounded-lg bg-purple-500/10">
                            <Palette className="h-3.5 w-3.5 text-purple-500" />
                        </div>
                        <div>
                            <CardTitle className="text-sm">{t("theme.presets")}</CardTitle>
                            <CardDescription className="text-xs">
                                {t("theme.presetsDescription")}
                            </CardDescription>
                        </div>
                    </div>
                </CardHeader>
                <CardContent className="space-y-4">
                    {/* Preset grid (built-ins + custom themes saved by you / the agent) */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {presets.map((preset) => {
                            const isActive = scheme.presetId === preset.id
                            const isCustom = Boolean(preset.custom)
                            const displayName = isCustom
                                ? preset.name
                                : t(`theme.presetNames.${preset.id}`, preset.name)
                            return (
                                <div key={preset.id} className="group relative">
                                    <button
                                        type="button"
                                        onClick={() => selectPreset(preset.id)}
                                        className={cn(
                                            "flex w-full items-center gap-2.5 p-2.5 rounded-lg border-2 text-left transition-all",
                                            isCustom && "pr-8",
                                            isActive
                                                ? "border-primary bg-primary/5"
                                                : "border-muted hover:border-muted-foreground/30"
                                        )}
                                    >
                                        {/* Swatch preview */}
                                        <span
                                            className="relative h-8 w-8 shrink-0 rounded-md border border-border overflow-hidden"
                                            style={{ background: `hsl(${preset.swatch.bg})` }}
                                        >
                                            <span
                                                className="absolute bottom-1 right-1 h-4 w-4 rounded-full"
                                                style={{
                                                    background: `hsl(${preset.swatch.primary})`,
                                                }}
                                            />
                                        </span>
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-xs font-medium">
                                                {displayName}
                                            </span>
                                            {isCustom && (
                                                <span className="text-[9px] text-muted-foreground">
                                                    {t("theme.customBadge")}
                                                </span>
                                            )}
                                        </span>
                                        {isActive && (
                                            <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                                        )}
                                    </button>
                                    {isCustom && (
                                        <button
                                            type="button"
                                            aria-label={t("theme.deleteThemeAria", {
                                                name: displayName,
                                            })}
                                            title={t("theme.deleteCustomTheme")}
                                            onClick={() => removeCustomTheme(preset.id)}
                                            className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100"
                                        >
                                            <X className="h-3 w-3" />
                                        </button>
                                    )}
                                </div>
                            )
                        })}
                    </div>

                    <Separator />

                    {/* Primary color customization */}
                    <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                            <div>
                                <Label className="text-xs font-medium">
                                    {t("theme.accent")}
                                </Label>
                                <p className="text-[10px] text-muted-foreground">
                                    {t("theme.accentDescription")}
                                </p>
                            </div>
                            {activeAccent && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 text-xs"
                                    onClick={() => setAccentOverride(null)}
                                >
                                    <RotateCcw className="h-3 w-3 mr-1" />
                                    {t("theme.resetAccent")}
                                </Button>
                            )}
                        </div>

                        <div className="flex items-center gap-2 flex-wrap">
                            {ACCENT_SWATCHES.map((hsl) => {
                                const isActive = activeAccent === hsl
                                return (
                                    <button
                                        key={hsl}
                                        type="button"
                                        aria-label={t("theme.accentAria", { value: hsl })}
                                        onClick={() => setAccentOverride(hsl)}
                                        className={cn(
                                            "relative h-7 w-7 rounded-full border transition-transform hover:scale-110",
                                            isActive
                                                ? "ring-2 ring-offset-2 ring-offset-background ring-primary"
                                                : "border-border"
                                        )}
                                        style={{ background: `hsl(${hsl})` }}
                                    >
                                        {isActive && (
                                            <Check className="h-3.5 w-3.5 text-white absolute inset-0 m-auto drop-shadow" />
                                        )}
                                    </button>
                                )
                            })}

                            {/* Native color picker for full custom */}
                            <label
                                className="relative h-7 w-7 rounded-full border border-dashed border-muted-foreground/40 flex items-center justify-center cursor-pointer overflow-hidden hover:border-muted-foreground"
                                title={t("theme.customColor")}
                                style={
                                    activeAccent && !ACCENT_SWATCHES.includes(activeAccent)
                                        ? { background: `hsl(${activeAccent})` }
                                        : undefined
                                }
                            >
                                <Palette className="h-3.5 w-3.5 text-muted-foreground mix-blend-difference" />
                                <input
                                    type="color"
                                    className="absolute inset-0 opacity-0 cursor-pointer"
                                    value={activeAccent ? hslToHex(activeAccent) : "#2383e2"}
                                    onChange={(e) => {
                                        const hsl = hexToHsl(e.target.value)
                                        if (hsl) setAccentOverride(hsl)
                                    }}
                                />
                            </label>
                        </div>
                    </div>
                </CardContent>
            </Card>

            <p className="text-[10px] text-muted-foreground px-1">
                {t("theme.footerMode")} {t("theme.footerAgent")}
            </p>
        </div>
    )
}
