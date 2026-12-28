# Kotion Agent 前后端架构完整报告

> **2026-12 本地优先改造后更新**：桌面端 AI 已直连厂商，`/llm/stream` 代理已删除；常驻团队改为
> 客户端 `LocalAgentTeams`（`app.team`），服务端 TeamService / TeamScheduler / TeamController /
> TeamStore 与 V51/V56 表代码已移除；持久目标也已在桌面端本地化（`LocalAgentGoals`，
> once/manual/interval/cron/event）；服务端 Goal 实现也已移除（V50 表保留为历史）。本文中的
> 后端状态机/团队/代理描述为历史架构记录。
>
> 基于当前仓库真实代码（2026-12 工作区）整理。结论以代码为准，设计文档只作为佐证；文末列出关键文件索引与验证命令。
>
> 一句话概括：**Agent 的"大脑"（循环、工具执行、子 Agent、prompt 装配）已经整体搬到客户端渲染进程；后端退化为「运行状态存储 + 单写者租约 + 出网能力」。无状态 LLM 代理、服务端目标与团队内核均已移除；没有客户端在线时，任何 run 都不会自己推进。**
>
> 2026-12-02 已针对第 6 节 P0–P3 做一轮修复（计费、finalize、host 单测、目标语义、Grounding Phase 0/1、审批恢复、目标/团队 UI、todos fence、gate、配额、体积降级、host 默认）；逐项状态与剩余项见第 6 节。

---

## 0. 结论速览

| 维度 | 现状 |
|---|---|
| 循环在哪 | 客户端 `AgentRunEngine`（`packages/common/src/ai/host/engine/run-engine.ts`），每个渲染进程一个 `HostedAgentClient` 单例 |
| 后端做什么 | 持久化 run/event/checkpoint/input/terminal；租约与 fencing；事件 seq CAS；LLM SSE 代理；目标/团队 tick 状态机；会话转录投影；工具账本/表单 |
| 后端不做什么 | 不跑 AgentLoop、不调度 run、不执行工具、不维护 SSE run 流、不做服务端委派（`AgentLoop`/`GoalDispatcher`/`TeamDispatcher`/`RunStreamer` 已删除，仅剩 3 处过时 javadoc） |
| 一次 run 的写者 | 客户端是唯一事件写者；服务端是唯一裁判（`agent_run.last_seq` CAS + `batchId` 幂等 + `fencing_token`） |
| LLM 调用 | 客户端 → `POST /api/agent/v1/llm/stream` 无状态代理 → 各家 provider；代理不读不写会话/checkpoint/prompt |
| 目标/团队 | 服务端只做状态迁移，由客户端每 20s `POST /goals/tick`、`POST /teams/tick` 驱动；无人在线则停在待派发 |
| 会话历史 | 服务端权威：`agent_chat_session.model_messages_json` 是模型日志，`messages_json` 是纯投影 |
| 主要入口 | 工作台 kernel、dock/全页聊天、页内 AI 助手、编辑器 claim/隐藏编辑器 |

---

## 1. 全景架构

```mermaid
flowchart TB
  subgraph Client["客户端（浏览器 / Electron 渲染进程）"]
    UI1["工作台 KernelHomePage"]
    UI2["Dock / 全页 ChatConversation"]
    UI3["页内 AIAssistantPanel"]
    SDK["useEditorAgent / AgentClient SDK<br/>事件流、工具执行、审批、子 run"]
    ENGINE["HostedAgentClient<br/>AgentRunManager + AgentRunEngine"]
    TOOLS["EditorToolExecutor<br/>文档/页面/插件/桌面工具"]
    LLM["AgentLlmTransport<br/>SSE 解析"]
    STATE["AgentStateTransport<br/>REST 状态机"]
  end

  subgraph Server["knowledge-agent-skills（端口 7780）"]
    HOST["AgentHostController<br/>claim/heartbeat/events/checkpoint/finalize/inputs"]
    LEASE["HostLeaseStore / HostRunEventStore<br/>fencing + batch 幂等 + seq CAS"]
    SUP["DefaultRunSupervisor<br/>纯簿记 create/get/cancel"]
    PROXY["LlmStreamController<br/>无状态 SSE 代理"]
    GOAL["GoalScheduler / TeamScheduler<br/>client tick 驱动"]
    PROJ["SessionTranscriptProjector<br/>model log → UI 投影"]
    LEDGER["agent_tool_call / agent_form_request"]
  end

  subgraph Infra["外部"]
    DB[("MySQL")]
    REDIS[("Redis")]
    PROVIDER["DeepSeek / Anthropic / ..."]
  end

  UI1 & UI2 & UI3 --> SDK --> ENGINE
  ENGINE --> TOOLS
  ENGINE --> LLM --> PROXY --> PROVIDER
  ENGINE --> STATE --> HOST
  HOST --> LEASE --> DB
  HOST --> SUP --> DB
  GOAL --> SUP
  HOST --> PROJ --> DB
  SDK --> LEDGER
  PROXY -. 只读配置 .-> REDIS
```

### 1.1 职责边界（最重要的一张表）

| 能力 | 客户端 | 服务端 |
|---|---|---|
| 运行循环、步进、预算 | ✅ 唯一实现 | ❌ 已删除 |
| 事件编号（seq） | ✅ 本地连续编号 | ✅ 用 `baseSeq` CAS 裁决 |
| 事件持久化 | 推送批次 | ✅ 落库、幂等、回放 |
| 租约/单写者 | 持有并续租 | ✅ 发放/抢占/围栏 |
| LLM 调用 | ✅ 发起 | ✅ 无状态代理（鉴权/白名单/并发/重试） |
| 工具执行 | ✅ 文档/页面/插件/桌面/交互 | 仅 `team_*` 经 `/teams/tools`（按 runId 反查） |
| 系统提示词 | ✅ 装配 | ❌ 不生成 |
| 会话历史 | 展示缓存 | ✅ 权威投影 |
| checkpoint | 生成并 PUT | ✅ 按 seq 存储 |
| 目标/团队调度 | ✅ 20s tick + 认领 | ✅ 状态机 + 条件 UPDATE |
| 子 Agent | ✅ 同 host 内 spawn | 只存父子 run 关系 |
| 审批 | ✅ UI + 工具执行器 | ✅ 账本留痕 |
| 计费 | — | ⚠️ 代理 token 只打日志，未入账（技术债） |

---

## 2. 前端架构

### 2.1 分层与目录

```
packages/common/src/ai/
├── host/                         # 宿主契约 + 引擎（与 UI 无关，可单测）
│   ├── protocol.ts               # 前后端唯一协议：常量/类型/端点/错误码
│   ├── run-machine.ts            # 纯状态机
│   ├── lease.ts                  # 租约模型
│   ├── llm.ts                    # LLM 请求/帧类型
│   ├── tool-call-accumulator.ts  # 流式 tool_call 拼接
│   ├── state-client.ts           # 状态 API 接口
│   ├── host.ts                   # AgentHost 接口
│   └── engine/
│       ├── run-engine.ts         # ★ 客户端 Agent 循环
│       ├── run-manager.ts        # run 注册表：claim/attach/stream/resume
│       ├── journal.ts            # 事件批写 + seq 连续性
│       ├── in-memory-state.ts    # 运行态快照
│       ├── event-channel.ts      # 多订阅者事件通道
│       └── native-tools.ts       # 引擎内置工具
├── agent/                        # UI 侧 SDK
│   ├── use-editor-agent.ts       # 表面统一 Hook
│   ├── client.ts / client-factory.ts
│   ├── events.ts                 # SSE 帧解析、seq 校验
│   ├── editor-agent-state.ts     # 事件 → 视图状态
│   ├── tool-executor.ts          # 工具执行器
│   ├── tool-ledger.ts / tool-approval.ts / tool-batch.ts
│   ├── use-agent-stream.ts / use-pending-tools.ts / use-sub-runs.ts
│   └── browser-persistence.ts    # localStorage attach 缓存 + RunLock
├── capabilities/CapabilityCatalog.ts
├── kernel/                       # 工作台 surface（filter-catalog、surface-skills）
└── tools/                        # 自定义 Agent、记忆等工具定义
```

宿主实现（依赖浏览器/桌面能力）：

```
packages/core/src/ai/
├── host/
│   ├── api-transport.ts          # REST → /api/knowledge-agent/api/agent/v1
│   ├── llm-transport.ts          # POST /llm/stream 的 SSE
│   ├── run-host.ts               # ClientRunHost：start/attach/submit/resume/cancel/tick/detach
│   └── hosted-agent-client.ts    # AgentClient 子类，组合 AgentRunManager
├── agent/
│   ├── runtime.ts                # 注册 transport/persistence/单例/20s tick
│   └── browser-persistence.ts    # 见上
└── system-agent/AIAssistantPanel.tsx
packages/plugin-ai/src/ai/menu/ChatConversation.tsx   # 主聊天表面
packages/common/src/ai/kernel/use-workspace-agent.ts  # 工作台表面
```

### 2.2 四个真实入口

