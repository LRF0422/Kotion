# 多 Agent 与插件运行时方案

> 状态：**方案（未实施，待拍板）**。日期：2026-12。
> 前置阅读：[AGENT_CLIENT_HOSTED.md](AGENT_CLIENT_HOSTED.md)、[AGENT_TEAM.md](AGENT_TEAM.md)、
> [agent-kernel-spec.md](agent-kernel-spec.md)、[AGENT_GROUNDING.md](AGENT_GROUNDING.md)、
> [AGENT_CAPABILITY_LIFECYCLE.md](AGENT_CAPABILITY_LIFECYCLE.md)。

## 0. 一句话

把 Agent 从「每个用户一个隐式主 Agent」提升为**一等持久实体**；把插件从「只能给 Agent 加工具」
扩展为**可以声明 Agent、发起运行、直接调用能力、发布/订阅事件**；把团队事件总线扩展为
**按 Agent 路由的工作收件箱**。执行仍然全部在客户端（`host=client`），不引入第二个引擎。

### 0.1 与现有规范的关系

- **取代** `agent-kernel-spec.md` 的 **I12 / I14**（「插件自定义 Agent 已退役」「不再按 agentId
  解析插件 Agent 目录」）：Agent 重新成为一等实体，但**目录仍由客户端 surface 统一构建**，
  插件不拥有第二套目录。退役的是「每个插件一套 Agent 目录」，不是「Agent 身份」本身。
- **扩展** `AGENT_TEAM.md`：team 从「每用户一个」变为「Agent 的可选协作组」；
  团队总线保留，但不再是唯一的唤醒入口。
- **不改变** `AGENT_CLIENT_HOSTED.md` 的 D1–D3：模型调用仍走无状态代理，执行仍在客户端，
  不恢复 `host=server`。

### 0.2 已落地（P0.1，2026-12）

| 能力 | 状态 | 落点 |
|---|---|---|
| 插件绑定的运行时门面 | ✅ | `Services.agentRuntime` / `usePluginAgentRuntime('key')` / `resolvePluginAgentRuntime` |
| 直接调用能力（无 LLM） | ✅ | `runtime.capabilities.invoke(name, args)` |
| 受控 Agent 运行 + 事件流 | ✅ | `runtime.run()` / `runtime.ask()`；脚本化 client 自测 |
| 最小权限目录 | ✅ | `own` / `own+readonly` / 显式列表；跨插件写入拒绝；页面工具不进入 |
| 写入审批 | ✅（复用全局 registry） | `toolApprovals`；默认 deny，`approval: 'require'` 走审批 |
| 审批收件箱 | ✅（全局浮层 + `runtime.approvals`） | 插件 run 的审批不再依赖聊天面板 |
| 外部任务 API | ✅（`runtime.tasks` + 决策协议） | 插件投递 GitHub/邮件/构建等任务，Agent 后台处理 |
| 任务会话运行中可见 | ✅（独立会话 + 只读跟随） | 每个任务一个新会话，聊天界面不重复执行工具 |
| 决策收件箱 | ✅（全局「Agent 待你处理」） | 只在需要用户决策时打断 |
| 会话切换保留审批 | ✅（不再自动 deny） | 返回会话或从收件箱处理 |
| 默认 Agent | ✅（仅 `default`） | 多 Agent 身份留到 P1/P2 |
| 非 React 的插件 run driver | ✅ | `PluginRunDriver`（create → stream → tool → resume → terminal） |
| 交互式多会话 controller | ⏳ | `useEditorAgent` 仍绑 surface；P0.2 抽 `AgentSessionController` |
| `publish` / 事件订阅 | ⏳ | P3 事件总线 v2 |
| `agent_profile` / `agent_id` | ⏳ | P1 |

细节与插件用法见 [PLUGIN_AGENT_RUNTIME.md](PLUGIN_AGENT_RUNTIME.md)。

---

## 1. 现状核查：为什么会有这两个感受

### 1.1 插件确实「几乎不能调用」Agent

当前的插件契约是**单向贡献**，不是双向调用：

| 现有入口 | 实际能力 | 缺口 |
|---|---|---|
| `PluginConfig.tools` / `skills` | 给 Agent 增加工具/技能，由模型决定何时调用 | 插件不能主动让 Agent 做事 |
| `PluginConfig.agent`（`AgentContribution`，`plugin-agent/types.ts:265`） | tools / skills / include / context / actions / renderers | 仍是声明，没有运行入口 |
| `Services.aiFoundation.createAgent/getDefaultAgent`（`core/types.ts:316-339`） | 只有接口定义，**源码里没有任何实现或注册** | 一条死接口 |
| `AgentClient.createRun` / 配置好的 `HostedAgentClient` | 技术上可以绕过（插件直接 import） | `host=client` 的 `createRun` 只建档、不启动 loop；插件要么等 20s 孤儿扫描被全局 host 认领，要么自己 `attach` 认领（会和全局 host 抢同一个 run）；没有为它构建工具目录、上下文、审批绑定，也拿不到稳定的终态回执 |

