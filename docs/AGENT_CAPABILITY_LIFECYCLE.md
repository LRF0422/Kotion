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
| I7 | "本会话已加载的技能"必须**跨进程重建**（持久化 + transcript 自愈），且清空会话时连带删除持久化副本 | 技能工具只在 `deferredTools` 里可路由，而 `deferredTools` 每轮重建；只存在内存里时，重开软件后 transcript 说着"工具一直可调用"、引擎却已经不认识它们 |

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
| **P0** | **重开软件后，本会话 `load_skill` 加载过的技能工具不再可路由**：客户端把"已加载技能"只存在内存里，重启即丢；transcript 里仍有 schema，提示词还说"已加载过不用再加载、工具一直可调用"，模型直接调用 → `unknown tool` / `TOOL_NOT_FOUND`，表现成"工具不可用" | **已修**：见 §4「已加载技能的持久化」 |
| — | run 中途目录变化 | 设计如此：冻结到下一轮（I6） |

---

## 4. 已加载技能的持久化（重开软件后的 `load_skill` 工具）

`loaded-skills` 是唯二决定"某个工具这一轮能不能被调用"的输入之一（另一是目录本身）：

```
load_skill 执行 → rememberLoadedSkill(conversationId, skill)
  → 下一轮 buildAgentRunInputs(loadedSkills) 把该技能的 requiredTools 放进 deferredTools
  → createRun.deferredTools → 该轮对它们可路由
```

`deferredTools` 是**每一轮**都要重新发的（引擎不为下一轮保留激活状态），所以这份记忆必须活得比进程长：

| 层 | 位置 | 作用 |
|----|------|------|
| 内存 | `ai/skills/loaded-skill-cache.ts` | 同进程内跨轮记忆（LRU 32 会话） |
| 持久化 | 同上，`app.agent-loaded-skills` / `loaded.<conversationId>` | 重开软件后由 `hydrateLoadedSkills()` 合并回来 |
| 自愈 | `rememberLoadedSkillsFromTranscript()` | 从 transcript 的 `load_skill` 步骤重建（**修复前就存在的会话**、换设备、持久化写入失败） |

配套约束：

- 恢复点在**会话打开处**：`plugin-ai` 的 `useSessionTranscript`（本地 seed + 引擎 transcript 各学一次）与
  `core` 的 `AIAssistantPanel`（引擎 transcript）调 `rememberLoadedSkillsFromTranscript`；
  三个界面（含 `use-workspace-agent`）的 `useLoadedSkills` 负责 `hydrateLoadedSkills`。
- 只认 `load_skill` **结果**里回显的规范技能名（`result.skill`），不认模型输的参数（可能是别名）。
- 清空/删除会话（`use-session-actions` → `forgetLoadedSkills`）必须**同时删持久化副本**，
  否则重新打开会把它 merge 回来。
- 先 `load_skill` 后读持久化副本时，写回是**并集**（`rememberLoadedSkill` 先 hydrate 再 persist），
  不允许用"本进程已知的几个名字"覆盖掉磁盘上更早的一份。
- 没有 storage 服务（早期启动、纯 SSR/测试）→ 退化为原来的纯内存行为，不抛错。

---

## 5. 排查清单（用户报"工具丢了"时）

1. DevTools 日志搜 `[Agent] run capabilities`：看这一轮 `tools/skills/deferred` 是否为空，
   是否只有内置工具（插件工具没进来）。
2. 搜 `[Agent] Plugin tool resolution failed`（本次新增的 error）：解析抛过异常、保留旧集合。
3. 搜 `[Agent] run created with no tools, skills or deferred tools`：这一轮是零能力 run，
   通常是白名单过滤或目录为空。
4. 看会话顶部选中的自定义 Agent，设置 → Agents → 该 Agent 的「技能与工具」：
   是否有条目显示为"不可用"（`unavailableCapabilityNames`）。
5. 确认对应插件在 Plugin Hub 是 Active；桌面端插件（plugin-studio 等）只在桌面宿主加载。
6. 若 `load_skill` 在目录里，让模型 `load_skill('<skill>')`：它读实时目录，可验证技能是否已注册。
7. 重开软件后报"工具不可用"：先看 `[Agent] run capabilities` 的 `deferred` 是否为 0。
   曾经的技能若一个都没回来，查 `app.agent-loaded-skills` 命名空间（键 `loaded.<conversationId>`）
   与 transcript 里的 `load_skill` 步骤 —— 两条路任一存在都应把工具重新放进 `deferredTools`。

---

## 6. 自测

```bash
pnpm --filter @kn/common check:custom-agents   # 白名单 / 缺口 note / load_skill 保留
pnpm --filter @kn/common check:agent           # 执行器与 run 生命周期
pnpm --filter @kn/common check:plugin-agent    # 插件工具目录
pnpm --filter @kn/common check:plugin-hot-swap # 热更后目录重建
pnpm --filter @kn/common check:loaded-skills  # 已加载技能的重启恢复（持久化 / transcript 自愈）
```