| 表面 | 文件 | 说明 |
|---|---|---|
| 工作台 | `packages/common/src/ai/kernel/use-workspace-agent.ts:231` | 无文档打开也可用；按 provider 动态扩 catalog |
| Dock / 全页聊天 | `packages/plugin-ai/src/ai/menu/ChatConversation.tsx:1042` | 1712 行；tab 常驻；`autoExecuteTools` 取决于目标是否就绪 |
| 页内助手 | `packages/core/src/ai/system-agent/AIAssistantPanel.tsx:287` | 每轮快照 + `agent.reset()` 做乐观 UI |
| 路由 | `packages/plugin-ai/src/index.tsx:57` → `/ai`；`packages/core/src/App.tsx:565` → `AIAssistantPage` | — |

所有表面共用 `useEditorAgent(options): EditorAgentApi`（`packages/common/src/ai/agent/use-editor-agent.ts:217`）：

```ts
start(messages, options?): Promise<void>
steer(messages): Promise<boolean>
attach(runId?): Promise<boolean>
approvePlan(approved, feedback?): Promise<void>
continueRun(): Promise<void>
retryConnection(): void
cancel(): Promise<boolean>
detach(): boolean
reset(): void
```

客户端实例解析顺序：`options.client ?? createConfiguredAgentClient() ?? new AgentClient()`（同文件 :262）。`createConfiguredAgentClient` 是**单例**，因为两个表面不能同时认领同一个 run。

### 2.3 一次对话的完整时序

```mermaid
sequenceDiagram
  participant U as 用户
  participant SDK as useEditorAgent
  participant M as AgentRunManager
  participant E as AgentRunEngine
  participant S as 后端 Host API
  participant L as LLM 代理

  U->>SDK: start(messages)
  SDK->>SDK: RunLock.acquire(conversationId)
  SDK->>S: POST /runs (clientRequestId, tools, skills, contextNote)
  S-->>SDK: runId, status=QUEUED
  Note over SDK,S: createRun 内部 ensure() 立即 claim，<br/>拿到租约+envelope 后才返回
  SDK->>S: POST /runs/{id}/claim (hostId, protocolVersion)
  S-->>SDK: lease(fencingToken), envelope, lastSeq, checkpoint
  SDK->>M: createRun() 内 attachClaim → 注册 ManagedRun
  M->>E: prepare + restore state
  loop 每个 step
    E->>S: heartbeat(lastSeq) → cancelRequested?
    E->>S: GET /inputs
    E->>S: PUT /checkpoint(seq, state)
    E->>L: POST /llm/stream (messages, tools)
    L-->>E: start / text.delta / reasoning.delta / tool_call.delta / usage / finish
    alt 有工具调用
      E->>E: 路由（plan/delegate/team/native/client）
      E->>S: POST /events (tool.requested, tool.completed…)
      E->>S: POST /runs/{id}/todos（若 update_todos）
    end
  end
  E->>S: POST /events (run.completed, 终态)
  E->>S: POST /finalize(baseSeq, messages, inputMessageCount)
  S->>S: 投影到 agent_chat_session（幂等一次）
  S-->>SDK: finalized=true
```

SDK `start` 的细节（`use-editor-agent.ts:411`）：

1. `startInFlightRef` 防重入；创建期间到达的新消息走 `client.sendRunMessage(lastStartRunIdRef.current, …)` 折叠，而不是丢。
2. `lock.acquire(conversationId)` 失败 → `transport-error` + `AgentControlError('RUN_BUSY')`。
3. 递增 generation、`executor.clearCache()`，`dispatch creating`。
4. 用 `client.getThread(id, true)?.activeRunId` 探测"创建成功但响应丢失"的 run。
5. `client.createRun({conversationId, messages, tools, skills, deferredTools, contextNote, spaceId, pageId, model, mode, temperature, maxTokens})`。
6. 保存 thread、`dispatch run-created`、`startStream(runId, 0, gen)`。

`attach`（:641）：store → `thread.activeRunId` → `listActiveRuns(id,5)`；锁重试 1s→10s，最多 5 次；RUNNING 且有 `lastSeq` 时只回放水位之后并恢复 `assistantText`，否则从 0 全量回放。`attachReplayThroughRef` 防止重复回放。

`steer`（:806）只有一次 `sendRunMessage`，失败返回 false，由调用方起新 run，而不是丢消息。

`cancel`（:841）：abort、拒绝审批、清 executor 缓存、停子 run、`cancelRun`、清 store、补发本地 `run.cancelled`。

`detach`（:884）在 `creating` / `waiting-tools` / `waiting-approval` / `suspended` 或仍有 pending tool/approval 时**拒绝**——工具 promise 和审批卡属于当前表面，不能换手。

无进展 watchdog：`NO_PROGRESS_TIMEOUT_MS = 240_000`，15s 检查一次；活动信号 = `lastSeq | phase | toolCalls | subRuns | toolRetryToken`。

### 2.4 运行状态机与事件协议

`EditorAgentPhase`（`packages/common/src/ai/agent/editor-agent-state.ts`）：

```
idle → creating → streaming → waiting-tools / waiting-approval / suspended
                    ↓
              completed | failed | cancelled
```

状态字段：`text, reasoning, steps, toolCalls, subRuns, plan, todos, pendingToolIds, suspendReason, error, finishReason, usage, toolRetryToken`。

事件 → UI 映射（`applyEvent`，同文件 :599）：

| 事件 | UI |
|---|---|
| `run.created` | phase=streaming |
| `step.started` | 新建 step |
| `text.delta` | 追加文本 + step + `answerStepId` |
| `reasoning.delta` | 可折叠"思考"块 |
| `tool.requested` | 工具带（按 callId 去重，带 kind/subRunId） |
| `tool.completed` | 更新状态/结果/错误，清 pending |
| `sub.spawned/completed/failed` | `subRuns`，子工具调用标 `subRunId` |
| `plan.proposed` | 计划卡 + waiting-approval |
| `todo.updated` | 整表快照 |
| `run.suspended` | waiting-tools / waiting-approval / suspended |
| `run.completed/failed/cancelled` | 终态 + 结束所有 running 调用 |

子 run 事件单独走 `applySubRunEvent`（:346）：预览截断 `SUB_RUN_PREVIEW_CHARS = 400`，单字段 step 上限 `24000`，不污染父级账本。

传输层（`events.ts`）：`acceptAgentEvent` 对 `seq<=cursor` 去重、**遇 gap 抛错**（`AgentSequenceGapError`），`control.error` 是带外信号。`readSseDataLines` 空闲超时 60s。

流恢复（`use-agent-stream.ts`）：最多 5 次外层重连，指数退避 `min(30s, 2^n)`，恢复首帧超时 30s；`lastSeq` 每 5 个 seq 落一次盘；生成器非终态结束 → 先 `getRun` 核对真实状态（终态就补发终态事件，**不再误报**），仍非终态才 `connection-stopped`（"事件流已结束，但运行没有返回终态"）；恢复静默时自动回退 `streamEvents(cursor)`，不轻易判死。

pending 工具（`use-pending-tools.ts`）：`PENDING_ACK_MAX_RESUBMITS = 3`，backoff 3s→6s→12s→20s，第 3 次强制尝试。

### 2.5 Host 契约与引擎

`packages/common/src/ai/host/protocol.ts` 是前后端唯一契约：

- 协议版本 `1`；单批最多 **500** 事件、**1.9MB**（`AGENT_HOST_MAX_BATCH_BYTES = 1_900_000`，低于本地存储 2MiB 的单值上限）。
- 错误码：`LEASE_LOST`、`LEASE_HELD`、`SEQ_CONFLICT`、`RUN_TERMINAL`、`INPUT_DUPLICATE`、`PROTOCOL_UNSUPPORTED`、`HOST_DISABLED`。
- 挂起原因：`waiting_tools`、`plan_approval`、`budget`、`children`。
- 端点（:396-437）：
  - `POST /runs/:id/claim|heartbeat|release|events`
  - `PUT /runs/:id/checkpoint`
  - `POST /runs/:id/finalize|inputs|inputs/ack|todos`
  - `GET /runs/:id/inputs|state`、`GET /runs`
  - `POST /llm/stream`、`POST /goals/tick`、`POST /teams/tick`、`POST /teams/tools`

`AgentRunEngine`（`run-engine.ts`，962 行）核心：

- `prepare(claim)`：`restoreRunState`（`schemaVersion=1`，不匹配直接抛错，不做迁移）→ `journal(startSeq=claim.lastSeq)`。
- `run = prepare + drive`。
- `drive` 每步：heartbeat → `consumeInbox` → 预算检查 → `saveCheckpoint` → `step.started` → `runModelTurn`。
- `runModelTurn`：`buildAgentPrompt({envelope,state})` → `llm.stream` → 累加 text/reasoning/tool_calls → 落库 `text.delta`/`reasoning.delta` → 有工具则 `routeToolCalls`，否则 `complete`。
- `routeToolCalls`：`present_plan` 走 plan gate（挂起等审批）；`delegate`/`wait_for_children` 走子 run；`team_*` 走服务端 `/teams/tools`；native tools 本地执行；其余进 `pendingToolCalls` 并 `parkForTools`（`run.suspended`）。
- `submitToolResults`：工具结果作为 durable input 回灌，而不是塞内存。
- 终态顺序：`checkpoint` → 终态事件 → `finalize`（顺序不能反，后端 `RunTerminalStore` 要求 run 已终态）。
- `MAX_STEPS` 默认 100；截断续写最多 3 次；`todoNudges` 防止模型假装更新 todo。