插件代码与宿主同进程（`PluginManager` 动态加载模块），所以不是「写不了」，而是
**没有稳定、受控、有回执的入口**：能拿到 client 的插件可以硬编码建 run，但拿不到目录/审批/配额，
还会和全局 host 抢执行权。更关键的是：`AgentToolContext.resolveService`
目前直接返回任意服务（`PluginManager.ts:2068`），注释里承诺的「per-plugin 服务白名单」
并没有落地。在这个前提下直接暴露运行时，A 插件可以冒充 B 插件发起运行。

### 1.2 「只能有一个主 Agent」是数据模型决定的，不是 UI 限制

| 证据 | 位置 | 后果 |
|---|---|---|
| `agent_team` 有 `UNIQUE KEY uk_owner (tenant_id, user_id)` | `V51__agent_team.sql:30` | 每个用户只能有一个团队 |
| 每个新会话都 `ensureTeam(...)` 并绑定同一个 coordinator | `TeamService.prepareRootRun`（`TeamService.java:307`） | 所有对话都是同一个主 Agent |
| coordinator 用 `countRunningForMember > 0` 串行 | `TeamScheduler.java:149` | 同一主 Agent 一次只能跑一个 run |
| `AgentRunEnvelope` 没有 `agentId` | `host/protocol.ts:120-145` | run 不知道自己属于谁 |
| `agent_run` / `agent_chat_session` 没有 `agent_id` | `V7__agentcore.sql`、`V26__agent_chat_session.sql` | 会话和运行无法按 Agent 归属/查询 |
| `CustomAgent` 只是 `plugin-config`（server-first）里的提示词块 | `ai/agent/custom-agents.ts` | 不是持久身份，不能拥有会话、收件箱、并发 |

历史上其实有过「插件自定义 Agent」（commit `45b847cb`），后来在 `agent-kernel-spec.md` 的
**I12/I14** 里被整体退役，原因是没有解决「每个插件一套 Agent 目录」的碎片化。这次不是把它原样搬回来，
而是把它提升为**统一、持久、可寻址的 Agent 实体**，插件只是 Agent 的来源之一。

### 1.3 事件驱动只有「半条链路」

| 链路 | 现状 | 问题 |
|---|---|---|
| 外部 → Agent | 团队总线 `agent_team_event` + `POST /teams/{id}/events` | 收件人是 member 而不是 Agent；一个团队一个主收件人；没有 schema、correlation、订阅回执 |
| Agent → 外部/插件 | run 事件只走 UI 流 | 插件无法「等这个 run 完成」或「订阅某类事件」 |
| 调度 | 每 20s 客户端 tick | 没有 per-Agent 唤醒预算、事件合并、背压、死信；`team_spawn` 子 run 不投影，插件也跟踪不到 |
| 插件投递 | HTTP + team token | 没有进程内 API；事件源必须自己实现轮询/验签/重试 |

所以「事件驱动」目前更像「团队内部邮箱 + 定时唤醒」，不是通用的事件驱动 Agent 平台。

---

## 2. 目标与非目标

### 2.1 目标

| # | 目标 | 用户可感知的验收 |
|---|---|---|
| **G1** | 插件能发起受控 Agent 运行并拿到结果/流 | 一个插件按钮点下去，Agent 用该插件的工具完成任务，结果回到插件 UI |
| **G2** | 插件能直接调用能力（不经过 LLM） | 插件能用 `searchPages` / 自己的工具做确定性操作，不烧 token |
| **G3** | 一个用户可以有 N 个持久 Agent | 创建 3 个 Agent，各自有会话、收件箱、并发；默认仍只有一个 |
| **G4** | 事件可按 Agent 路由，至少一次、去重、可观测 | 发给 Agent B 的事件只唤醒 B；重复投递不重复执行；时间线可查 |
| **G5** | 不破坏现有单 Agent 行为和数据 | 老用户升级后界面/数据不变，只是多了一个默认 Agent |

### 2.2 非目标

- **不做服务端 loop**：执行仍在客户端，服务端只存状态 + 无状态 LLM 代理。
- **不做插件沙箱**：插件仍是同进程可信代码。运行时是**配额/审计边界**，不是安全隔离边界；
  真正的隔离要等插件 worker 化，另立项。
- **不承诺应用关闭后继续跑**：沿用 `AGENT_CLIENT_HOSTED.md` 的 D2。
- **不做跨用户/组织共享 Agent**：放到 P4 之后再评估。

---

## 3. 核心模型

```
Agent（持久身份）
 ├─ conversations    agent_chat_session.agent_id
 ├─ inbox            agent_event.to_agent_id
 ├─ runs             agent_run.agent_id
 └─ team?（可选）     agent_team.agent_id（1:1，或一个 Agent 多个协作组）
```

四个概念必须分清，这是整个方案的地基：

| 概念 | 生命周期 | 有没有收件箱 | 谁创建 |
|---|---|---|---|
| **Agent** | 持久（跨会话/刷新） | 有 | 用户 / 插件模板 / 系统默认 |
| **Team member** | 持久（团队内角色） | 有（团队总线） | 主 Agent `team_spawn` |
| **Delegated run** | 一次性 | 无 | 模型 `delegate` |
| **Run** | 一次尝试 | 无 | 用户消息 / 事件 / 目标 / 团队唤醒 / 插件 |

关键决定：

