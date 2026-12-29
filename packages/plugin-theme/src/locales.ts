/**
 * Translations for the theme plugin, merged into the host i18n instance under the
 * `theme` namespace (see PluginManager.resolveLocales / App's resource merge).
 * The settings nav/header treats `settings.label` / `settings.description` as i18n
 * keys with the raw string as fallback, so those point at keys defined here.
 */
export const themeLocales = {
    en: {
        translation: {
            theme: {
                title: "Theme Colors",
                settingsDescription:
                    "Pick preset colors, customize the primary color, or let the Agent generate a full theme from a mood",
                presets: "Color Presets",
                presetsDescription: "Choose a preset palette and apply it across the app instantly",
                accent: "Primary Color",
                accentDescription: "Override the primary color (buttons, links, highlights)",
                accentAria: "Primary color {{value}}",
                resetAccent: "Reset to preset",
                custom: "Custom",
                customColor: "Custom color",
                customBadge: "AI custom",
                deleteCustomTheme: "Delete custom theme",
                deleteThemeAria: "Delete theme {{name}}",
                footerMode:
                    "Colors switch automatically between light and dark mode. Change the mode in Preferences → Appearance.",
                footerAgent:
                    "You can also ask the Agent in chat to “switch to a palette with a certain mood”; it applies and saves the result as a custom theme with the same tools.",
                presetNames: {
                    default: "Default",
                    ocean: "Ocean Blue",
                    forest: "Forest Green",
                    sunset: "Warm Orange",
                    violet: "Soft Violet",
                },
                suggestions: {
                    rainForest: "Rainy forest: quiet deep green, like the night after rain",
                    sunsetBeach: "Sunset beach: soft warm orange fading into coral",
                    morandi: "Morandi gray-pink: low saturation, gentle, lots of whitespace",
                    terminal: "Geek terminal: dark, cool gray, neon green accents",
                },
                ai: {
                    title: "AI color assistant",
                    description:
                        "Describe a mood or style; the Agent builds a full light/dark palette and applies it",
                    inputLabel: "Describe the color mood",
                    placeholder:
                        "e.g. Quiet like a rainy forest at night: deep green in dark mode with warm gold accents",
                    action: "Let Agent color",
                    running: "Coloring…",
                    cancel: "Cancel",
                    runtimeUnavailable: "Agent runtime unavailable",
                    understanding: "Understanding your request…",
                    processing: "Working…",
                    cancelled: "Generation cancelled.",
                    allowApply: "Allow & apply",
                    deny: "Deny",
                    approvalHint:
                        "The Agent wants to change your theme colors. If you allow it, the change is applied immediately.",
                    toolFailed: "Tool {{tool}} failed",
                    runFailed: "Agent run failed",
                    agentPromptPrefix:
                        "Design and apply an interface theme palette based on this mood/style:",
                    agentInstructions:
                        "The user asked for theming from the “Settings → Theme Colors” panel. First call getThemeScheme to inspect the current theme, then use deriveThemePalette or call applyGeneratedTheme directly to generate and apply the complete palette. Pick a seed color from the hue implied by the user's description. Check the returned warnings: if text contrast is too low, adjust and retry instead of applying an unreadable theme. Only use variable names from managedVars and values as HSL triples. Write tools request user approval; only say the theme was applied if the tool succeeded. Finish with one or two sentences about the theme name, primary color and mood.",
                    activity: {
                        getThemeScheme: "Reading the current theme…",
                        deriveThemePalette: "Calculating a palette…",
                        applyGeneratedTheme: "Applying the new palette…",
                        saveCustomTheme: "Saving the custom theme…",
                        selectThemePreset: "Switching the palette preset…",
                        setThemeAccent: "Adjusting the primary color…",
                        deleteCustomTheme: "Deleting the custom theme…",
                    },
                    approvalTitles: {
                        applyGeneratedTheme: "Apply the Agent's new theme",
                        saveCustomTheme: "Save and apply custom theme",
                        selectThemePreset: "Switch palette preset",
                        setThemeAccent: "Adjust primary color",
                        deleteCustomTheme: "Delete custom theme",
                    },
                },
            },
        },
    },
    zh: {
        translation: {
            theme: {
                title: "主题配色",
                settingsDescription: "选择预设配色、自定义主色，或让 Agent 按氛围生成整套主题",
                presets: "配色方案",
                presetsDescription: "选择一套预设配色，立即应用到整个界面",
                accent: "主色",
                accentDescription: "覆盖配色方案的主色（按钮、链接、高亮）",
                accentAria: "主色 {{value}}",
                resetAccent: "恢复预设主色",
                custom: "自定义",
                customColor: "自定义颜色",
                customBadge: "AI 自定义",
                deleteCustomTheme: "删除自定义主题",
                deleteThemeAria: "删除主题 {{name}}",
                footerMode:
                    "配色随浅色 / 深色模式自动切换；明暗模式可在「偏好设置 → 外观」中调整。",
                footerAgent:
                    "你还可以在对话里直接让 Agent「按某种氛围换一套配色」，它会按同一套工具应用并保存为自定义主题。",
                presetNames: {
                    default: "默认",
                    ocean: "海洋蓝",
                    forest: "森林绿",
                    sunset: "暖橙",
                    violet: "雅紫",
                },
                suggestions: {
                    rainForest: "雨夜森林：安静的墨绿，像雨后夜色",
                    sunsetBeach: "日落海边：暖橙到珊瑚色的柔和渐变感",
                    morandi: "莫兰迪灰粉：低饱和、温柔、留白多",
                    terminal: "极客终端：深色、冷灰、荧光绿点缀",
                },
                ai: {
                    title: "AI 配色",
                    description: "描述一种氛围或风格，Agent 会生成整套浅色 / 深色配色并应用",
                    inputLabel: "描述想要的配色氛围",
                    placeholder: "例如：像雨夜森林一样安静，深色模式偏墨绿，点缀暖金",
                    action: "让 Agent 配色",
                    running: "配色中…",
                    cancel: "取消",
                    runtimeUnavailable: "Agent 运行时不可用",
                    understanding: "正在理解你的描述…",
                    processing: "正在处理…",
                    cancelled: "已取消本次生成。",
                    allowApply: "允许并应用",
                    deny: "拒绝",
                    approvalHint: "Agent 想修改你的主题配色，允许后会立即应用。",
                    toolFailed: "工具 {{tool}} 执行失败",
                    runFailed: "Agent 运行失败",
                    agentPromptPrefix: "请按下面的氛围/风格帮我设计并应用一套界面主题配色：",
                    agentInstructions:
                        "用户在「设置 → 主题配色」面板中主动请求配色。先调用 getThemeScheme 了解当前主题，再用 deriveThemePalette 或直接 applyGeneratedTheme 生成完整配色并应用；根据用户描述从色相语义选种子色。检查返回的 warnings，文字对比度不足时调整后重试，不要把不可读的主题应用给用户。只能使用 managedVars 中的变量名和 HSL 三元组值。写入工具会请求用户批准；只有工具成功后才能说已应用。完成后用一两句话说明主题名称、主色与氛围。",
                    activity: {
                        getThemeScheme: "正在读取当前主题…",
                        deriveThemePalette: "正在计算配色方案…",
                        applyGeneratedTheme: "正在应用新配色…",
                        saveCustomTheme: "正在保存自定义主题…",
                        selectThemePreset: "正在切换配色预设…",
                        setThemeAccent: "正在调整主色…",
                        deleteCustomTheme: "正在删除自定义主题…",
                    },
                    approvalTitles: {
                        applyGeneratedTheme: "应用 Agent 设计的新主题",
                        saveCustomTheme: "保存并应用自定义主题",
                        selectThemePreset: "切换界面配色预设",
                        setThemeAccent: "调整界面主色",
                        deleteCustomTheme: "删除自定义主题",
                    },
                },
            },
        },
    },
}