`AgentRunState` 关键字段：`messages/inputMessageCount/nextStep/maxSteps/assistantText/scratchpad/pendingToolCalls/todos/usage/planGateOpen/delegations/pendingPlanCallId/suspendReason/truncationContinues/todoNudges/appliedInputIds`。`appliedInputIds` 上限 200，防止 checkpoint 膨胀。

`AgentEventJournal`（`journal.ts`）：

- 唯一事件写者；本地连续 seq；batchId 幂等；`baseSeq` CAS。
- 超时/5xx/429 最多重试 2 次（200ms×n）。
- 响应丢失且 `SEQ_CONFLICT.lastSeq == baseSeq + len` → 视为已落库，直接接受。
- 任何 seq 空洞 → 停止运行并上报，不静默续写。

`AgentRunManager`（`run-manager.ts`，659 行）：

- `createRun` 强制 `host:'client'`，并把 native tools 注入 catalog。
- `attach = claim + prepare + replay`：非 RUNNING 回放 durable log；RUNNING 不回放（避免重复 UI 事件），从 checkpoint 恢复。
- 每个 run 串行 enqueue；10s 心跳；`listActiveRuns`、`recoverOrphanedRuns`。
- `resume` payload 转 durable input：`tool_results` 键 `tr:<runId>:<callIds>`，plan `pd:<...>`，continue `bd:<...>`。
- `spawnSubAgent` / `waitForSubAgents`；stream channel 支持 `afterSeq` 回放。

`ClientRunHost`（`run-host.ts`，210 行）：`start/attach/submit/resume/cancel/tick/detach`。`tick` 续租、取输入、响应 `cancelRequested`；**失锁立即停**。

`HostedAgentClient`（205 行）：继承 `AgentClient`，组合 `AgentRunManager`；`hostId` 存 `localStorage 'agentcore:host-id'`，`deviceId` 存 `sessionStorage 'agentcore:device-id'`；`tickGoals/tickTeam` 后 attach `startedRuns`；`recoverOrphanedRuns` 调 `listActiveRuns`；memory 走 create/list/deleteMemory。

运行时装配（`packages/core/src/ai/agent/runtime.ts:31`，`App.tsx:315` 调用）：

- transport：REST `AGENT_API_BASE='/api/knowledge-agent/api/agent/v1'` + LLM SSE。
- persistence：浏览器 store + `RunLock`。
- stream budget：`maxConcurrentStreams: 4`，`reservedForRootStreams: 1`（每个 stream 占一条长连接，浏览器 HTTP/1.1 每源约 6 条）。
- 单例工厂懒构造 `HostedAgentClient`。
- 20s tick（:66-89）：`tickGoals()` → `tickTeam()` → `recoverOrphanedRuns()`；goals 放最前，因为它可能创建 run（否则孤儿扫描要等下一轮）。

### 2.6 工具平面

**执行器**（`packages/common/src/ai/agent/tool-executor.ts`）：

```
execute(callId, toolName, args, owner?)
  → canMutate() 否决
  → resolveTools(owner, {mutating, requiresEditor, toolName})
  → resolveToolName
  → isToolAllowed 拒绝
  → 未知工具给出提示
  → withDocumentWrite(documentId, run)（写工具）
  → deadline（读 90s / 写 180s；`waitsForUser: true` 的工具**没有** deadline）
```

- 带 callId 缓存与 in-flight 去重，重复 `tool.requested` 不会执行两次。
- **等人**的工具（`askUserChoice`、`requestUserForm`、`getFormRequest{wait:true}`）在定义上标
  `waitsForUser: true`：超时等于替用户作答，模型会拿着"超时错误"继续往下做。这类工具只受自身
  wait 预算约束（动态表单默认 5 分钟），执行器不掐。
- `askForApproval` **fail-closed**：环境不支持审批时直接拒绝（"当前环境不支持人工审批，已拒绝该操作"）。
- UI 工具带对图片 base64 打 `dataOmitted: true`，避免把大图塞进事件/checkpoint。

**账本**（`tool-ledger.ts`）：`decideToolExecution({ledger, saved, safeToRetry})`：

- `completed` → `resume`；结果被截断 → `uncertain`。
- `started` / `uncertain` → 只有只读工具才重试。
- `awaiting_approval` → `uncertain`（"Until the host wires that path, do not silently run a side effect"）。

**审批**（`tool-approval.ts`）：默认超时 5 分钟，决策缓存 256 条；`level:'block'` 自动拒绝；`cancelScope(scope, reason)` 区分 detach/cancel/unmount。

**批次**（`tool-batch.ts`）：`decidePendingAck(view, pendingCallIds) → 'ack'|'resubmit'|'wait'`；`executablePendingCalls`；`pendingCallIdCandidates` **跳过 `kind==='backend'`**（注释：曾经把 web_search 误交给编辑器执行器）。

**工具分类**是 category 而不是名字前缀（`packages/common/src/ai/discovery/tool-metadata.ts`）：`document-read / document-write / document-delete / document-structure / layout / interaction / web / page / plugin / discovery`。命名空间已移除（`plugin-agent/namespace.ts` 的 `toAgentWireName()` 已废弃，直接返回本地名；理由：命名空间让工具只能用一个没人会写的名字访问）。`AGENT_TOOL_WIRE_NAME_MAX = 64`。

**引擎内置工具**（`native-tools.ts`）：`update_todos`、`get_scratchpad`、`update_scratchpad`、`get_run_state`、`remember`、`recall_memory`、`forget_memory`、`web_search`、`web_fetch`、`present_plan`、`delegate`、`wait_for_children`；`team_spawn/team_publish/team_inbox` 仅在 `teamRun` 时注入。todos 最多 30 条，scratchpad 上限 20000 字符。

**执行归属**：

- 客户端执行：文档/页面/插件/桌面/交互/记忆读。
- 引擎内置（`kind:'backend'`）：`web_search`、`web_fetch`、`remember/recall/forget`、scratchpad、`update_todos`、`delegate/wait_for_children`、`team_*`、`present_plan`、`get_run_state`、`save_conversation_as_skill`。它们只"声明给模型看"，真正执行在各宿主。
- `task.*`/`ssh.*` 是桌面 bridge 能力，不是 agent 工具名。

### 2.7 Prompt / 技能 / 能力装配

- **Prompt 在 `packages/common/src/ai/host/prompt.ts`**（不存在独立的 `ai/prompt/` 目录）。
  - `buildAgentSystemPrompt(toolNames)`：只声明实际存在的内置工具，避免"提示里说有、实际没有"。
  - `buildAgentPrompt({envelope,state})`：domain-blind；客户端领域只通过工具描述和技能片段进入。
  - **index 0 稳定**（prefix cache 友好）；子 run 自带 system 时不重复插入；`noTools+instruction` 时 instruction 作为唯一 system；system **不写入** `state.messages`（checkpoint 更小）。
- **能力目录**：`collectCapabilityCatalog(skillProvider, toolProvider, options)` 全量内联到每次请求（"前端不做能力发现"）；调试可用 `?toolBudget=` 覆盖。
- **装配**：`buildAgentRunInputs(catalog, {loadedSkills?, activeCapabilities?}) → {tools, skills, deferredTools}`；`DEFAULT_TOOL_BUDGET = 0`（不限；旧的 112 会截断成 35 个插件槽，破坏多工具能力）。
- **能力包**：`capability:*` 技能只有在 surface 传 `activeCapabilities` 时才 eager；否则只作为索引，由 `load_skill` 按需加载。文档能力因此不是默认身份（`docs/AGENT_DOCUMENT_DECOUPLING.md`）。
- **自定义 Agent**：`filterCatalogForCustomAgent` 是唯一强制点，三个界面都在 scope 过滤**之后**调用；`load_skill` 另用 run 的 `allowedSkills` 兜底；执行器再查一次 `isToolAllowed`。
- **scope 过滤**（`kernel/filter-catalog.ts`）：`agentToolAvailableAtScope(meta, hasDocument)`——插件来源、`requiresEditor===false`、`interaction` 永远可用；`scope:'any'|'workspace'` 永远可用；文档类需要 live editor；**未知 meta 一律 false**。
- **工作台提示**：`kernel/surface-skills.ts` 注入 `workspaceHomeSkill`（"没打开文档是正常起点，先问用户写哪里"）。

### 2.7.1 一次模型调用的上下文从哪来