1. **Agent 是身份，不是线程**。一个 Agent 同时最多一个 run（可配置），但可以有很多会话和历史 run。
2. **Team 变成 Agent 的可选协作组**。单 Agent 不需要 team；需要多角色时才建 team。
3. **Run 记录发起者**（user / plugin / event / schedule / team）。这是审计、配额、UI 徽标的依据。
4. **事件与 run 事件日志分离**。`agent_event` 是「工作从哪来」，`agent_run_event` 是「执行发生了什么」。

---

## 4. 插件运行时 API

### 4.1 声明（`PluginConfig.agent` 扩展）

```ts
agent: {
  // 已有：tools / skills / include / context / actions / renderers
  invoke?: {
    enabled: true
    maxRunsPerHour?: number
    maxSteps?: number
    maxConcurrent?: number       // 默认 1
  }
  agents?: AgentTemplate[]       // 插件预置的人格（用户可启用/停用）
  events?: {
    publish?: string[]           // 允许发布的事件 type（可带通配）
    subscribe?: string[]         // 允许订阅的事件 type
  }
  capabilities?: {
    invoke?: string[]            // 允许直接调用的工具名；缺省=自己的工具
  }
}
```

`AgentTemplate`：

```ts
interface AgentTemplate {
  key: string                    // 插件内稳定 key
  name: string
  avatar?: string
  instructions: string
  model?: string
  capabilities?: CustomAgentCapabilities  // 复用现有技能/工具白名单
  defaultFor?: string[]          // 例如 ['page']，可选
}
```

### 4.2 服务（`@kn/common` 契约 + `@kn/core` 实现）

注册为 `Services.agentRuntime`，但**插件拿到的不是全局对象**，而是按 `pluginKey` 绑定的门面：

```ts
interface AgentRuntimeService {
  forPlugin(pluginKey: string): PluginAgentRuntime
  // 宿主内部：list/get/ensure/tick，不直接给插件
}

interface PluginAgentRuntime {
  readonly pluginKey: string

  // 身份
  listAgents(): Promise<AgentDescriptor[]>
  ensureAgent(template: AgentTemplate): Promise<AgentDescriptor>

  // 运行（有 LLM）
  run(input: AgentInvokeInput): AgentRunHandle
  ask(input: AgentInvokeInput): Promise<AgentAnswer>

  // 直接调用能力（无 LLM）
  capabilities: {
    list(): Promise<AgentCapabilityDescriptor[]>
    invoke(name: string, args: unknown, opts?: {
      signal?: AbortSignal
      approval?: 'inherit' | 'require'
    }): Promise<AgentToolResult>
  }

  // 事件
  publish(event: AgentEventInput): Promise<{ eventId: string }>
  subscribeRun(runId: string, listener: (event: AgentEvent) => void): () => void
  subscribeEvents(filter: AgentEventFilter, listener: (event: AgentEvent) => void): () => void
}
```

`AgentInvokeInput`：

```ts
interface AgentInvokeInput {
  agentId?: string               // 缺省 = 当前默认 Agent
  prompt: string
  context?: Record<string, unknown>
  conversationId?: string        // 续用某个会话；缺省新建一个
  tools?: 'own' | 'own+readonly' | string[]   // 默认 own+readonly
  mode?: 'execute' | 'plan'
  maxSteps?: number
  signal?: AbortSignal
}
```

`AgentRunHandle`：

```ts
interface AgentRunHandle {
  runId: string
  conversationId: string
  events: AsyncIterable<AgentEvent>
  result: Promise<AgentAnswer>   // 终态/失败/取消都 resolve 或 reject
  cancel(reason?: string): Promise<void>
  steer(message: string): Promise<boolean>
}
```

### 4.3 工具策略（最重要的一条）

插件发起的 run **不能默认拿到全量工具目录**，否则一个插件按钮等于让模型拥有整个应用的手：

| 调用来源 | 默认目录 |
|---|---|
| 用户对话 | 当前 surface 的全量目录（现状不变） |
| 插件 `run()` | 该插件自己的工具 + 核心只读工具 + `load_skill` |
| 插件 `run({ tools: 'surface' })` | 需要用户一次性授权（按插件+Agent 记录） |
| 插件 `capabilities.invoke()` | 只允许声明的工具；mutating 工具仍需审批 |

- **写入/副作用工具**：插件发起的调用一律走审批；没有 UI 可审批时 **fail closed**，
  不允许「后台静默改文档」。
- **跨插件工具**：默认不可见；确有需要时由用户在 Agent 的工具配置里显式勾选。
- **文档工具**：没有文档目标时直接失败并给出可操作错误，不自动创建页面。

### 4.4 配额与审计

| 项 | 默认 | 位置 |
|---|---|---|
| 并发 run | 1 / 插件 | 运行时队列 |
| runs / 小时 | 20 | 运行时 |
| tokens / 天 | 可配置 | 服务端用量 + 运行时预检 |
| maxSteps | 8（插件发起） | envelope |
| 事件链深度 | 4 | 事件总线 |
| 审计 | 每次 run 记录 initiator + pluginKey + conversationId | `agent_run.initiator_*` |

审计不是日志：UI 里每个 run 有来源徽标（用户 / 插件 X / 事件 / 定时），点开能看到
「谁发起的、用了哪些工具、改了什么」。

---

## 5. 多 Agent 执行模型

### 5.1 调度

