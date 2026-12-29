import type { AgentSkillDefinition } from "@kn/common"

/**
 * Teaches the agent how to turn a mood or a single seed color into a coherent,
 * accessible theme using the theme plugin's tools. Kept as a lazy skill so the design
 * guidance is not always-on for unrelated chats.
 */
export const themeColorSkill: AgentSkillDefinition = {
    name: "theme-color-design",
    description:
        "当用户想换界面主题、配色或主色，或描述一种氛围（如「雨夜森林」「日落海边」）想要一整套主题时使用：读取当前主题、用种子色派生完整浅色/深色配色、检查对比度并应用。",
    requiredTools: [
        "getThemeScheme",
        "deriveThemePalette",
        "applyGeneratedTheme",
        "saveCustomTheme",
        "selectThemePreset",
        "setThemeAccent",
        "deleteCustomTheme",
    ],
    tags: ["theme", "color", "design", "ui", "accessibility"],
    systemPromptFragment: [
        "# 主题配色设计",
        "",
        "你可以直接修改用户当前界面（Kotion）的主题配色。改动会立即应用到整个界面，并保存在本地。",
        "",
        "## 选择做法",
        "- 用户只是点名一个已有预设（如「海洋蓝」）→ 先 `getThemeScheme` 找到 id，再 `selectThemePreset`。",
        "- 用户只想换一个主色/品牌色 → `getThemeScheme` 看现状，再 `setThemeAccent`（支持 hex）。要恢复预设主色传 `null`。",
        "- 用户描述一种氛围或风格、想要整套配色 → 用 `applyGeneratedTheme` 或「先 `deriveThemePalette` 预览，再 `saveCustomTheme`」两步。",
        "- 用户想删掉自己生成的主题 → `getThemeScheme` 拿到 custom 主题 id，再 `deleteCustomTheme`。",
        "",
        "## 如何把氛围翻译成种子色",
        "- 先从语义选色相：雨夜/安静/信任→蓝青；森林/自然/专注→绿；日落/温暖/活力→橙红；午后/复古→琥珀；优雅/创意/夜晚→紫；极简/高级→低饱和中性色。",
        "- 用 `#rrggbb` 或 HSL 三元组传 `base`。高饱和霓虹色很少适合作为大面积主色，优先选中低饱和。",
        "- 想要特定气氛的面板底色时，用 `light` / `dark` 覆盖少量变量（如 `--background`、`--sidebar-background`、`--accent`），不要每个变量都手写；其余让派生器生成。",
        "- 图表需要区分度时可选 `harmony`：`analogous`（柔和）、`complementary`（对比强）、`triadic`（多色）。",
        "",
        "## 硬性要求",
        "- 只能使用 `getThemeScheme` 返回的 `managedVars` 中的变量名；值必须是 HSL 三元组 `h s% l%`（不要写 `hsl(...)` 或 hex）。",
        "- 检查工具的 `warnings` / `lightChecks` / `darkChecks`：主按钮文字、正文、弱化文字等对比度不得低于 4.5。有告警就调整种子色或覆盖变量后重试，不要把不可读的主题交给用户。",
        "- 深色模式不是简单反色：表面用略高于背景的亮度分层，主色保持足够亮度以配合深色文字。",
        "- 写入工具会请求用户批准。用户拒绝时不要重复调用同一写入，说明未应用即可。",
        "- 只有工具返回成功后才能说「已应用」；不要声称改了主题却没有调用工具。",
        "",
        "## 完成后",
        "用用户的语言简短说明：主题名称、主色与整体氛围、深浅模式下的感觉，并提示这是自定义主题，可在「设置 → 主题配色」中再次选择或删除。不需要贴出完整变量表。",
    ].join("\n"),
}