1. **创建 run 时（服务端）**：`SessionTranscriptProjector.prepareHistory` 从 `agent_chat_session.model_messages_json` 取权威历史，叠加 memory/saved-skill 注入（profile 与 thread summary 改由桌面端本地注入），连同前端采集的 `tools/skills/deferredTools`、`contextNote`、`instruction` 一起冻结进 `agent_run_envelope`。
2. **认领时（客户端）**：`attachClaim` 用 envelope 恢复 `toolCatalog`；若 `noTools=false`，追加 `withNativeTools`（团队 run 再 `withTeamTools`）。所以目标/团队 run 的 envelope 工具目录是空的，但认领后仍有内置工具（web/memory/scratchpad/todos/team 等），只是没有文档/插件等 surface 工具。
3. **每步（客户端）**：`state.messages`（envelope 历史 + 本 run 新消息，来自 checkpoint）→ `buildAgentPrompt` 在 index 0 放 system，再拼本轮上下文 → `/llm/stream`。system 不写入 `state.messages`，checkpoint 因此更小。
4. **工具结果**：以 durable input 回灌，作为 `tool` 消息进入下一轮；工具 schema 在 run 生命周期内不变（envelope 冻结），保证 prefix cache 与行为可复现。
5. **裁剪**：只在客户端 checkpoint/消息层做；`MAX_STEPS` 默认 100，达到后截断续写最多 3 次，而不是静默结束。

### 2.8 持久化、恢复与多表面

`packages/core/src/ai/agent/browser-persistence.ts`：

- **localStorage，不是 IndexedDB**：`agentcore:run:`（TTL 7 天）、`agentcore:tool-results:`、`agentcore:lock:`。
- `RunLock` 优先 Web Locks（`ifAvailable`），回退 localStorage 心跳：`LOCK_HEARTBEAT_MS = 2000`、`LOCK_STALE_MS = 6000`，带 epoch fencing；警告"Never mix lock backends"。
- 服务端状态权威；本地只是 attach 缓存（刷新后能秒开，断网时仍能显示上次内容）。

路由缓存（`docs/ROUTE_CACHE.md`）：`ChatConversation`、`AIAssistantPanel` 在 `<RouteCacheOutlet />` 下**离开也不卸载**，run 会继续流式推进；因此必须有 `agent-surface.ts`（`AgentSurfaceId = 'dock' | 'kernel'`）+ `useRouteCacheActive` 协调。`claimAgentSurface`/`releaseAgentSurface`/`canYieldAgentSurface(phase, pendingToolIds, pendingApproval)`：对方在忙时显示 banner，到了安全边界才 `detach + release`。

### 2.9 目标 / 团队 / 后台 / 表单（前端）

- **目标/团队没有专门 UI**：grep `tickGoals|GoalPanel|TeamPanel` 只命中 `runtime.ts` 和 `hosted-agent-client.ts`；它们只通过工具调用和 transcript 出现。
- 现有面板：`ChatHeaderActions.tsx:107-112` → `BackgroundTasksPanel`、`FormRequestsPanel`、`SessionTasksPanel`（轮询 `GET /session-tasks`，`OPEN_FRESH_MS = 3000`，404 显示加载失败+重试）。
- 表单：`FormRequestCard`/`UserChoiceCard`；8 种字段，单表最多 20 字段，等待 5 分钟；答案与后台结果只在 `surfaceOwner==='dock' && !shouldYield` 且 phase 真正 idle 时以 `sender:'user'` 回灌。
- 后台任务：`wait` 默认 60s、上限 80s；最多 100 个；监控引擎用 `dev.logsSince`/`task.*` 增量日志。

### 2.10 Web 与桌面差异

- `registerAgentRuntime` 只在 `packages/core/src/App.tsx:38/315` 调用，**渲染进程唯一宿主**。
- `apps/desktop/src/main` 没有 agent loop/host/ticker/run 持久化（grep 仅 incidental mentions）。
- 桌面差异只是能力：`storage.*` 走主进程 SQLite（Web 回退 localStorage）、`task.*`/`ssh.*`/`dev.*` 原语、safeStorage。
- 结论：Electron 不改变 agent 行为，只改变哪些工具能成功。

---

## 3. 后端架构

### 3.1 模块与部署

| 模块 | 角色 |
|---|---|
| `knowledge-service/knowledge-agent-skills` | Agent 服务（端口 **7780**）；全部运行状态、LLM 代理、目标/团队状态机、会话投影、工具账本、远程技能 |
| `knowledge-service-api/knowledge-agent-api` | 纯 DTO jar（`ChatMessage`、`ChatCompletionRequest`、`ToolDTO`、`SkillDTO`、`AgentError`、`IAgentClient` feign）；无逻辑、无 Bean |
| `knowledge-tool/knowledge-core-agent` | 生产者侧 SDK：`@AgentSkill`、`@SkillTool`、`@ToolParam`、`AgentSkillRegistrar`、`AgentSdkInvokeController`、心跳/调用请求；其他微服务用它注册技能 |
| `knowledge-gateway` | Spring Cloud Gateway；`discovery.locator.enabled=true`，按 Nacos 服务名路由。**仓库里没有显式 agent 路由表**，真实前缀在 Nacos 配置 |

装配：`AgentCoreAutoConfiguration`（`@MapperScan("com.knowledge.agent.core.mapper")`、`@EnableConfigurationProperties`）；`AgentSkillsApplication` 上 `@EnableScheduling`。Java 8、Spring Boot 2.7.1。

### 3.2 状态 API（AgentHostController）

`AgentHostController.java:72`，`@RequestMapping("/api/agent/v1")`，559 行；DTO 在 `core/web/dto/AgentHostDtos.java`，与 `protocol.ts` 1:1。

| # | 端点 | 语义 |
|---|---|---|
| 1 | `POST /runs/{id}/claim` (:123) | 单写者选举；bump `fencing_token`；返回 `lease/envelope/status/lastSeq/checkpoint/pendingInputs` |
| 2 | `POST /runs/{id}/heartbeat` (:167) | 续租；`cancelRequested` 合并租约结果与 `RunCancelFlag`；终态短路 |
| 3 | `POST /runs/{id}/release` (:189) | 幂等释放（`expires_at=0`，token 仍递增） |
| 4 | `POST /runs/{id}/events` (:207) | 事件批写；`batchId` 幂等 + `baseSeq` CAS |
| 5 | `PUT /runs/{id}/checkpoint` (:235) | 按 seq 后写胜；不能超前于事件日志 |
| 6 | `POST /runs/{id}/finalize` (:263) | 终态 run 投影进会话，恰好一次 |
| 7 | `POST /runs/{id}/inputs` (:307) | 用户决策进 inbox；**无 fence**（同 owner 任意设备可写） |
| 8 | `GET /runs/{id}/inputs` (:337) | 拉未读输入，有上限 |
| 9 | `POST /runs/{id}/inputs/ack` (:348) | 消费确认；**有 fence**；顺序必须 consume → append event → ack |
| 10 | `POST /runs/{id}/todos` (:379) | 镜像 `update_todos` 到 `agent_session_task`；**无 fence**、失败吞掉 |
| 11 | `GET /runs/{id}/state` (:420) | 只读重建；`host` 缺省 `"server"`（兼容旧行） |

身份永远来自 JWT（`AgentStateIdentity.require()`），body 里的 id 不可信；"不存在"与"不是你的"同为 `RUN_NOT_FOUND` 404。

### 3.3 租约 / 围栏 / CAS / 幂等

**HostLeaseStore**（425 行）：

- 锁行 `agent_host_lease`，epoch 是 `fencing_token`；TTL 夹在 2s–300s。
- `claim`：协议不符 409 `PROTOCOL_UNSUPPORTED`；终态 409 `RUN_TERMINAL`；活租约且同 host+device 且 `takeover` → `takeoverOwn`（token+1，刷新页围栏旧 tab）；否则 409 `AGENT_LEASE_HELD`。
- 过期抢占 SQL（`AgentHostLeaseMapper.claimExpired`）是真正的裁决：

  ```sql
  UPDATE agent_host_lease
     SET host_id=#{hostId}, device_id=#{deviceId},
         fencing_token=fencing_token+1, expires_at=#{expiresAt}
   WHERE resource_kind=#{kind} AND resource_id=#{resourceId}
     AND expires_at < #{cooldownCutoff}
  ```

  `cooldownCutoff = now - cooldownMs`（默认 2s）：行还在冷却期就 0 行 → "lease is in its post-expiry cooldown"。
- 首次租约 INSERT `fencing_token=1`；`DuplicateKeyException` 回退 `claimExpired`。
- `heartbeat` 续租，0 行 → 409 `AGENT_LEASE_LOST`；`renewOrThrow` 用于 checkpoint、input ack（"a write is a heartbeat"）。

**HostRunEventStore**（355 行）：

- 允许的事件类型 16 种；`TERMINAL_TYPES = {RUN_COMPLETED, RUN_FAILED, RUN_CANCELLED}`。
- 拒绝 `control.error`（带外信号，绝不落库）、未知类型、非批次末尾的终态事件。
- 先查 `replayOf(runId,batchId)`：重复批次直接 `replayed=true`。
- `DuplicateKeyException` → 再查 replay → 否则 `diagnose()` 区分 `RUN_TERMINAL`/`AGENT_LEASE_LOST`/`AGENT_SEQ_CONFLICT`（带 `lastSeq`）。

**RunEventAppendTx**（139 行）事务核心（单独 Bean，避免自调用代理失效）：

```java
batchMapper.insert(batch)                 // PK(run_id,batch_id) 幂等仲裁
runMapper.casLastSeq(runId, baseSeq, lastSeq, hostId, fencingToken, now)  // 0 行 → Rejected
eventMapper.insertClientBatch(rows)
runMapper.updateStatusIfActive(...)       // 非终态：RUNNING / SUSPENDED / WAITING_TOOLS
runMapper.markTerminalIfActive(...)       // 终态：status NOT IN (terminal) 守卫
```