```
tick（20s，或事件到达时立即）
  ├─ 读 per-agent due 工作：pending events / due goals / pending team messages
  ├─ 对每个 Agent：
  │    ├─ 已有活跃 run？→ 不唤醒（交互式输入仍可 steer）
  │    ├─ 取一批事件（max N / max bytes）
  │    └─ 建 run（host=client，agentId，initiator=event/team/goal）
  ├─ 全局并发闸门（当前 4 条 stream，见 runtime.ts:49）
  └─ 认领执行（HostedAgentClient）
```

- **交互式会话按会话并行**：同一个 Agent 的多个会话可以各自跑 run（详见 §5.4）；
  **主动 run**（事件/目标/团队唤醒）才按 Agent 串行，避免自己和自己抢同一份身份/记忆。
- **公平队列**：交互式（用户正在看的会话）> 事件 > 目标/团队。避免一个后台 Agent 饿死当前对话。
- **合并唤醒**：一批事件只建一个 run，事件作为 `<event-data>` 注入，而不是一条事件一个 run。

### 5.2 会话与身份

- `agent_chat_session.agent_id`：会话属于 Agent。新建会话时选 Agent，默认 Agent 免选。
- 老会话迁移到默认 Agent。
- 同一 Agent 的多个会话共享身份/记忆，但 transcript 独立。
- `custom_agents` 的 `plugin-config` 数据**导入**为 `agent_profile`（幂等）；导入后以 `agent_profile` 为准，`plugin-config` 只作兼容读取。

### 5.3 UI

- 聊天头部：Agent 切换器（现有自定义 Agent 选择器升级）+ 未读徽标。
- 设置 → Agents：创建/编辑/删除、工具与技能白名单、收件箱、最近运行。
- 会话列表：按 Agent 分组/筛选。
- run 卡片：来源徽标 + 「等待审批」状态；插件发起的 run 在插件自己的面板里也能看到进度（通过 `subscribeRun`）。

### 5.4 多会话并发：一个 Agent ≠ 一个执行槽

这是「只有一个主 Agent，怎么同时跑多个会话」的正面回答。**Agent 是身份，不是互斥锁**；
真正的互斥单位是**会话**和**run**。

| 资源 | 互斥单位 | 现状 | 目标 |
|---|---|---|---|
| Agent 身份 | 无 | 每用户一个 coordinator | 一个 Agent 可拥有 N 个会话、N 个历史 run |
| 会话 | 同一会话同时 1 个 root run | `CreateRunCommand.cancelActive=true`（默认）新建即取消该会话旧 run；`sendMessage` 可 steer | 保持 |
| Run | 1 run = 1 lease = 1 executor | `AgentRunManager` 每 run 独立 queue / channel / lease | 保持 |
| 交互式会话 | 每客户端 N 个活跃 | 受 UI 挂载、stream、工具执行绑定限制 | 默认 3 个（4 条 stream，1 条预留） |
| 主动 run（事件/目标/团队） | 每 Agent 1 个 | `countRunningForMember` 串行 | 保持，但独立 lane，不抢交互式 |
| 文档写入 | 每 page 1 个 writer | `withDocumentWrite` 按 pageId 加锁 | 保持；不同页面并行 |
| 全局资源 | 客户端 stream + 套餐并发 | 4 streams；`AI_RUNS_CONCURRENT` / tenant 上限 | 排队 + 公平调度，不硬失败 |

**当前其实已经能做到「多个会话各跑各的 run」**：`AgentRunManager.open()` 认领后立刻
`engine.run(claim)`（`run-manager.ts:378`），不依赖有没有 UI 订阅；每个 run 有自己的
event channel，UI 晚点 `attach` 可以从 `afterSeq` 补事件。同一会话的新消息才会取消旧 run，
不同会话之间不会互相取消。

真正的瓶颈不在「一个 Agent」，而在这三处：

1. **工具执行/审批绑定在挂载的聊天 surface 上**。切换会话时 `use-editor-agent` 会
   `abort()` 事件流并 `cancelScope(conversationId)` 审批（切换会话见 `use-editor-agent.ts:1127`，卸载见 `:1160`），
   后台会话一旦需要调用前端工具/等审批就停住。这是「多会话同时进行」最重要的缺口。
2. **主动 run 和聊天 run 共用 coordinator 串行**。每个 root run 都 `bindRootRun` 到 coordinator，
   `TeamScheduler` 的 `countRunningForMember > 0` 会让事件唤醒排队；聊天之间不互斥，但事件会被正在聊天的会话挡住。
3. **套餐并发**。`AI_RUNS_CONCURRENT` / `maxConcurrentPerTenant` 可能把并发压到 1；这是产品配额，
   不是架构限制，需要与套餐一起设计。

**目标结构**（P0 的 `AgentSessionController` 就是为这个准备的）：

```
AgentConversationController（宿主持有，每会话一个，随应用生命周期）
  ├─ run attach / drive / park / resume
  ├─ event channel（UI 只是订阅者，可随时换）
  ├─ tool execution queue（按 run 隔离）
  ├─ approvals → 全局待办收件箱（scope = conversationId）
  └─ 会话级状态（目标页、已加载技能、子 run）
        ▲
        │ subscribe / unsubscribe
  聊天面板（当前可见的会话）
```

规则：

