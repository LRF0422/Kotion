# Agent 能力目录生命周期（工具为什么"突然消失"）

- 日期：2026-12-10
- 范围：`packages/common/src/ai/use-capability-providers.tsx`、`providers/ToolProvider.ts`、
  `capabilities/*`、`agent/custom-agents.ts`、`agent/use-editor-agent.ts`、`plugin-ai` / `core` 三个聊天界面
- 现象：同一个会话，重开软件后某个能力（插件工具/技能）不可用；模型说"本轮工具不可用"，
  用户看不出是配置、插件还是加载时序的问题。

---

## 1. 链路（一次 run 的工具是从哪来的）

```
插件注册表 (PluginManager.version / serviceRegistry)
  → useRegistryVersion / serviceEpoch 触发 rebindEditor(editor)
  → ToolProvider: 内置工具 + syncPluginTools(resolvePluginToolGroups(editor))
  → collectCapabilityCatalog(): metadata ∩ executable（两边都有才会被宣传）
  → filterAgentCatalog(): 按 scope/是否存在文档过滤（工作台没有文档时去掉 page 工具）
  → filterCatalogForCustomAgent(): 自定义 Agent 的技能/工具白名单（最后一层）
  → buildAgentRunInputs(): tools / skills / deferredTools + 学习过的技能
  → client.createRun(...)：**冻结进 run envelope，整轮不变**
```

任何一环拿到的是"当时那一刻"的状态；run 创建之后目录再变，也只影响下一轮。

---

## 2. 不变量（改这条链路时必须保持）

| # | 规则 | 为什么 |
|---|------|--------|
| I1 | **解析失败 ≠ 没有插件贡献**。`resolvePluginToolGroups` 失败/抛错时保留上一份插件工具，不得用空数组去 `syncPluginTools` | `syncPluginTools([])` 会删掉所有插件工具及其 metadata；一次启动期瞬时失败会让该会话整轮/整场没有这些工具 |
| I2 | run 输入在**发送时**读取（`runInputsRef`），不是渲染快照 | 插件注册 / 热更 / 技能加载在 render 之后落地时，按旧数组建 run 会少一批工具 |
| I3 | 插件注册表**和服务注册表**的变化都要触发 rebind | 工具工厂可能在 `resolveOptionalService()` 拿到 `undefined` 时闭包捕获；服务晚注册后只有重建才能复活 |
| I4 | 自定义 Agent 的配置缺口必须显式：`buildCapabilityGapNote` 进 contextNote；**配置了技能就保留 `load_skill`**（即使当前目录里暂时解析不到） | 否则白名单过滤后可能是"零工具"，模型只能猜原因；保留 `load_skill` 让晚注册的技能在 run 内仍可被发现（它读实时目录） |
| I5 | 每次 run 打一条 `[Agent] run capabilities`；零工具/零技能/零 deferred 时额外 warn | 用户报障时先看日志就知道"这一轮到底带没带工具" |
| I6 | 不在 run 中途改目录 | 协议上目录在 createRun 冻结；正确做法是让**下一轮**拿到正确目录，并让模型知道本轮缺什么 |

---

## 3. 已知失败模式

| 严重度 | 模式 | 现状 |
|--------|------|------|
| P0 | 插件工具解析瞬时失败 → `syncPluginTools([])` → 工具与 metadata 全删，且没有下一次 rebind（无文档的会话不再改编辑器） | **已修**：失败返回 `null`、保留旧集合、400ms 重试最多 2 次 |
| P0 | 点击发送用的是上一次 render 的 tools/skills/deferred；插件刚注册完的那一轮丢工具 | **已修**：`runInputsRef` 在发送时读最新值 |
| P1 | 服务晚注册（插件激活/热更）后，工厂闭包里的 service 为 `undefined`，工具"在列表里但用不了" | **已修**：`serviceRegistry.subscribe` 合并后触发 rebind |
| P1 | 自定义 Agent 白名单把目录过滤到零，模型自行解释成"工具不可用/换个会话" | **已修**：缺失能力写进 contextNote；`load_skill` 在配置了技能时保留 |
| P2 | 单个工具工厂 `create()` 抛错 → 该工具本轮不出现（`resolvePluginToolGroups` 的 per-tool catch） | 只 `logger.warn`，下一次 rebind 会重试；仍不可用时模型会看到它不在目录里 |
| P2 | 技能因 `requiredTools` 全不可执行被 `collectCapabilityCatalog` 丢掉（插件工具没注册时） | 目录自愈依赖 rebind；I1/I2/I3 修好后不会长时间停在这个状态 |
| — | run 中途目录变化 | 设计如此：冻结到下一轮（I6） |

---

## 4. 排查清单（用户报"工具丢了"时）

1. DevTools 日志搜 `[Agent] run capabilities`：看这一轮 `tools/skills/deferred` 是否为空，
   是否只有内置工具（插件工具没进来）。
2. 搜 `[Agent] Plugin tool resolution failed`（本次新增的 error）：解析抛过异常、保留旧集合。
3. 搜 `[Agent] run created with no tools, skills or deferred tools`：这一轮是零能力 run，
   通常是白名单过滤或目录为空。
4. 看会话顶部选中的自定义 Agent，设置 → Agents → 该 Agent 的「技能与工具」：
   是否有条目显示为"不可用"（`unavailableCapabilityNames`）。
5. 确认对应插件在 Plugin Hub 是 Active；桌面端插件（plugin-studio 等）只在桌面宿主加载。
6. 若 `load_skill` 在目录里，让模型 `load_skill('<skill>')`：它读实时目录，可验证技能是否已注册。

---

## 5. 自测

```bash
pnpm --filter @kn/common check:custom-agents   # 白名单 / 缺口 note / load_skill 保留
pnpm --filter @kn/common check:agent           # 执行器与 run 生命周期
pnpm --filter @kn/common check:plugin-agent    # 插件工具目录
pnpm --filter @kn/common check:plugin-hot-swap # 热更后目录重建
```