非终态状态推导：出现 `run.suspended` 且 payload 是 `plan_approval`/`budget` → `SUSPENDED`，否则 `WAITING_TOOLS`。

**HostCheckpointStore**（195 行）：`seq > lastSeq` 直接 400（"append the events first"）；否则 `updateIfNotNewer`/`insertIfAbsent`；旧 seq → `applied=false, reason="stale_seq"`。两种形状：带数字 `schemaVersion` 的 map 原样存；带 `messages` 的走 `CheckpointCodec`。

**RunInputStore**（285 行）：kind `user_message|tool_results|plan_decision|budget_decision`；状态 `pending|consumed`；`UNIQUE(run_id, idempotency_key)` + `UNIQUE(input_id)`；重复返回已有行并标 `duplicate=true`。payload 校验是硬契约：`user_message.content` 必须字符串；`tool_results.results` ≤200、每项 `{callId:String, ok:boolean}`；`plan_decision.approved`/`budget_decision.granted` 布尔。

**RunTerminalStore**（229 行）：`finalize` 要求 run **已经终态**（否则 409 "append the terminal event before finalizing"）；`INSERT IGNORE` 决定 `projected`（恰好一次）；清 thread 的 active-run 指针；投影失败会删 terminal 行并抛 `PROJECTION_FAILED`，允许重试。`messages` 为空 → `no_java_checkpoint`；`inputMessageCount<=0` → `input_message_count_missing` 并跳过投影（"0 会让所有消息都像是本 run 的"）。

### 3.4 run 创建：纯簿记 + 冻结 envelope

`DefaultRunSupervisor`（352 行）javadoc 写得很清楚：*"Durable run bookkeeping — and nothing else … no startLoop, no lease renewal, no reconcile and no executor: a run with no client attached simply stays QUEUED until a host claims it."*

`createInternal`（:120-208）：

1. `conversationId` 必填；`clientRequestId` 幂等（`V53` 唯一键），重试不会重复扣配额。
2. `RunQuota.checkCreateAllowed`（租户速率 + 并发 + entitlement）。
3. 根 run 注入 memory/saved-skill 行与 title；profile、thread summary 已由客户端本地注入，`transcriptProjector.prepareHistory(...)` 投影历史。
4. `runStore.persist`；`runMapper.updateHost(runId, "client")`（:157，**只写一次**，claim/cancel 都靠它分支）；`saveHot`。
5. `envelope`（:215-242）写 `agent_run_envelope`：`runId, conversationId, parentRunId, host, model, mode, spaceId, pageId, messages, toolCatalog, deferredTools, contextNote, instruction, temperature, maxTokens, maxSteps, safetyMaxSteps, historyInsertIndex, noTools, teamRun, createdAt`；`messages` 是受限客户端窗口（根 run），`historyInsertIndex` 指向完整规范日志（同时持久化到 `agent_run.history_insert_index`，V60）；`safetyMaxSteps` 是客户端绝对步数兜底。失败抛 `IllegalStateException("无法冻结客户端运行输入：…")`。

`get(runId)`（:259）合并 checkpoint 的 `assistantText`/`pendingTools`，`suspendReason=="plan_approval"` 时带 `pendingPlanCallId`。

`cancel(runId)`（:328-341）**只** `cancelFlag.mark(runId)` + 递归子 run：如果这里写 `CANCELLED`，会把宿主自己的终态 append 围栏掉；取消是心跳里观察到的**信号**，由宿主自己写 `run.cancelled`。

`POST /runs`（`web/EditorAgentController.java:92`）：组装 `CreateRunCommand`（tools/deferredTools/skills 的 fragment/index 分流、instruction/contextNote/noTools/maxSteps/systemPrompt），根 run 先 `teamService.prepareRootRun`（best-effort），再 `supervisor.create` / `createChild`，最后 `view.setHost("client")` 并 `teamService.bindRootRun`。

### 3.5 无状态 LLM 代理

`LlmStreamController.java:134`：

```
POST /api/agent/v1/llm/stream
  produces=text/event-stream
  headers: Idempotency-Key, X-Agent-Protocol-Version（不匹配 400）
  body: {model?, messages, tools?, toolChoice?, temperature?, maxTokens?, meta?, requestId?}
```

管道（:135 起）：

1. JWT 用户 → tenant → 协议版本。
2. `requestId = body.requestId || Idempotency-Key || UUID`。
3. `LlmProxyRequestFactory.prepare()`：形状 + 模型白名单**在任何 provider socket 之前**完成。
4. `requireRunOwnership(meta.runId)`（:250）：403 `LLM_RUN_NOT_OWNED`，与"不存在"不可区分。
5. `acquireSlot(provider)`（:264）；响应头 `Cache-Control: no-cache`、`X-Accel-Buffering: no`、`X-Request-Id`、`X-Model-Used`。
6. `new SseEmitter(0L)`（:171），`LlmStreamBridge` 跑在专用池（core 4 / max 128 / `SynchronousQueue` / `AbortPolicy`）；溢出 503 `PROXY_SATURATED`。

**帧类型**（`LlmStreamFrames.java`）：`start{requestId,model,provider}`、`text.delta{content}`、`reasoning.delta{content}`、`tool_call.delta{index,id?,name?,argumentsDelta?}`、`usage{promptTokens,completionTokens,cachedPromptTokens}`（总在 `finish` 前发，provider 没报就发 0）、`finish{reason}`、`error{code,message,retryable,stage}`，`stage ∈ {before_first_delta, after_first_delta}`。

**模型白名单**（`LlmModelResolver`）：任一 provider 的 `findModelConfig` → 显式 `provider/model` 拆分 → 显式未知 `404 LLM_MODEL_NOT_FOUND` → 空 model 用 `agent.default-model`。刻意与 `LlmClientFactory`（静默回退）相反：账单上的模型名必须就是 UI 看到的。

**请求归一化**（`LlmProxyRequestFactory`，352 行）：角色只收 `system|user|assistant|tool`；丢掉空/未知角色、没有 `toolCallId` 的 tool 消息；assistant `tool_calls` 统一 `type:"function"`、缺 arguments 补 `""`；拒绝"只有 tool 结果"的请求；工具按名去重并剥掉内部键（`kind/readOnly/source/teamOnly`，严格 provider 会 400）；`toolChoice` 收 `auto|none|required` 或函数名；temperature 夹 `[0,2]`（默认 0.7）；maxTokens `1..模型上限`（默认 4096）；`.stream(true)` + **`.includeUsage(true)`**（"不要求就不报 usage，每次调用都计 0 token"）。

**重试**（`LlmStreamBridge`，498 行）：`maxAttempts = 1 + min(2, max(0, config.maxAttempts-1))`；只有 `retriable && !anyDelta` 才重试（半个 tool call 绝不重试）；尊重 `Retry-After`（有上限），否则指数退避 + ≤20% jitter；429→`RATE_LIMITED`，≥500→`PROVIDER_ERROR`，`PrematureCloseException`→`PROVIDER_STREAM_CLOSED`，超时→`PROVIDER_TIMEOUT`，其他 4xx 不重试；250ms 轮询、15s keepalive、队列 4096；`finally` 释放上游订阅与并发许可。

**并发**（`LlmConcurrencyGate`，173 行）：公平信号量，先 per-provider 再 global（固定顺序防死锁），200ms 轮询，可超时取消，`Permit.close()` 幂等。注意：`acquireTimeoutSeconds` 默认 180，但 controller 硬夹到 15s，实际上限就是 15s。

**计费**：`LlmUsageRecorder` 只打一行 `llm.proxy usage requestId=… prompt=… cached=… completion=… usageReported=…`；类 javadoc 明确写了 **billing 未接**：`CreditUsageService` 仍汇总 `agent_run.prompt_tokens/...`，而 client-hosted run 不会累计代理 token。TODO 是新增 `agent_llm_call`（`UNIQUE(request_id)`）+ 价格 `effective_from` + 每 run 上限。

### 3.6 目标（Goals）

`GoalController` `@RequestMapping("/api/agent/v1/goals")`：CRUD、`/events`、`/rerun`、`/pause`、`/resume`、`/cancel`、`POST /tick`（:135）。

`GoalScheduler.tick(tenantId,userId,now)`（239 行）返回 `{enabled, dispatched, settled, startedRuns}`，固定顺序：

```
recoverStale → settleRunning → dispatchDue → dispatchEvents
```