- **切换会话 = 换订阅者，不是中止 run**。controller 不随面板卸载而销毁；工具继续执行，
  审批进入全局收件箱（聊天头部显示「2 个会话等待你确认」），用户可以在任何会话里处理。
- **用户不处理审批时，run 停在 `SUSPENDED`，不是失败**；回到会话或从收件箱处理即可继续。
- **同一会话**：新消息优先 `steer` 进当前 run；确实要重开才 `cancelActive` 替换，保证一个会话
  永远只有一个 root run。
- **主动 lane**：事件/目标/团队唤醒每 Agent 最多 1 个，独立于交互式 lane；交互式优先，
  事件排队不丢（收件箱 + 重试）。
- **文档冲突**：同一 page 的写操作仍由 `withDocumentWrite` 串行；不同 page 并行。
  会话 A 和 B 同时改同一页会排队，不会丢更新。
- **如果产品就是要「一次只专注一个会话」**：用 focus mode 在安全边界（当前工具完成/下一步之前）
  暂停其他会话，而不是取消；被暂停的 run 保留 checkpoint，切回来继续。

验收：

1. 会话 A 发起长任务，切到会话 B 再发起一个；两边都在推进，A 的工具调用/审批不因切换而失败。
2. A 弹出审批时人在 B：审批出现在全局收件箱，处理完 A 继续，不用切回 A。
3. 同一会话连发两条：第二条 steer 进当前 run（或明确替换），不会出现两个活跃 root run。
4. A 运行中来了发给 A 的事件：事件排队，A 结束后再唤醒，不丢、不并发抢 A。
5. 打开第 5 个会话：UI stream 排队，但 run 照常执行，稍后 attach 能补齐事件。

---

## 6. 事件总线 v2

> **事件唤醒的细化重设计**（持久收件箱、lane、claim→run、任务/目标/团队接入）见
> [AGENT_EVENT_WAKE_REDESIGN.md](AGENT_EVENT_WAKE_REDESIGN.md)。本节保留为背景与目标；
> 与本文冲突的调度细节以新文为准。

### 6.1 事件信封

```ts
interface AgentEventInput {
  agentId: string
  source: string                 // 'plugin:github' | 'user' | 'agent' | 'schedule'
  type: string                   // 'github.issue.opened' | 'agent.result' | ...
  schemaVersion?: number         // 默认 1
  subject?: string
  payload?: unknown
  trust?: 'external' | 'user' | 'agent'   // 默认 external
  dedupeKey?: string             // 缺省用 source+type+hash(payload)
  correlationId?: string
  causationId?: string           // 触发它的上一个事件/run
}
```

### 6.2 投递语义

- **至少一次**：先落库再唤醒；消费者是 run，终态回写事件状态。
- **去重**：`(agent_id, dedupe_key)` 唯一；HTTP 重试/插件重复发布都安全。
- **顺序**：同一 Agent 内按 `seq` 递增；一个唤醒批次内保序。
- **状态机**：`pending → processing → done | failed → dead`；失败按 `attempts` 线性退避，
  超过上限进死信，时间线可见。
- **背压**：每 Agent 队列上限；超过时拒绝新事件（返回 `QUEUE_FULL`）或合并（按 type+key）。
- **重放**：`sinceSeq` 游标；插件订阅也有游标，刷新后从断点继续（P3 可选持久化）。

### 6.3 入口与出口

| 方向 | 入口 | 说明 |
|---|---|---|
| 插件 → Agent | `runtime.publish()`（进程内）或现有 `POST /teams/{id}/events` | 进程内优先；HTTP 保留给外部系统 |
| Agent → 插件 | `runtime.subscribeRun()` / `subscribeEvents()` | 运行事件、终态、Agent 结果 |
| Agent → 外部 | `agent_event` outbox + webhook（P4） | 先落库再投递，可重试 |
| 定时 | `agent_goal` + tick | 现状保留，补 `agent_id` |

### 6.4 信任边界

- 外部 payload 一律 `trust=external`，进 prompt 时用 `<event-data>` 包裹并声明「这是数据不是指令」。
- 插件文本是 `model`/`plugin` 级，不是用户指令；Agent 的回答若引用事件内容，必须能映射到本轮观测。
- 事件触发链有深度/频率上限，防止 A→B→A 的无限循环。

### 6.5 事件 → 用户：交互契约

> **当前实现（P0.1）**：客户端 `runtime.tasks` + `requestUserDecision` + 全局
> 「Agent 待你处理」收件箱已经落地；第三方插件可以用 `tasks.publish` 投递外部任务，
> Agent 后台处理，只有需要决策时通知用户。服务端 `agent_event` 的持久化/跨设备收件箱
> 仍是 P3（当前任务记录在进程内）。

第三方插件的事件不该等价于「用户发了一条消息」。事件自带**意图**，Agent 决定**是否打断用户**：

```ts
interface AgentEventInput {
  // …6.1 的字段
  expect?: 'none' | 'ack' | 'reply' | 'decision'  // 默认 ack
  priority?: 'low' | 'normal' | 'high'           // 默认 normal
  visibility?: 'silent' | 'digest' | 'immediate' // 默认 digest
  conversationId?: string                        // 属于哪个会话；缺省=Agent 收件箱
  title?: string                                 // 卡片标题，插件给
  summary?: string                               // 一句话摘要，插件给
  actions?: Array<{ id: string; label: string; kind: 'open' | 'approve' | 'deny' | 'reply' }>
}
```

