# 主题配色 / Agent 配色

主题配色插件（`packages/plugin-theme`）在原有「预设 + 主色」之外，支持整套自定义主题，
并把这套能力直接交给 Agent：用户既可以在对话里说「按雨夜森林的氛围换一套配色」，
也可以在设置面板的「AI 配色」里描述氛围。

## 引擎（`@kn/ui`）

- `packages/ui/src/components/theme/color-math.ts`：纯颜色数学（HSL/hex 解析、WCAG 对比度、
  自动选择可读前景色），不依赖 DOM。
- `packages/ui/src/components/theme/color-scheme.ts`：
  - `MANAGED_VARS` 覆盖表面、正文、主色、强调色、侧栏、图表等 30 个颜色变量；
    语义状态色（`--destructive`、`--success`）仍由 `globals.css` 管理。
  - `ColorScheme.customThemes` 保存自定义完整主题；`presetId` 可指向内置预设或自定义主题。
  - `addOrUpdateCustomTheme` / `removeCustomTheme` / `selectPreset` / `setAccentOverride`
    是设置面板和 Agent 工具共用的唯一写入路径。
  - 选择预设会清除主色覆盖；保存自定义主题默认选中并清除主色覆盖。
  - 读取存储、写入存储、应用 CSS 变量时都会重新校验（变量名白名单 + HSL 三元组），
    非法/未知数据自动回退，避免坏主题把界面变量写坏。
- `packages/ui/src/components/theme/palette.ts`：`deriveThemeFromBase` 从一个种子色派生完整
  浅色/深色配色；自动调整主色亮度保证主按钮文字达到 WCAG AA，并返回
  `checkThemeContrast` 的对比度报告。

样式仍然通过写入 `<html>` 的内联 CSS 变量实时应用，浅色/深色模式自动切换，
持久化键仍是 `kn-color-scheme`（在原有数据结构上向后兼容地增加 `customThemes`）。

## Agent 工具（`packages/plugin-theme/src/tools.ts`）

| 工具 | 读/写 | 作用 |
|---|---|---|
| `getThemeScheme` | 只读 | 当前预设、主色覆盖、当前模式变量、全部预设、可用主色、可管理变量 |
| `deriveThemePalette` | 只读 | 从种子色派生完整主题并返回对比度报告，不应用 |
| `applyGeneratedTheme` | 写 | 一步派生 + 保存 + 选中自定义主题 |
| `saveCustomTheme` | 写 | 手工提供 light/dark 变量并应用（同名覆盖） |
| `selectThemePreset` | 写 | 切换到内置或自定义预设，并清除主色覆盖 |
| `setThemeAccent` | 写 | 设置/清除主色覆盖（hex 或 HSL） |
| `deleteCustomTheme` | 写 | 删除自定义主题，正在使用时回退默认预设 |

所有工具 `scope: 'any'`，不依赖编辑器。写入型工具未声明 `readOnly`，因此在主对话中会走
常规工具审批；在插件面板发起的 run 里传 `approval: 'require'`，审批卡会出现在：
设置面板的「AI 配色」内、右下角全局「插件请求审批」收件箱（以及桌面系统通知）。

同时注册 `theme-color-design` 技能：描述如何把「雨夜森林 / 日落海边 / 莫兰迪灰粉」
等氛围映射为色相种子、如何使用 `harmony` 和 `light`/`dark` 覆盖、对比度硬性要求，
以及「工具成功后才能说已应用」等约定。技能按需加载，不会污染无关对话。

## 设置面板「AI 配色」

`ThemeSettings.tsx` 在预设卡片上方增加一个 AI 区域：

- 输入氛围描述（或点建议词），`usePluginAgentRuntime(pluginKey)` 发起 `tools: 'own'` 的受控 run；
- 实时显示当前动作（读取主题 / 计算配色 / 应用新配色…）与流式回复；
- 写入前在面板内直接显示审批卡（允许并应用 / 拒绝），也支持取消运行；
- 保存后的主题进入预设网格，标记「AI 自定义」，可再次选择或悬停删除。

## 国际化

设置面板的用户文案全部走 `useTranslation()`，资源在
`packages/plugin-theme/src/locales.ts` 的 `theme` 命名空间（`en` / `zh`）。
包括 AI 面板的标题/占位符/建议词/状态与审批文案、内置预设名、主色区与页脚说明。
插件设置项的 `label` / `description` 使用 i18n key（宿主设置对话框按 `t(key, key)` 渲染）；
发给 Agent 的指令与氛围前缀也跟随当前界面语言。Agent 工具与技能的描述是模型侧的静态元数据，
沿用仓库插件工具的约定，模型按用户语言回复。

## 自测

```bash
pnpm --filter @kn/ui check:theme          # 颜色数学、派生可读性、自定义主题生命周期
pnpm --filter @kn/plugin-theme build      # 插件打包
```

## 边界

- 主题状态与 Agent 工具都在渲染端进程内，不跨设备同步；自定义主题随本地 `kn-color-scheme` 保存。
- 最多保留 32 个自定义主题，超出后按保存顺序丢弃最早的。
- 对比度报告只检查主题自身定义的前景/背景对；没有覆盖的变量仍沿用 `globals.css`。