- 并发控制全靠条件 UPDATE：`claimDue` / `claimSettle` / `claimEventDispatch` 返回 boolean；没有锁、没有 Redis。
- `dispatch`：`attempt+1`；超过 `maxAttempts` → `blockDispatch("尝试次数已用尽")`；`supervisor.create(buildCommand)`；失败 → block 或 `releaseDispatch(now+backoff)`；`bindRun`；`markRunning` 失败（用户刚好取消）→ cancel run。
- 保护用户聊天：`setCancelActive(false)`；会话有 active run 时 `dispatchDue` 延后 30s。
- **目标 run 的 tools 为空**：`GoalService.java:708-710` 注释 "Server-hosted goal: backend tools only. An empty client catalog is a fact we assert, not an accident of which window is open."——但 run 实际是 `host=client`，客户端引擎会用自己的 catalog。**这是过时注释 + 语义矛盾**，见第 6 节。
- `settle`：run 不存在 → blocked；未终态 → `releaseSettle` 并返回（"claimed too early"）；CANCELLED → close+block；其他非 COMPLETED → 重试/block；COMPLETED → `evaluator.evaluate`；通过 → `RUN_DONE`，`GoalSchedule.nextAfterSuccess` 决定 DONE 还是重新 ACTIVE；失败 → `retryOrBlock`（backoff、deadline、否则 BLOCKED）。
- 判据（`GoalEvaluator`/`GoalCriteria`）：`run_completed`（确定性）与 `text`（LLM judge，rubric，模型 `agent.goal.judge-model` 或 goal 自己的模型，答案截 12000 字符，prompt "你是严格的任务验收员。只判断，不重写。"）；空判据等价 `[{"type":"run_completed"}]`。
- 事件收件箱：`agent_goal_event`，`dedupe_key = sha256(source:type:key)`；队列满 `GOAL_EVENT_BACKLOG`；单事件重试 backoff 30s。

### 3.7 团队（Teams）

`TeamController`：团队 CRUD、成员、事件 ingest、连接器、`POST /teams/tick`（:192）、pause/resume。

`TeamScheduler.tick`（212 行）→ `{enabled, settled, woken, startedRuns}`；每用户一个团队（`UNIQUE uk_owner(tenant_id,user_id)`）；`claimDispatch(teamId,now)` 是整轮互斥，`finally` 释放。

- `settleRuns`：绑定 `agent_team_run`；run 缺失 >30s → `FAILED`；`SUSPENDED` 超过 `team.suspend-timeout-seconds` → `cancelStalled`；终态 → `TeamService.onRunTerminal`。
- `dispatchTeam`：paused 跳过；先唤醒 coordinator（depth 0），再逐个 active member（depth 1），每个用 `countRunningForMember(...)>0` 防重；未读总线事件按 `maxEventsPerRun` 批量消费。
- 协议 `POST /teams/tools`（:68，body `{runId, tool, args}`）：**runId 是唯一权威**，`runStore.load` + owner 校验 + `runByRunId` 反查团队/成员，工具调用无法越权到别的团队。
  - `team_spawn` → `TeamService.startTask` → `supervisor.createChild(cmd, runId, 1)`，返回 `{subRunId,memberId,memberName,role}`。
  - `team_publish` → 总线事件，`{eventId,queued}`。
  - `team_inbox` → 游标 `sinceId`，limit ≤50。
- `TeamService.startRun`（:451-520）：`tools=[]`、`systemPrompt=member.instructions`、`teamRun=true`、`cancelActive=false`；coordinator 根 run 投影进团队会话，member run 走 `createChild` 不进聊天投影；绑定失败 → cancel + `TEAM_RUN_BIND_FAILED`；绑定前已结束的 run 就地结算（:514-518）。
- `onRunTerminal`（:523-567）：关闭绑定与事件；非 coordinator 成员向 coordinator 发布 `agent.run.completed|failed`，`dedupe "run:<id>:terminal"`。
- 连接器：插件注册 key/pluginKey/name/config；**凭证留在插件 safeStorage**；ingest 用 `sha256(ingest_token)` 鉴权（`TeamTokens`，rotate 只返回一次明文）。

### 3.8 工具与出网

- **服务端只剩一个 `BackendTool` 实现**：`RemoteSkillTool`（`core/skill/RemoteSkillTool.java:19`）。没有内置 web/memory/delegate 工具。
- `ToolGateway`（147 行）：合并 Spring `List<BackendTool>` + `RemoteSkillRegistry.liveTools()`；`buildToolsJson(clientTools, teamRun)` 对非团队 run 隐藏 `teamOnly`；`executeBackend` 计时、异常转 `ToolOutcome.failure`；schema 用独立 `ObjectMapper`（避开 API 的 Long-as-string 规则）。
- `ToolSpec/ToolKind`：`kind = BACKEND|FRONTEND`，`source = builtin|skill|client`，另有 `readOnly`（plan 门禁）与 `teamOnly`。客户端工具只进 `agent_tool_call` 账本；BACKEND 工具也不再由服务端循环调用。
- 远程技能：`RemoteSkillController`（`/api/v1/skills`：register-remote/heartbeat/unregister-remote/remote）、`RemoteSkillRegistry`（334 行，Redis `agentcore:skill:*`，启动重建，90s 存活；**心跳按 `skillId` 而不是工具名匹配**——javadoc 记录了曾按工具名把技能全剪掉的 bug）、`RemoteSkillInvoker`。
- 出网能力**不是 agent 工具**：`WebToolsController` 的 `POST /api/agent/v1/tools/web_search`（:56）与 `web_fetch`（:116）。web_search 未配置返回 `R.fail("WEB_SEARCH_NOT_CONFIGURED…")` 而不是空成功（"模型会把空答案当成不存在"）；web_fetch 只允许 http(s)、jsoup、UA `Kotion-Agent/1.0`、带截断标记。

### 3.9 会话 / 记忆 / 画像 / 保存技能

- `SessionTranscriptProjector`（1186 行）：`agent_chat_session.model_messages_json` 是**权威模型日志**（`{m,t}` 信封）；`messages_json` 每次重算的**纯投影**。
  - 本 run 产生的 turn 插到 `inputMessageCount - 1`（它历史的起点），不是追加尾部；64 条 stripe 锁；`MAX_CAS_ATTEMPTS=5`。
  - 日志保留完整历史，**不再在服务端按 400 条折叠写回**（折叠摘要会被 UI 跳过，导致旧轮次从
    transcript 永久消失）；模型窗口由客户端 `context-compaction` 每次请求计算，不写回日志。
  - 进入 **run envelope** 的客户端历史视图有独立上限（400 条 / 约 2MB UTF-8）：更早轮次折叠成
    用户诉求摘要，envelope 记录 `historyInsertIndex`（规范日志中的插入点）；finalize 按此索引写回
    完整日志。只限制传输副本，不改变 UI 投影或权威日志。
  - 持久化单条上限：用户/助手对话 `MAX_DIALOGUE_CHARS=1,000,000`，工具输出 `MAX_CONTENT_CHARS=20000`，
    注入上下文 `MAX_INJECTED_CONTEXT_CHARS=200000`（通用 20k 会把 deferred-tool 目录截掉）、`MAX_IMAGE_PART_CHARS=4e6`。
- `ChatSessionController`（356 行）：`GET /sessions`、`GET /{id}`、`PUT /{id}`（**只改 UI 元数据**；客户端传 transcript 会被忽略："the engine is the only writer of messages_json"）、`POST /{id}/import`（一次性迁移，拒绝缩小现有投影，≤2000 条/16MB）、`DELETE /{id}/transcript`（连 thread memory + session tasks 一起清）、`DELETE /{id}`。
- `SessionTaskController` `GET /session-tasks` 读 `POST /runs/{id}/todos` 写的快照；`replaceSnapshot` 整表替换（`@Transactional`），不存在的行删除。
- 记忆：`agent_thread`（滚动摘要）、`agent_long_memory`（scope `u:…[:s:…[:p:…]]`）；写入工具已随循环迁到客户端（P3）。
- 画像：服务端 `UserProfileController`、`ProfileInjector`、`ProfileStore`、`ProfileExtractionService` / `ProfileExtractor` 及画像实体/mapper 已删除；桌面端由 `LocalAgentMemory` + `LocalProfileExtractor` 独立实现。
- 保存技能：`SavedSkillController`（list/get/enabled/delete/from-run/{runId}）、`SavedSkillService`（从完成的根 run 编译，检索分 ≥ `saved-skills.merge-score` 时合并，version+1），`savedSkillInjector.inject(cmd)` 在创建 run 时注入。

### 3.10 数据模型

| 表 | 迁移 | 用途 |
|---|---|---|
| `agent_run` | V7，V52 加 `host`，V53 加 `client_request_id` | 状态机、`last_seq` CAS、token 汇总 |
| `agent_run_event` | V7，V52 加 `origin/idempotency_key` | 追加日志，`UNIQUE(run_id,seq)` |
| `agent_run_checkpoint` | V7 | 每 run 最新快照 |
| `agent_run_event_batch` | **V52** | `PK(run_id,batch_id)` 幂等仲裁 |
| `agent_host_lease` | **V52** | `PK(resource_kind,resource_id)`、`fencing_token`、`expires_at`（0=已释放）；kind `run\|goal\|team\|team_run` |
| `agent_run_envelope` | **V52** | 冻结的 tools/skills/context |
| `agent_run_input` | **V52** | inbox，`UNIQUE(input_id)`、`UNIQUE(run_id,idempotency_key)` |
| `agent_run_terminal` | **V52** | 每个 run 一行，"恰好投影一次" |
| `agent_client` | **V52** | host/device 注册表（platform/appVersion/capabilities/last_seen） |
| `agent_goal*` | **V50** | 目标 / 每次尝试 / 事件收件箱（`dedupe_key`） |
| `agent_team*` | **V51** | 团队/成员/事件总线/连接器/run 绑定 |
| `agent_chat_session` | V26–V29 | `messages_json`、`model_messages_json`、version |
| `agent_session_task` | V44 | `update_todos` 的跨会话快照 |
| `agent_tool_call` / `agent_form_request` | V48 | 工具账本+审批 / 表单收件箱 |
| `agent_bg_task*` | V47 | 后台任务租约状态 |
| `agent_thread` / `agent_long_memory` / `agent_saved_skill` / `agent_user_profile` / `agent_model_price` | V7/V21/V29/V39/V41 | 摘要记忆/长期记忆/技能/画像/价格 |