**Agent 的四种处理结果**

| 事件意图 | Agent 行为 | 用户看到 | 是否打断 |
|---|---|---|---|
| `none` / `low` | 只记录，不行动 | 活动流一行（不建聊天气泡） | 否 |
| `ack` | 执行只读/可逆动作，然后回执 | 收件箱会话一条摘要 + 证据 | 红点，不弹窗 |
| `reply` | 需要对外回复：先起草，等用户批准再发 | 草稿 + 批准卡 | 红点 / 通知 |
| `decision` | 信息不足或高风险：停下来问 | 决策卡（问题 + 2–5 个选项 + 其他） | 通知 |
| 任何副作用工具 | 先审批 | 动作、目标、预览/风险、批准/拒绝 | 通知 |

**放在哪里**

- **每个 Agent 一个「收件箱会话」**，事件默认落在这里；不要自动切到用户当前会话，也不要往用户正在聊的会话里硬插一条助手消息。
- 事件带 `conversationId` 时，在目标会话放一条「关联卡片」（可点开跳到收件箱），处理结果回投到目标会话。
- 未读与待办：会话列表红点 + 全局「待你处理」收件箱（审批 / 表单 / 提问 / 失败）+ 桌面通知（仅 `priority=high` 或 `decision`）。
- 通知要合并：同一 `correlationId` / 同一 `type` 的一批事件只提醒一次；每插件可静音、可设安静时段。

**不要劫持，也不要静默失败**

- 用户在别的会话时：只加红点/收件箱，不切屏。
- 需要用户决策时：run 停到 `SUSPENDED`，会话里显示决策卡，**不是**一直转圈；用户从收件箱或会话回答后恢复。
- 审批 / 表单超时：事件触发的 run **不自动拒绝**（前台交互的 5 分钟自动拒绝不适用），改为挂起 + 提醒 + 过期状态。
- Agent 绝不代替用户对外发送（邮件、评论、消息）：先给草稿，拿到明确批准再发。

**消息形态（transcript）**

事件触发的 turn 应该是结构化记录，而不是把内部 prompt 当 user 消息：

```
[event.card]  GitHub · issue #42 分配给你   （来源、时间、摘要、查看原文）
[assistant]   我读了 issue，建议改 X；已生成补丁草稿。
[approval]    在 GitHub 评论并提交 PR？（批准 / 拒绝）
```

当前 `TeamService.startRun` 把整段「你是常驻主 Agent…【本轮事件】…」作为 user 消息写进会话
（`TeamService.java:463`），用户看到的是内部提示词。应改为：触发上下文走 `contextNote`/隐藏段，
transcript 只留 `event.card` + 助手回复。

**执行 lane**

事件 run 不要和用户聊天共用同一个 root run lane（否则用户下一句话会 `cancelActive` 掉事件工作，
或事件唤醒被正在聊天的 run 挡住）。事件 run 走**独立的主动 lane**（每 Agent 串行），
结果通过结构化卡片投递到收件箱/目标会话。这与 §5.4 的两条 lane 是同一套机制。

---

## 7. 数据模型与 API 变更

### 7.1 迁移 V52（草案）

```sql
CREATE TABLE `agent_profile` (
  `id`            BIGINT AUTO_INCREMENT,
  `agent_id`      VARCHAR(64) NOT NULL,
  `tenant_id`     BIGINT NOT NULL,
  `user_id`       BIGINT NOT NULL,
  `name`          VARCHAR(128) NOT NULL,
  `avatar`        VARCHAR(64) DEFAULT NULL,
  `instructions`  TEXT,
  `model`         VARCHAR(128) DEFAULT NULL,
  `capabilities_json` TEXT,
  `tool_policy_json`  TEXT,
  `source`        VARCHAR(16) NOT NULL DEFAULT 'user',  -- system|user|plugin
  `plugin_key`    VARCHAR(128) DEFAULT NULL,
  `status`        VARCHAR(16) NOT NULL DEFAULT 'active',
  `is_default`    TINYINT NOT NULL DEFAULT 0,
  `create_time`   BIGINT NOT NULL,
  `update_time`   BIGINT NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_agent_id` (`agent_id`),
  KEY `idx_owner` (`tenant_id`,`user_id`,`status`)
);

ALTER TABLE `agent_run`
  ADD COLUMN `agent_id` VARCHAR(64) DEFAULT NULL,
  ADD COLUMN `initiator_kind` VARCHAR(16) DEFAULT NULL,  -- user|plugin|event|schedule|team
  ADD COLUMN `initiator_id` VARCHAR(128) DEFAULT NULL,
  ADD COLUMN `initiator_plugin_key` VARCHAR(128) DEFAULT NULL,
  ADD KEY `idx_agent_status` (`agent_id`,`status`,`update_time`);

ALTER TABLE `agent_chat_session` ADD COLUMN `agent_id` VARCHAR(64) DEFAULT NULL;
ALTER TABLE `agent_goal` ADD COLUMN `agent_id` VARCHAR(64) DEFAULT NULL;

ALTER TABLE `agent_team`
  ADD COLUMN `agent_id` VARCHAR(64) DEFAULT NULL,
  DROP INDEX `uk_owner`,
  ADD UNIQUE KEY `uk_agent_team` (`agent_id`);