全部 epoch millis、无外键、按 `(tenant_id,user_id)` 归属（V52 头注释）。

---

## 4. 安全、配额、错误与运维

- **身份**：`AgentStateIdentity` 从 `SecurityContextUtil` 取 userId/tenantId；每个 controller 重新推导；body id 永不信任。
- **归属**：`HostRuns.require`（404）、`DefaultRunSupervisor.requireOwned`（`RUN_NOT_FOUND`）、`LlmStreamController.requireRunOwnership`（403）。
- **配额**（`RunQuota`）：租户创建速率（Redis `agent:quota:create:{tenantId}`，INCR+60s TTL）+ 活跃 run 并发 + `EntitlementGate`（`AI_RUNS_DAILY`、`AI_RUNS_CONCURRENT`、`AI_CREDITS_MONTHLY`）。非 entitlement 异常**一律 fail-open**（记日志）。
- **工具账本/审批**：`AgentToolCallController`（started/completed/uncertain/approval-request/approval-decision/list/get），`AgentToolCallStore`（420 行，状态 pending/awaiting_approval/approved/rejected/started/completed/failed/cancelled/uncertain，`UNIQUE(run_id,call_id)`、`UNIQUE(idempotency_key)`、args hash、结果 16KB 上限、审批过期时间）。
- **表单**：`AgentFormController`（create/pending/get/answer/cancel/ack），schema 64KB 上限，读时惰性过期，状态 pending/answered/cancelled/expired。
- **错误码**：Host 侧 `HOST_DISABLED(503)`、`PROTOCOL_UNSUPPORTED(409)`、`RUN_TERMINAL(409)`、`AGENT_LEASE_HELD(409)`、`AGENT_LEASE_LOST(409)`、`AGENT_SEQ_CONFLICT(409,+lastSeq)`、`RUN_NOT_FOUND(404)`、`RUN_NOT_TERMINAL(409)`、`PROJECTION_FAILED(500)`；LLM 侧 `LLM_BAD_REQUEST(400)`、`LLM_AUTH_REQUIRED(401)`、`LLM_MODEL_NOT_FOUND(404)`、`LLM_RUN_NOT_OWNED(403)`、`LLM_PROVIDER_BUSY(429)`、`LLM_PROXY_SATURATED(503)`、`LLM_RATE_LIMITED`、`LLM_PROVIDER_ERROR/TIMEOUT/STREAM_CLOSED`。
- **巡检**：`ClientRunReaper`（60s，租约缺失/过期且 `host=client` → `FAILED / client_offline / AGENT_CLIENT_OFFLINE`），`BgTaskLeaseSweeper`（10s），`DefaultRunEventLog` 清理（6h）。
- **可 grep 日志**：`llm.proxy usage requestId=…`、`Run {} claimed by host {} (token {})`、`Run {} appended {} client event(s) as seq {}-{}`、`Finalize {} status=… projected=… reason=…`、`client-run reaper failed {} stale run(s)`、`goal {} retry {}/{}`、`team {} member {} run {} -> {}`。
- **管理面**：`/admin/ai/usage/{trend,by-user,by-model,summary,user,user-runs,user-credits}` + 模型价格 CRUD，全部聚合 `agent_run`。
- **恢复发现**：`GET /api/agent/v1/runs?conversationId=&limit=` 列非终态 run，重开 app 后可 attach。

---

## 5. 关键设计决策与原因

1. **循环放客户端**（`docs/AGENT_CLIENT_HOSTED.md` D1-D3）
   - 原因：文档/插件/桌面工具本来就在客户端；服务端跑循环需要把整个工具目录和执行语义复制一遍，且无法访问本地编辑器/文件系统。
   - 代价：**应用关闭 = agent 停止**；没有"服务端常驻执行"。目标/团队明确接受这一点（无人在线就停在待派发）。
2. **单写者 + fencing + seq CAS**，而不是分布式锁
   - 锁只保护"谁在写"，不保护"写到哪"；`baseSeq` CAS 让重复/乱序批次必然被拒，`batchId` 让重试幂等。
   - 刷新页面时 `takeover` 让 token 递增，旧 tab 的下一次写立刻 `LEASE_LOST`。
3. **Envelope 冻结**
   - run 创建后，工具目录/技能/上下文/模型参数不可变；这样 checkpoint、重放、跨设备 attach 的语义才一致，prompt 前缀缓存也稳定。
4. **事件由客户端编号**
   - 服务端不猜 step、不重排；`UNIQUE(run_id,seq)` + CAS 是唯一事实。`control.error` 明确不落库。
5. **LLM 代理无状态**
   - 代理只做鉴权、白名单、形状归一化、并发、重试、SSE 转发；不读 transcript、不拼 prompt、不执行工具。这样"循环在客户端"与"密钥不出服务端"可以同时成立。
6. **Prompt domain-blind + 能力按需**
   - 同一套 prompt 服务工作台/文档/插件；领域规范通过 `capability:*` 技能按需下发，避免默认把文档编辑规范强加给所有对话。
7. **转录服务端权威、UI 元数据客户端权威**
   - 模型日志只能由投影器写，避免客户端伪造历史；标题/目标页/归档等 UI 字段允许客户端改。

---

## 6. 风险与技术债（按严重度）

> 2026-12-02 修复后的状态。✅ = 已落地并有测试/守卫；⚠ = 仍需运维或后续阶段；❌ = 未做。

| 级别 | 问题 | 状态 | 修复 / 证据 |
|---|---|---|---|
| **P0** | 代理 token 不计费 | ✅ | 新增 `agent_llm_call`（V54）+ `AgentLlmCallEntity/Mapper`；`LlmUsageRecorder` 成功/失败/无 usage 都落行，价格快照（秒级缓存），`(user_id, request_id)` 幂等，DB 异常不影响代理；`CreditUsageService` 汇总 llm_call 积分 + 旧 `host='server'` run 折算。`LlmUsageRecorderTest` 5 + `CreditUsageServiceTest` 4，全绿 |
| **P0** | finalize 投影契约未完成 | ✅ | `RunTerminalStore.project()` 在 `inputMessageCount<=0` 时从 `agent_run_envelope.envelope_json.messages` 恢复边界，再走 `SessionTranscriptProjector.onRunTerminal`；`RunTerminalStoreTest` 5 例覆盖 live/幂等/恢复/无边界/投影失败 |
| **P1** | host 状态机核心无单测 | ✅ | `HostLeaseStoreTest`(17)、`HostRunEventStoreTest`(12)、`RunEventAppendTxTest`(7)、`HostCheckpointStoreTest`(12)、`RunInputStoreTest`(12) 共 60 例，覆盖 claim/takeover/cooldown/fence、CAS 冲突、batch 幂等、terminal 投影、checkpoint stale/体积、input 幂等/归属 404 |
| **P1** | 目标 host 语义残留 | ✅ | `GoalService.normalizeHost` 空/client→`client`，legacy `server` 映射为 `client` 并 warn，其它→`GOAL_HOST_UNSUPPORTED`；`buildCommand` 注释改为 client-hosted、明确不冻结客户端 catalog；`GoalServiceTest` 增加 3 例。目标 run 实际只有 native tools（无域工具），文档已说明 |
| **P1** | Grounding 仍是设计 | ✅ Phase 0/1 | `host/engine/grounding.ts` 观测账本 + `run-engine.ts` 采集（工具/plan/delegate/内置/plan_decision）+ 易变尾部索引 + 完成前一次 nudge + 终态 `grounding.status='unverified'` + UI「本轮有 N 处陈述未能从工具结果验证」；`check:grounding` 22、`check:agent-runtime` 82。**Phase 2 读回校验/`verifiedBy` 仍未做** |
| **P1** | 无目标/团队 UI | ✅ | 设置 → Agent 自动化（`AgentAutomation.tsx`）：目标列表/暂停/恢复/立即运行/取消/详情（runs），团队状态/成员/暂停/恢复/tick/连接器只读；`AgentClient` 增加 `listGoals/getGoal/runGoalNow/pauseGoal/resumeGoal/cancelGoal` |
| **P1** | 审批可能静默自动拒绝 | ✅ | attach 时从 `listToolCalls('awaiting_approval')` 重建本地审批卡（`restoreApprovals`），`tool-ledger` 增加 `approvalPending`，恢复卡片后才执行 pending 批次；`tool-approval.has()` 防重复；`check:tool-ledger` 14 通过 |
| **P2** | Web Search 未配置返回失败而非空 | ✅ | `explainWebToolError` 把 `WEB_SEARCH_NOT_CONFIGURED/DISABLED/QUERY_REQUIRED/timeout/WEB_FETCH_*` 转成可执行中文提示（仍不伪造空结果） |
| **P2** | `POST /runs/{id}/todos` 无 fence | ✅ | `SyncTodosRequest` 接受 `hostId/fencingToken`，有 token 时 `renewOrThrow` 校验租约（写即心跳）；失配返回 `LEASE_LOST` |
| **P2** | gate 等待硬上限 15s | ✅ | 删除 `MAX_GATE_WAIT_MILLIS` 夹取，直接用 `agent.llm.acquire-timeout-seconds` |
| **P2** | 配额 fail-open | ✅ | `agent.quota.fail-open` 默认 `false`；Redis/entitlement 异常时抛「配额校验暂不可用」，仅显式开启才放行 |
| **P2** | checkpoint/事件体积硬上限 | ✅ | 客户端 `saveCheckpoint` 超限时压缩 `contentParts/scratchpad/长 content/tool arguments` 后重试；`journal.nextBatch` 对单条超 1.9MB 的事件压缩 `result` 或替换为 `{truncated:true}`，避免整批 400 卡死 run |
| **P2** | `agent_run.host` 默认 `server` | ✅ | `AgentHostController` 缺省改 `HOST_CLIENT`；V55 `ALTER TABLE agent_run ALTER COLUMN host SET DEFAULT 'client'` |
| **P2** | 网关路由不在仓库 | ⚠ | 代码侧无法修：`spring.cloud.gateway.discovery.locator` 按 Nacos 服务名路由，公开前缀映射在 Nacos 配置；部署时必须核对 `/api/knowledge-agent/**` → `knowledge-agent-skills`，并确保 `/api/agent/v1/llm/stream` 的 SSE 超时/缓冲关闭 |
| **P3** | 孤儿 Bean / 死代码 | ✅ | 删除 `agentLoopExecutor`/`agentChildLoopExecutor`/`agentToolExecutor` 与 `daemonThreadFactory`；后续已删除 `ThreadSummarizer`、`ProfileExtractionService`、`ProfileExtractor` 以及服务端画像 API/注入/存储与实体/mapper |
| **P3** | `pendingCallIdCandidates` 是启发式 | ⚠ | 仍按 `kind!=='backend'` 过滤；有 `isToolAllowed` 兜底。彻底修复需要服务端 tool call 账本带 `executor` 字段（契约变更，未做） |