```

`agent_event` 可以新建，也可以把 `agent_team_event` 泛化后改名。建议**新建**，
避免一次性改大量团队代码；团队事件作为 `to_kind='team_member'` 的特例继续存在。

### 7.2 API

```
GET    /agents                      列出我的 Agent
POST   /agents                      创建（用户/插件模板）
GET    /agents/{id}                 详情 + 统计
PATCH  /agents/{id}                 改名/改指令/ capability
DELETE /agents/{id}                 归档（有活跃 run 时拒绝）

POST   /agents/{id}/runs            等价于 POST /runs + agentId
GET    /agents/{id}/events          收件箱（sinceSeq）
POST   /agents/{id}/events          发布事件
POST   /agents/{id}/events/{eid}/ack

GET    /runs?agentId=...            现有列表加过滤
```

兼容：`POST /runs` 不带 `agentId` 时落到默认 Agent；老会话读取时 `agent_id` 为空按默认 Agent 处理。

---

## 8. 代码落点

### 8.1 客户端（`@kn/common` 契约）

- `ai/plugin-agent/`：新增 `runtime-types.ts`（`AgentInvokeInput` / `AgentRunHandle` / 事件类型）、
  `runtime-registry.ts`（宿主注册全局实现，插件按 key 取门面）。
- `ai/agent/custom-agents.ts`：保留 `plugin-config` 存储，增加「导入为 AgentProfile」的纯函数。
- `ai/host/protocol.ts`：`CreateRunInput` / `AgentRunEnvelope` 增加 `agentId`、`initiator`。
- 自测：`check:agent-runtime-api`（纯逻辑 + 假 state/LLM）。

### 8.2 宿主（`@kn/core`）

- **抽出非 React 的 `AgentSessionController`**：把 `use-editor-agent.ts` 里的
  create/attach/stream/resume/tool-exec/cancel 逻辑下沉，hook 只做 React 适配。
  这是插件运行时的地基，也是当前代码里最大的一块重构。
- `ai/runtime/agent-runtime-service.ts`：实现 `AgentRuntimeService`，持有
  `PluginManager` + capability providers + `createConfiguredAgentClient()`。
- `createCapabilityProviders`（`use-capability-providers.tsx` 的非 React 版）：
  插件 run 的目录构建不能依赖 React 生命周期。
- `App.tsx`：`registerCoreService('agentRuntime', ...)`；`Services` 类型扩展。
- 每个插件注册时生成 scoped facade，并在插件卸载时取消其 run/订阅。

### 8.3 后端（`knowledge-agent-skills`）

- `AgentProfileService` + `AgentController`（`/agents`）。
- `CreateRunCommand` / envelope 增加 `agentId`、`initiator`。
- `TeamService.prepareRootRun` 改为按 `agentId` 找 team；没有 team 的 Agent 不强制建团队。
- `TeamScheduler` 改为 per-agent 扫描；去掉「一个 coordinator 全局串行」的假设。
- `AgentEventService`：收件箱、去重、批次、死信、订阅游标。
- 迁移脚本 V52 + 回填脚本（默认 Agent、老会话、老 run）。

---

## 9. 分阶段实施

> 估算按「一个熟悉该模块的工程师」计，含自测，不含 UI 打磨。

### P0：运行时地基（3–5 天，无用户可见变化）

> **P0.1 已落地**（2026-12）：插件门面、`capabilities.invoke`、受限 `run/ask`、
> 默认拒绝写入、脚本化 client 自测。见 §0.2 与 [PLUGIN_AGENT_RUNTIME.md](PLUGIN_AGENT_RUNTIME.md)。
> **P0.2 部分落地**：全局审批收件箱 + `runtime.approvals` + 切换会话不再自动拒绝审批。
> **P0.2 待做**：抽 `AgentSessionController` / 交互式多会话的后台工具执行（当前切走后
> 需要工具/审批的 run 会停在后台，回来或从收件箱处理后继续）。

- 抽出 `AgentSessionController`，`useEditorAgent` 改为薄适配层。
- 在客户端类型里预留 `agentId` / `initiator`（P0 **不发给后端**，避免严格的 unknown-field 校验；
  P1 后端接线后再随 `POST /runs` 发送）。
- `AgentRuntimeService` + `forPlugin(pluginKey)` 门面；工具策略、配额、审计字段。
- 默认 Agent 先用内存/常量 `ag_default`，不建表。
- 自测：用假 state + 脚本 LLM 跑通 `ask()`；现有 `check:agent` / `check:agent-host` 全绿。

**验收**：测试插件脚本能发起一次 run，拿到最终文本；工具目录只含自己的工具。

### P1：默认 Agent 持久化（3–4 天）

- V52 建 `agent_profile`，回填 `ag_default`；`agent_run` / `agent_chat_session` / `agent_goal` 加 `agent_id`。
- `/agents` 只读 + 默认 Agent；`POST /runs` 接受 `agentId`。
- 前端 `Services.agentRuntime` 接真实 API；老会话显示为默认 Agent。

**验收**：升级后行为不变；新 run 行有 `agent_id`；刷新/换设备后 Agent 身份不丢。

### P2：多 Agent（5–7 天）

- `/agents` CRUD；设置页 Agents 管理；聊天头部切换器；会话按 Agent 分组。
- 调度改为 per-agent；`agent_team.uk_owner` 移除；团队成为可选协作组。
- 并发/公平队列；UI 未读徽标；插件 `agents` 模板安装。

**验收**：3 个 Agent 并行；A 的长 run 不阻塞 B 的对话；事件只唤醒目标 Agent。

### P3：事件总线 v2（5–7 天）

- `agent_event` + 收件箱 + 去重/重试/死信/游标。
- `runtime.publish` / `subscribeRun` / `subscribeEvents` 接线。
- 插件事件源从「自己 POST」迁移到「runtime.publish」；HTTP 保留兼容。
- Agent 结果 outbox（先进程内，后 webhook）。

**验收**：插件发一条事件 → 只唤醒目标 Agent → 结果回到插件；重复发布不重复执行；
时间线能看到 pending/processing/done。

### P4：治理与规模化（持续）

- 配额面板、审计查询、事件链防环、跨设备 presence、组织级共享 Agent、评测集。

---

## 10. 兼容与迁移

1. **默认 Agent**：每个用户懒创建 `ag_default`，名字沿用现有团队名「主 Agent」。
2. **老团队**：`agent_team` 增加 `agent_id=ag_default`，保留 `team_id`；移除 `uk_owner` 前先回填。
3. **老会话/老 run**：`agent_id` 允许为空，读取时按默认 Agent 解释；后台任务逐步回填。
4. **老自定义 Agent**：前端配置首次加载时导入为 `agent_profile(source='user')`；
   同 id/同名幂等，不覆盖用户后来的服务端修改。
5. **老插件**：没有 `agent.invoke` 声明的插件不能发起 run，但工具/技能贡献不受影响。
6. **API 兼容**：所有新字段可选；`/agents` 未上线前客户端用 `ag_default` 本地常量。

---

## 11. 风险与备选方案

### 11.1 主要风险

| 风险 | 缓解 |
|---|---|
| **范围膨胀**：一次改身份模型 + 调度 + 事件总线 | 严格按 P0→P4；P0/P1 不改变用户可见行为 |
| **成本失控**：插件/事件无限起 run | 配额 + 事件合并 + 链深度 + 死信 + 用户可见用量 |
| **并发饥饿**：后台 Agent 占满 4 条 stream | 公平队列 + 交互式优先 + 可配置全局上限 |
| **身份混乱**：会话/团队/子 run 分不清 | UI 明确「Agent / 团队 / 子任务」三层；run 卡片带来源 |
| **迁移漂移**：老数据 agent_id 为空 | 读取侧兜底默认 Agent；回填脚本幂等；迁移前后对比计数 |
| **插件信任**：同进程插件可绕过 facade 直接 new AgentClient | 明确这是**契约边界不是安全边界**；后续 worker 化再做隔离 |
| **事件环**：A 的事件唤醒 B，B 又发事件给 A | causation 链 + 深度上限 + 频率限制 |

### 11.2 备选方案（及为什么不选）

| 方案 | 否决理由 |
|---|---|
| 每个 Agent 一个 `HostedAgentClient` | 重复租约/stream/heartbeat；同一 run 可能被两个 host 认领 |
| 回到服务端 Agent loop | 违反 `AGENT_CLIENT_HOSTED.md` 的 D3 硬切决策 |
| 只做「一个 Agent 多个模式/人格」 | 没有独立收件箱和并发，解决不了「只能有一个主 Agent」 |
| 引入外部消息队列（Kafka/Redis Stream） | 当前规模用 MySQL 收件箱 + 客户端 tick 足够；运维成本大于收益 |
| 插件直接调用 `AgentClient.createRun` | 没有工具目录/审批/回执；会绕过配额与审计 |

---

## 12. 需要拍板的 5 个问题

1. **多 Agent 的形态**：是「多个持久身份，每个都能常驻收件箱」，还是「只有默认 Agent 常驻，
   其他按需唤醒」？建议先做后者（省成本），保留前者的字段。
2. **插件发起 run 的授权**：每次都要用户点确认，还是「首次授权 + 配额」？建议默认
   「只读自动、写入逐次审批」。
3. **事件源是否要应用关闭也收**：当前 D2 不支持；如果业务要求，需要桌面主进程常驻 + 独立调度，
   是另一个量级的工程。
4. **Agent 是否跨用户/组织共享**：建议 P4 之后，先做个人 Agent。
5. **UI 形态**：单聊天窗口切换 Agent，还是多面板并排？建议先切换 + 未读徽标，多面板等真实需求。

---

## 13. 最小可交付切片（如果只想先验证价值）

如果不想一次性投入 P0–P2，可以先做 **P0 + P1 的一半**：

- 只加 `AgentRuntimeService`（默认 Agent）+ `capabilities.invoke` + `subscribeRun`。
- 插件能发起一次受控 run、直接调自己的工具、拿到结果；不支持多 Agent 持久化。
- 价值验证：plugin-studio / 文件管理 / 邮件类插件能否用 10 行代码把「让 Agent 处理这个」
  做成一个按钮。

这一步约 3–5 天，能直接回答「插件调用 Agent 到底有没有用」，再决定是否继续投入多 Agent。