### 仍开放（不阻塞当前版本）

1. **Grounding Phase 2**：写操作成功后的读回校验（`rev`/block 存在性）、`verifiedBy` 填充、子 agent 只回传 `observations`、`check:grounding` 扩展。
2. **目标域工具**：tick 不携带客户端 catalog，目标 run 只能跑 native tools；要改文档/表格需在 tick 时传目标会话的工具目录并做权限过滤。
3. **网关配置**：见上表，属部署配置，代码仓库无法验证。
4. **服务端画像能力**：API、注入、抽取与存储代码均已删除；桌面端画像由 `LocalProfileExtractor` 独立完成。
5. **`pendingCallIdCandidates` 启发式**：需要 `agent_tool_call.executor` 契约。
6. **事件体积**：超过 1.9MB 的单条工具结果会被持久化副本截断（模型上下文仍是完整结果）；如需完整审计，应把大结果放对象存储、事件只存引用。

---

## 7. 自测与验证入口

```bash
# 前端宿主契约 / 引擎 / 流 / 管理器
pnpm --filter @kn/common check:agent-host
pnpm --filter @kn/common check:agent-runtime
pnpm --filter @kn/common check:agent-streams
pnpm --filter @kn/common check:agent-manager
pnpm --filter @kn/common check:agent
pnpm --filter @kn/common check:tool-approval
pnpm --filter @kn/common check:tool-ledger
pnpm --filter @kn/common check:tool-recovery
pnpm --filter @kn/common check:grounding

# 服务端循环/调度器禁止回归
pnpm check:agent-host-only

# 编辑器稳定性 / 路由缓存 / 工具
pnpm --filter @kn/core check:offscreen
pnpm --filter @kn/core check:route-cache
pnpm --filter @kn/common check:desktop-capabilities

# 后端目标/团队
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Goal*Test' -Dsurefire.failIfNoSpecifiedTests=false
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Team*Test' -Dsurefire.failIfNoSpecifiedTests=false

# host 状态机 / finalize / 计费
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Host*Test,RunEventAppendTxTest,RunTerminalStoreTest,LlmUsageRecorderTest,CreditUsageServiceTest' \
  -Dsurefire.failIfNoSpecifiedTests=false
```

`scripts/check-agent-host-only.mjs`（root `package.json:73`）会剥掉注释后扫描 `knowledge-agent-skills/src/main/java`，出现以下任一模式即失败：`\bAgentLoop\b`、`\bGoalDispatcher\b`、`\bTeamDispatcher\b`、`\bstartLoop\s*\(`、`\bRunStreamer\b`、`EditorAgentController` 里的 `@PostMapping(…/resume`、`setHost("server")`。

---

## 8. 关键文件索引

**前端**

- `packages/common/src/ai/host/protocol.ts` — 协议/端点/错误码
- `packages/common/src/ai/host/engine/run-engine.ts` — 客户端循环
- `packages/common/src/ai/host/engine/run-manager.ts` — run 注册表
- `packages/common/src/ai/host/engine/journal.ts` — 事件批写（含超限降级）
- `packages/common/src/ai/host/engine/grounding.ts` — 观测账本/确定性校验
- `packages/core/src/ai/host/run-host.ts` — ClientRunHost
- `packages/core/src/ai/host/hosted-agent-client.ts` — HostedAgentClient
- `packages/core/src/ai/agent/runtime.ts` — 运行时装配 + 20s tick
- `packages/common/src/ai/agent/use-editor-agent.ts` — 表面 SDK
- `packages/common/src/ai/agent/tool-executor.ts` — 工具执行器
- `packages/common/src/ai/agent/editor-agent-state.ts` — 事件→UI 状态
- `packages/common/src/ai/host/prompt.ts` — 系统提示词
- `packages/common/src/ai/capabilities/CapabilityCatalog.ts` — catalog
- `packages/common/src/ai/kernel/filter-catalog.ts` — scope 过滤
- `packages/core/src/ai/agent/browser-persistence.ts` — 本地 attach 缓存 + RunLock
- `packages/common/src/ai/agent/goal-state.ts` — 目标/团队视图类型
- `packages/core/src/components/settings/components/AgentAutomation.tsx` — 目标/团队设置页
- `packages/plugin-ai/src/ai/menu/ChatConversation.tsx` — 主聊天
- `packages/core/src/ai/system-agent/AIAssistantPanel.tsx` — 页内助手

**后端**

- `.../core/web/AgentHostController.java` — 状态 API
- `.../core/host/HostLeaseStore.java` — 租约/fencing
- `.../core/host/HostRunEventStore.java` — 事件校验/幂等
- `.../core/host/RunEventAppendTx.java` — CAS 事务核心
- `.../core/host/HostCheckpointStore.java` — checkpoint
- `.../core/host/RunInputStore.java` — inbox
- `.../core/host/RunTerminalStore.java` — finalize/投影
- `.../core/supervisor/DefaultRunSupervisor.java` — run 簿记/envelope
- `.../core/goal/GoalScheduler.java` / `GoalService.java` / `GoalEvaluator.java`
- `.../core/team/TeamScheduler.java` / `TeamService.java` / `TeamController.java`
- `.../core/llm/LlmUsageRecorder.java` — 计费账本写入（V54）
- `.../core/usage/CreditUsageService.java` — 月度积分汇总
- `.../core/web/LlmStreamController.java` — 无状态代理
- `.../core/llm/LlmStreamBridge.java` / `LlmProxyRequestFactory.java` / `LlmModelResolver.java`
- `.../core/session/SessionTranscriptProjector.java` — 转录投影
- `.../core/web/ChatSessionController.java` — 会话 API
- `script/migration/V50__agent_goal.sql`、`V51__agent_team.sql`、`V52__agent_host.sql`、`V53__agent_client_request.sql`、`V54__agent_llm_call.sql`、`V55__agent_host_default_client.sql`
- `scripts/check-agent-host-only.mjs` — 回归门禁

---

## 9. 附：一句话回答"现在到底怎么跑"

用户发消息 → 客户端 `useEditorAgent.start` 拿会话锁 → `POST /runs` 在后端落一条 `host=client` 的 QUEUED run 和冻结 envelope → 客户端 `claim` 拿租约 → 本地 `AgentRunEngine` 循环：心跳、取 inbox、存 checkpoint、调 `/llm/stream` 拿模型流、把工具调用分派给本地执行器/内置工具/子 run → 每个事件按本地 seq 批量 `POST /events`，服务端用 `baseSeq` CAS 和 `batchId` 幂等裁决 → 终态 `POST /finalize`，服务端把这次 run 的消息投影进会话。后端全程不跑循环，只做状态、租约、代理和投影；目标/团队由同一个客户端每 20s tick 推进。
