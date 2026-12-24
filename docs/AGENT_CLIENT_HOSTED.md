# Agent 客户端宿主化（存算分离）设计与迁移

> 版本：v1（2026-12）。状态：**P0 契约已落地**（`packages/common/src/ai/host/`，76 项自检通过），
> P1 起未开始。本文是这次重构的**唯一决策来源**：实现与本文冲突时，先改本文再改代码。
>
> 前置阅读：[agent-kernel-spec.md](agent-kernel-spec.md)、
> [AGENT_STATE_PERSISTENCE.md](AGENT_STATE_PERSISTENCE.md)、
> [AGENT_TEAM.md](AGENT_TEAM.md)、[AGENT_GOALS.md](AGENT_GOALS.md)、
> [SUPER_AGENT_ROADMAP.md](SUPER_AGENT_ROADMAP.md)、[PACKAGE_BOUNDARIES.md](PACKAGE_BOUNDARIES.md)。
>
> **本地优先改造后（2026-12）**：桌面端模型调用已改为**客户端直连厂商**（OpenAI-compatible /
> Anthropic Messages，见 `packages/core/src/ai/host/local-llm-transport.ts` 与
> [LOCAL_FIRST_REWRITE.md](../LOCAL_FIRST_REWRITE.md)），不再调用 `/llm/stream`。本文中
> D1 的后端无状态 LLM 代理描述保留为历史设计；服务端 LLM/模型目录/SavedSkill/RemoteSkill/
> 上下文压缩代码也已删除，桌面模型调用与本地 Provider 目录是唯一实现。
> 团队已完全本地化（`LocalAgentTeams`）；服务端 `/teams/*`、`/teams/tools` 与 TeamService /
> TeamScheduler / TeamController 已移除。记忆/画像读写与画像抽取、会话摘要也已迁移到客户端
> （`LocalAgentMemory` / `LocalProfileExtractor` / `LocalThreadSummarizer`）；文中“记忆/画像/
> 摘要是服务端状态 API”的描述均为历史设计。目标也已在桌面端本地化（`LocalAgentGoals`，
> 支持 once/manual/interval/cron/event）；服务端 Goal 实现已移除（V50 表保留为历史）。
>
> **状态 API/AI 后端已移除（2026-12）**：桌面端 `HostedAgentClient` 始终使用
> `LocalAgentState`（无存储时退回内存），不再回退 HTTP state API；服务端 `AgentHostController` /
> `ChatSessionController` / `SessionGroupController` / `SessionTaskController` /
> `AgentToolCallController` / `AgentFormController` / `BgTaskController` /
> `EditorAgentController` / `AgentRunDiscoveryController` 已删除。对应 host/supervisor/session/
> task/bgtask/state/memory/run-event 服务、`LlmGateway`/`LlmClientFactory`/`/llm/stream`/
> `ChatEndpoint`/`ModelController`、`SavedSkill*`/`RemoteSkill*`、`ContextManager`/
> `ToolGateway`/`RunStore`/`CheckpointStore` 及其实体/mapper/测试也已清理。服务端只保留
> 无状态 `WebToolsController`（web_search/web_fetch）、用量/订阅接口，以及账号/会员/协作/
> 插件市场等可选云。本文中的 HTTP state API、`host=server` 状态端点、租约/checkpoint、
> 服务端 LLM 与已保存技能编译描述均为历史设计。

---

## 0. 决策记录

| # | 决策 | 选择 | 代价 / 边界 |
|---|---|---|---|
| **D1** | 模型调用在哪 | **后端无状态 LLM 代理**（`POST /llm/stream`） | 代理仍是服务端进程，但**不持有 run、不碰工具、不拼 prompt**；key/模型白名单/并发闸门/计费留在服务端 |
| **D2** | 无人值守（goals / 常驻团队） | **应用在跑才跑**：桌面关窗后主进程/托盘继续，Web 关页暂停、下次打开按 checkpoint 续跑 | 不再承诺"关掉应用周一它自己跑完"；需要产品文案同步 |
| **D3** | 迁移方式 | **一次性替换（硬切）**：不保留 `host=server` 运行路径；先让客户端 `RunEngine` 端到端跑通，再整体删除 `AgentLoop` / 循环调度 / `GoalDispatcher` / `TeamDispatcher` | 兼容窗口内新 run 一律 `host=client`；历史 server run 只读/可取消、不再恢复执行。删除是本次重构的验收条件 |

### 0.1 为什么无状态代理、为什么硬切但分先后

- **BYOK**：Web 端无法安全持有 key；配额、计费、审计要重做两套。D1 让"循环在客户端、凭证在服务端"同时成立。
- **硬切**：这次**不保留** `host=server` 的长期双栈——两套执行器的语义会持续分叉，最终没人敢删。但"删代码"
  必须排在"替换件可用"之后：先让客户端 `RunEngine` 跑通（工具挂起/恢复、checkpoint、取消、截断续写），
  再整体删除服务端 loop。这是工程顺序，不是产品开关。
- **兼容窗口**：窗口内新建 run 一律 `host=client`；历史 `host=server` run 只读/可取消，不再恢复执行。
  `host` 字段只用于识别历史数据，不再作为运行分支。

---

## 1. 目标与非目标

### 1.1 目标

1. **编排在客户端**：turn 推进、LLM 流、工具调度、子 agent、目标/团队 tick 由客户端执行。
2. **后端只存状态**：会话、run、事件、checkpoint、输入、工具账本、表单、目标、团队、用量。
3. **可恢复**：刷新、关窗、崩溃、换设备后能回到同一 run 的同一位置（checkpoint + 事件重放 + 输入收件箱）。
4. **单写者**：同一 run 任何时刻只有一个执行者，跨标签页、跨设备都成立（租约 + fencing）。
5. **可灰度**：`host=server|client` 可按用户/会话切换，出问题能切回。

### 1.2 非目标（明确不做，避免范围膨胀）

- **不做离线编辑**：断网时不跑循环，只展示已缓存的 transcript。
- **不做第二个引擎**：客户端 loop 是 Java `AgentLoop` 的**移植**，不是重新设计 agent 语义。
- **不把领域知识塞回后端**：`AgentPrompts` 的 domain-blind 约定继续成立；页面/块/编辑器只出现在客户端工具里。
- **不承诺"应用关闭后 agent 继续工作"**（D2 的必然结果）。

---

## 2. 现状（2026-12）

### 2.1 后端在"算"

`knowledge-agent-skills` 是一个完整的 agent 运行时：

| 组件 | 规模 | 职责 |
|---|---|---|
| `core/loop/AgentLoop.java` | 3198 行 | 每 run 一个线程的同步循环：think/act/observe、工具分流、审批、预算、委派、断连挂起 |
| `core/supervisor/DefaultRunSupervisor.java` | 1006 行 | run 生命周期权威：create/resume/cancel/reconcile、租约、配额、终态收敛 |
| `core/llm/LlmGateway.java` | 528 行 | 所有模型调用：并发闸门、重试、续写、流式增量 |
| `core/event/DefaultRunEventLog.java` | 368 行 | append-only 事件日志：Redis 热 + MySQL 冷 + 订阅/回放 |
| `core/checkpoint/*` | — | 每步快照，崩溃重建的唯一依据 |
| `core/team/TeamDispatcher.java` | — | 每 3s 唤醒空闲主 Agent / 成员 |
| `core/goal/GoalDispatcher.java` | — | cron/事件目标的抢占、派发、验收、退避 |

### 2.2 前端在"执行 + 展示"

`packages/common/src/ai/agent/`（约 14.7k 行）已经拥有 loop 的**下半身**：

- `use-editor-agent.ts`：run 编排（start/attach/steer/cancel/detach）
- `tool-executor.ts`：工具执行（权限、审批、超时、串行化）
- `tool-ledger.ts`：执行/重投/uncertain 决策表
- `tool-approval.ts`、`form-requests.ts`、`background-tasks.ts`：审批、动态表单、长任务
- `editor-agent-state.ts`：**纯 reducer**，事件 → UI 状态
- `sub-run-worker.ts`：子 run 的 driver（订阅 + 执行 + resume）
- `stream-budget.ts`：并发长连接预算

但 loop 的**上半身**完全在服务端：prompt 组装、模型调用、`seq` 分配、turn 推进、目标/团队调度。

### 2.3 存储其实已经基本分离

`agent_run` / `agent_run_event` / `agent_run_checkpoint` / `agent_tool_call` / `agent_form_request` /
`agent_goal` / `agent_team*` / `agent_chat_session` 都在 MySQL（V7/V26/V48/V50/V51），Redis 只做热层。
客户端已有 `RunStore` + Web Locks `RunLock`（`packages/core/src/ai/agent/browser-persistence.ts`）。

**所以这次不是"从零建存储"，而是"把执行权从服务端线程换到客户端，并补上跨执行者的单写者协议"。**

### 2.4 真正的缺口：6 条通道没有合成一条序列

前端 SDK 的隐含假设是"事件流是唯一真相"，但事实是：

| 事实 | 现在走哪 |
|---|---|
| 工具审批请求/决议 | 独立 REST（`agent_tool_call`） |
| 动态表单 | 客户端内存 + 未接线的服务端收件箱 |
| 后台任务 | 进程内注册表 |
| 会话任务清单 | `agent_session_task` 独立读 |
| 记忆/画像 | 独立 REST |
| 目标/团队 | 纯服务端领域 |

客户端 loop 要可恢复，必须把**输入类事实**收敛成一条 durable 序列（§4.5 的 inputs inbox），
否则"用户已经点了批准，但崩溃后没人知道"会反复出现。

---

## 3. 目标架构

### 3.1 分层

```
┌──────────────────────────── Client Host（算） ────────────────────────────┐
│ AgentHost                                                                 │
│  ├─ HostIdentity + LeaseKeeper（心跳、失锁即停、跨标签页/跨设备围栏）        │
│  ├─ RunRegistry（本机在跑的 run、领导权、UI 视图）                          │
│  ├─ RunEngine（AgentLoop 的 TS 移植）                                      │
│  │    ├─ PromptAssembler（system 前缀 / 技能 / 已观测事实 / contextNote）   │
│  │    ├─ LlmClient ─────────────────────────────┐                         │
│  │    ├─ ToolRuntime（本地工具 + 远程能力桥）      │                         │
│  │    ├─ EventAppender（seq、批量、冲突恢复）     │                         │
│  │    └─ CheckpointSync（快照 + 恢复）           │                         │
│  ├─ Scheduler（goal 到期 / team tick / 租约回收） │                         │
│  └─ 既有：审批 / 表单 / 后台任务 / 编辑器租约      │                         │
└───────────────┬──────────────────────────────────┼─────────────────────────┘
                │ 状态 API（全部带 fence）           │ LLM SSE
┌───────────────▼──────────────────────────────────▼─────────────────────────┐
│ Server（存 + 无状态能力）                                                    │
│  state：sessions / runs / events / checkpoints / inputs / toolcalls /        │
│         forms / goals / teams / usage                                      │
│  proxy：/llm/stream（key、白名单、并发、重试、计费）                          │
│  capability：/tools/web_search|web_fetch（只为出网/CORS 存在）                │
└────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 职责边界

| 能力 | 归属 | 说明 |
|---|---|---|
| turn 推进 / maxSteps / 终止判断 | 客户端 | 纯执行策略 |
| system prompt / 技能片段 / 上下文压缩 | 客户端 | prompt 是计算的一部分；服务端只提供记忆/画像**数据** |
| LLM 调用 | 客户端发起，服务端代理 | 客户端决定 model/messages/tools；代理只转发+计费 |
| 工具执行 | 客户端 | 编辑器/插件/桌面能力本来就在客户端 |
| `web_search` / `web_fetch` | 服务端能力端点 | API key + CORS；**无状态**，不感知 run |
| 记忆/画像/私人技能读写 | 服务端状态 API | 是数据，不是编排 |
| 事件 seq 分配 | **客户端分配，服务端裁决** | 单写者 + `baseSeq` CAS（§4.4） |
| run 终态 | **持有租约的 host 写** | 服务端不再替客户端 run 补终态（§3.3 I6） |
| 配额/计费 | 服务端 | 创建时 + LLM 代理时双重裁决 |
| 目标/团队调度 | 客户端 tick | 服务端只存 due 时间、事件、绑定 |
| 会话 transcript | 服务端投影 | 从 checkpoint 的 `messages` 投影，保持跨设备一致（§4.6） |

### 3.3 不变量

| # | 不变量 | 强制点 |
|---|---|---|
| **I1** | 一个 run 至多一个活跃租约；`fencingToken` 严格递增 | `agent_host_lease` 的条件更新 + `run-machine.ts` |
| **I2** | 事件 `seq` 从 1 连续；追加必须 `baseSeq === lastSeq` | `protocol.ts` + `assertContiguousSeq` |
| **I3** | 终态吸收：终态后不得再追加事件/checkpoint | `isTerminalStatus` + 服务端校验 |
| **I4** | 外部输入先落库、再消费；`idempotencyKey` 唯一 | `agent_run_input` 唯一键 |
| **I5** | checkpoint 的 `seq` 是它折叠到的最后一个事件；重放从 `seq+1` 开始 | `AgentRunCheckpoint` |
| **I6** | **单一权威**：新 run 全部 `host=client`，终态只能由其租约持有者写；服务端 reconcile **不得**接管任何 client run；历史 server run 只允许取消/归档 | reconcile 按 `host` 过滤 |
| **I7** | 失锁即停：`fenceIsValid` 失败后 host 立即停止写入，不重试 | `mustStopWriting` |

### 3.4 一次 run 的时序（客户端宿主）

1. UI 提交 → `POST /runs`（**只建档，不启动 loop**）：配额校验、取消同会话旧 active run（可选）、
   由服务端用 `SessionTranscriptProjector` 重建历史、持久化 `AgentRunEnvelope`、返回 `runId`。
2. `POST /runs/{id}/claim` → `{ lease, envelope, status, lastSeq, checkpoint, pendingInputs }`
   （一次往返拿到全部恢复材料）。
3. Host 循环：`assemble → llm.stream → 追加事件 → 需要工具则执行 → 追加 tool.completed → 下一步`。
   文本 delta 在本地立即渲染，**按批**（约 150–300ms 或 2KB）追加到服务端。
4. 挂起（等审批/表单/工具）：写 checkpoint → 追加 `run.suspended` → **保留租约并继续心跳**，
   这样另一个标签页不会抢走正在等用户点击的 run。
5. 终态：追加 `run.completed|failed|cancelled`（带 usage）→ 写 checkpoint → **`POST /finalize`** → 释放租约。
   `finalize` 是服务端唯一允许做的"写"：从 checkpoint 投影 transcript（同步，与今天 `onLoopExit` 的
   `transcriptProjector.onRunTerminal` 一致）、异步摘要/画像。顺序不能反，否则会投影出半个 turn。
6. 崩溃：租约到期 → 另一个 host `claim`（新 token）→ 读 checkpoint + `seq > checkpoint.seq` 的事件 →
   继续；已 `started` 但结果未知的工具按 `agent_tool_call` 的 `uncertain` 处理，绝不静默重放。

---

## 4. 契约

> 代码：`packages/common/src/ai/host/`。纯逻辑（状态机、围栏、累积器）已可执行自测；
> HTTP 实现由 `@kn/core` 按 `AGENT_HOST_APIS` 提供。

### 4.1 创建与认领（幂等）

```http
POST /runs  { clientRequestId, host, conversationId, messages, tools, skills, ... }
→ { runId, conversationId, status: 'QUEUED', host }

POST /runs/{runId}/claim  { hostId, deviceId, ttlMs, availableTools, protocolVersion }
→ { lease, envelope, status, lastSeq, checkpoint, pendingInputs }
```

- **创建只建档，不启动 loop。** 服务端做三件事：配额裁决、从会话投影历史、
  冻结 `AgentRunEnvelope`（工具 spec + 技能 + contextNote）。
- 根 run 的 envelope 只带受限历史窗口（最多 400 条 / 约 2MB），并用 `historyInsertIndex`
  记录完整规范日志中的插入点（服务端同时持久化到 `agent_run.history_insert_index`，V60）；
  `safetyMaxSteps` 是客户端绝对步数兜底（默认 5000），
  与 legacy `maxSteps` 的交互式预算分离。
- **`clientRequestId` 必填**：创建请求在响应丢失后必然重试；Java 版没有幂等键，
  客户端只能靠"前后比较 `thread.activeRunId`"兜底（`use-editor-agent.ts`），这是个竞态。
  同一个 key 重复创建返回同一个 run。
- **claim 一次往返拿到全部恢复材料**，避免"先查 run、再查 checkpoint、再查增量事件"的三次窗口。
  服务端在同一个事务里：校验租约/回收过期租约 → 写入新 token → 读 envelope/checkpoint/inputs。
- 创建与认领分开，是因为"创建"是状态写入（可换设备），"认领"是执行权授予（必须原子）。

### 4.2 状态机

沿用现有 `RunStatus`（`QUEUED|RUNNING|WAITING_TOOLS|SUSPENDED|COMPLETED|FAILED|CANCELLED`），
转移规则集中在 `run-machine.ts` 的纯函数 `nextRunStatus`：

| From | Event | To |
|---|---|---|
| `QUEUED` | `run.created` | `RUNNING` |
| `RUNNING` | `step.started` / `text.delta` / `reasoning.delta` / `tool.requested` / `sub.spawned` / `plan.proposed` / `todo.updated` / `user.message` | `RUNNING` |
| `RUNNING` | `run.suspended{waiting_tools}` | `WAITING_TOOLS` |
| `RUNNING` | `run.suspended{plan_approval\|budget\|children}` | `SUSPENDED` |
| `RUNNING` | `tool.completed`（后端工具） | `RUNNING` |
| `WAITING_TOOLS` | `tool.completed` 且仍有 pending | `WAITING_TOOLS` |
| `WAITING_TOOLS` | `tool.completed` 且无 pending | `RUNNING` |
| `SUSPENDED{children}` | `sub.completed` / `sub.failed` | `RUNNING` |
| 任意 active | `run.completed` / `run.failed` / `run.cancelled` | 对应终态 |

**非法转移抛 `AgentRunTransitionError`**，服务端在写事件时用同一张表校验（拒绝而不是修正）。
`SUSPENDED{client_detached}` 是服务端专属：客户端宿主化后"页面关掉"等价于租约过期，
不再需要这个 180s 的等待窗口（兼容期保留，仅用于 `host=server`）。

### 4.3 租约与围栏

```ts
interface AgentRunLease {
  runId: string; hostId: string; deviceId?: string
  fencingToken: number      // 每次 claim +1
  ttlMs: number; acquiredAt: number; expiresAt: number
}
```

- 心跳间隔 = TTL/3（默认 30s / 10s）；客户端**不信任本地时钟**，以服务端返回的 `expiresAt` 为准。
- 任何写请求带 `AgentFence {runId, hostId, fencingToken}`；服务端只接受**等于当前 token** 的写
  （不是 `>=`）：旧 host 醒来后即使 token 看起来"更大"也必须输。
- **写即续租**：`events` / `checkpoint` 成功都顺带延长租约。后台标签页的 timer 会被节流到约 1 次/分钟，
  只靠 `setInterval` 心跳会把正在干活的 host 判死。
- **抢租约冷却**：旧租约过期后还要等 `LEASE_CLAIM_COOLDOWN_MS`（2s）才允许接管，避免"旧 host 只是被节流、
  却已经开始执行下一次工具调用"的双跑窗口。围栏只能拦住**写**，副作用要在动手前先续租一次。
- `heartbeat` 不只续租：响应带 `cancelRequested` / `pendingInputCount` / `terminal`，循环据此在下一个安全边界
  停下或唤醒，不必轮询。
- `mustStopWriting(status, lease, now)`：终态、失锁、租约过期 → 立即停写。
- **失锁要带着原因结束订阅**：终态是唯一允许"干净关闭"本地事件通道的原因；失锁 / host 关闭走
  `channel.fail(...)`（`run-manager.ts` 的 `stopError`），否则 UI 只能看到"事件流已结束，但运行没有返回终态"。
  订阅侧（`use-agent-stream.ts`）在流非终态结束时先 `getRun` 复核：真实终态就补发终态事件（本地通道可能与
  终态事件同一 tick 关闭，React 还没提交），仍非终态才报错。
- 同浏览器多标签页：Web Locks 作为**本地优化**（避免无谓的 claim 冲突），不是权威；跨设备权威只在服务端。
- 现有 `RunLock`（`browser-persistence.ts`）没有 fencing token，**不能**直接复用为执行租约。

### 4.4 事件追加

```http
POST /runs/{runId}/events
{ hostId, fencingToken, batchId, baseSeq, events: AgentEventDraft[] }
→ { firstSeq, lastSeq, accepted, replayed? }
```

- **seq 由客户端分配**（`baseSeq + 1 … baseSeq + n`），服务端用
  `UPDATE agent_run SET last_seq = ? WHERE run_id = ? AND last_seq = ? AND fencing_token = ?` 原子校验。
- 不匹配返回 `AGENT_SEQ_CONFLICT` + 当前 `lastSeq`；host 重新读尾事件、重编号、重试。
  **绝不跳号继续发**——缺口会让所有 transcript 投影失效。
- **响应丢失的重试**：`batchId` 是整批的幂等键。服务端先查批记录：已落库 → 直接回 `replayed:true`
  与当时的 `firstSeq/lastSeq`，不重复插入、不重复计事件；查不到才是真冲突。没有这一条，
  「服务端成功、网络丢响应」的重试会被误判成 seq 冲突，客户端重编号后产生重复事件。
- 客户端批量：连续 `text.delta` 合并成一条（内容拼接）或按 200ms flush；UI 本地即时渲染，不等待写回。
- 服务端仍保留 `uk_run_seq (run_id, seq)` 作为最后一道防线。

**为什么编号权给客户端**：若每个 delta 都要服务端分配 seq，文本流就退化成每批一次往返；
而且 UI 的 step 身份已经是 `step-${seq}`（`editor-agent-state.ts`），客户端必须能立刻算出 seq。
服务端仍是 `lastSeq` 的唯一裁决者：`baseSeq` CAS + fencing 保证只有租约持有者能续号，
所以不存在"两个客户端各自编号"的分叉——第二个写入者会被 409 挡住，而不是产生第二条序列。

### 4.5 输入收件箱（durable intent）

```ts
type AgentRunInput =
  | { kind: 'user_message'; content; contentParts? }
  | { kind: 'tool_results'; results: ResumeToolResult[] }
  | { kind: 'plan_decision'; approved: boolean; feedback? }
  | { kind: 'budget_decision'; granted: boolean }
```

- 用户点击"批准"或填完表单 → **先写 input 行**（`idempotencyKey` 唯一）→ 再通知持有租约的 host。
  这一步**不需要 fence**：它按归属鉴权，允许从任何设备提交；而 host 的写状态才需要租约。
  这是"用户动作"与"执行者写状态"的边界，不要把两者混成一个权限模型。
- Host 在安全边界消费 input → 追加事件 → **事件落库之后**才 `ackInputs`。
  顺序反了，崩溃就会丢一次批准。
- 这解决三个老问题：表单内存态丢失、审批跨设备不可见、`POST /resume` 的"200 接受却丢 payload"。

### 4.6 Checkpoint

```ts
interface AgentRunCheckpoint<State> {
  runId: string; seq: number; schemaVersion: number; state: State; updatedAt: number
}
```

- `seq` = 最后一个被折叠进快照的事件；重放从 `seq + 1`。
- 写入点与 Java 版对齐（推理前、挂起前、工具结果后、终态），`PUT /runs/{id}/checkpoint` 幂等于 `(runId, seq)`。
- 客户端本地（IndexedDB）保存**热副本**用于刷新后秒开；服务端副本是跨设备/崩溃恢复的权威。
- `state` 里必须剥离 base64 图片（沿用 Java 的 `__agent_vision` 剥离策略）。
- transcript 由服务端从 checkpoint 的 `messages` 投影（`inputMessageCount` 之后的才是本 run 产出）。

**终态收尾（finalize）**：`append terminal` → `put checkpoint(seq=terminalSeq)` → `POST /finalize`。
只有第三步完成后服务端才投影 transcript / 摘要 / 画像。`finalize` 必须幂等（重试不能投影两次），
它不写 run 状态，只消费"已经终结"这个事实——这与 I6（终态由 host 写）不冲突。

### 4.7 LLM 代理

```http
POST /llm/stream
{ model?, messages, tools?, toolChoice?, temperature?, maxTokens?, meta?, requestId? }
→ SSE: start | text.delta | reasoning.delta | tool_call.delta | usage | finish | error
```

- 代理**必须**：解析模型→provider、附 key、全局/每 provider 并发闸门、429/5xx/网络重试、
  用量记账（服务端计量，客户端不可信）、模型白名单。
- 代理**禁止**：读写 run、拼 prompt、注入 system、执行工具、决定审批、保存会话。
- **续写**：流在回答中途断掉时，代理只回 `error{retryable, stage}`；客户端用自己的 continuation
  nudge 重新请求（它拥有消息与 transcript 语义，也只有它知道"用户已经看到了多少"）。
  代理不替模型"接话"、不回传 partial text。
- 工具调用增量由客户端 `ToolCallAccumulator` 拼装（与 Java 同名类逐字节一致，含 id/index 缺失容错）。
- **必须强制** `stream_options: {include_usage: true}`：现有实现只在模型 `extra` 配置里带了才发，
  没配时 usage 永不到达 → 积分恒 0 且不报错。这是迁移前就该修的一条。
- 代理先发 `start{requestId, model, provider}`（服务端可能 fallback 到默认模型，必须回显实际模型，
  否则用户与计费看到的模型不一致）；每 15s 发 keepalive 注释帧（推理模型可能静默 30–60s）。
- 流中途断开：`error{stage:'before_first_delta'|'after_first_delta'}`，**不回传 partial text**——
  客户端自己累积的才是"用户看到了什么"。`after_first_delta` 且已有半截 tool call 时禁止续写，
  必须整步重来（半截 JSON 参数无法拼接）。
- 实现要点（Java 侧照搬，不要重写）：消息 provider 化（孤立 tool 过滤 / 缺结果补占位 / `content:null` /
  `reasoning_content` 回传）、`AgentToolSpec` → OpenAI function 并剥掉内部字段、`tool_call.index` 缺省时
  按首次出现顺序合成稳定值（**不能补 0**）、客户端 abort 时取消上游（否则连接泄漏 + 继续计费）、
  网关的 SSE 过滤器要把 `/llm/` 加进白名单（否则流被缓冲）。

### 4.8 工具平面

| 工具类别 | 执行位置 | 备注 |
|---|---|---|
| 编辑器/页面/插件工具 | 客户端 | 既有 `tool-executor` 全链路复用 |
| 审批/表单/后台任务/长任务 | 客户端 | 输入走 §4.5 |
| 记忆/画像/私人技能 | 服务端状态 API | 客户端工具实现调用；无编排 |
| `web_search` / `web_fetch` | 服务端能力端点 | key + CORS；返回结果，不写 run |
| `update_todos` | 客户端 + 服务端索引 | 客户端维护快照，`POST /runs/{id}/todos` 同步 `agent_session_task`（§5.2-7） |
| `delegate` / `wait_for_children` | 客户端 | 子 run 由同一 host 驱动；配额在创建子 run 时由服务端裁决 |
| `team_*` | 客户端调用状态 API | 团队总线是状态，不是执行器 |

工具名恢复（`tool-name-recovery.ts`）与 Java `routeToolCallNames` **必须保持同一套规则**；
两边都有测试，改动必须双边同步（Java 注释已写明）。

### 4.9 目标 / 团队 tick

- 服务端保留 `next_run_at` / `event.status=pending` 等**到期数据**，不再自己派发。
- 客户端 `tick`（默认 5s，页面隐藏时降频）：
  1. `GET /goals/due?hostId=` → `POST /goals/{id}/claim`（CAS：`active→dispatching` + 租约）→ 起 run；
  2. `GET /teams/{id}/due` → `POST /teams/{id}/claim` → 起成员/协调者 run；
  3. 回收本机过期租约（`DELETE /leases?hostId=&expired=1`）。
- run 终态后，客户端把 `run_completed` / 文本结果回写目标判据（`POST /goals/{id}/settle`），
  服务端只做**判据求值的持久化**（纯函数，可复算）。
- 避免多客户端重复处理：claim 是 CAS；同一目标的 tick 被租约串行化。

### 4.10 错误码

`AGENT_LEASE_LOST` / `AGENT_LEASE_HELD` / `AGENT_SEQ_CONFLICT` / `AGENT_RUN_TERMINAL` /
`AGENT_INPUT_DUPLICATE` / `AGENT_PROTOCOL_UNSUPPORTED`。客户端只按 code 分支，不匹配文案。

### 4.11 停止语义（用户点「停止」之后）

停止是**对工作的决定**，不只是断开这一条流。一次取消之后有三件事必须成立，否则"停下 → 换指令"
会变成"继续上一轮"：

- **不再接受 steer**：`cancel()` 在发请求前就置 `cancelInFlightRef`，`steer()` 直接返回 false。
  否则在取消的往返窗口里发出的新指令会被旧 run 收下，然后随取消一起丢掉（或夹进用户刚放弃的任务里）。
  host 侧把它当作"这一轮没接住"，排队/新起一个 run；`start()` 会先等停止落地（锁在取消末尾才释放）。
- **下一轮知道上一轮是被人停的**：被取消的 run 仍会把半成品投影进 transcript（assistant 文本、
  已执行的工具、写过的 todo）。下一轮读到的是"没做完的计划"，而 agent prompt 又要求"清单没做完就别收尾"。
  因此停止后的**第一个** run 通过 `contextNote` 带上 `USER_STOPPED_TURN_NOTE`
  （`agent/stopped-turn.ts`）：那一轮不是失败、不是完成，残留项不是待办，只有用户明确要求才继续。
  一次性消费，不跟随后续轮次。
- **自动续跑不替用户开工**：长任务完成 / 表单被补填的两个 `onNotify` 路径原本会在空闲时自动起一轮。
  停止之后它们被暂停（`autoTurnsPaused`），结果留在注册表里；用户的下一条指令到来时，
  `takeStoppedTurnContext()` 把它们一并 claim 进**那一轮**的 `contextNote`，不再单独起 run。

已知边界：`stoppedByUserRef`（客户端即时副本）只在内存里；**跨刷新由服务端投影补齐**：
`SessionTranscriptProjector.onRunTerminal` 在投影一个 `CANCELLED` 的**根 run** 时，会把同一条
`STOPPED_TURN_NOTE` 作为注入上下文（`name=__context__`，UI 投影不可见）插在该 run 自己的
边界之后、更新一轮的用户消息之前。客户端副本仍然保留，因为下一轮可能在 finalize 投影落地**之前**
就开始了；服务端按 `【上一轮已被中止】` 标记在边界后的 10 条消息里查重，避免对模型说两遍。
标记前缀是两端契约（`packages/common/src/ai/agent/stopped-turn.ts` ↔
`SessionTranscriptProjector`），改文案要一起改。子 run（`parentRunId != null`）不投影，所以级联取消
不会写多条。

### 4.12 插话语义（运行中用户消息）

`user_message` input 是**运行中插话**，不是新一轮 run。两条规则缺一不可：

- **安全边界**：只在「欠着的 tool result 都落地」时折叠进消息表（`owesToolResult()`：还有
  pending 前端工具，或 `present_plan` 已提交、等用户决策）。此时到达的插话保持 `pending`
  （不 ack、不进 checkpoint 的 `messages`），等这一批结果落盘后再应用；同一批里既有 tool results /
  plan_decision 又有插话时，先应用结果，再应用插话。否则插话会插在 assistant `tool_calls` 与
  tool result 之间 —— provider 会拒绝这种序列，模型也读不出"这条结果对应哪个调用"。
- **交给模型判断时机**：应用时先在用户消息前放一条引擎自写的 `__nudge__` 提示
  （`packages/common/src/ai/host/engine/steering.ts` 的 `USER_STEER_NOTE`）：这是插话，不是新
  一轮任务；要求停止、改向、纠正做法或带紧急约束就立即照办，只是补充信息/追加要求就先做完
  手头的任务再一并处理。用户自己的消息保持原文跟在后面，引擎不改写、不吞掉。

提示是 prompt scaffolding，不属于会话：checkpoint 里保留（resume 后同一轮上下文不变），
服务端 finalize 投影按 `ContextManager.isEngineAuthoredUserTurn`（`name=__nudge__`）丢弃。
插话本身（用户原文）正常投影进 transcript，下一轮历史读到的仍是用户真正说过的话。

停止/失败时仍停在 inbox 的插话不会丢：`preserveUnappliedSteers()` 在终态收尾前把用户原文补进
transcript（不带提示，因为不会再有模型调用），并 best-effort ack。服务端 `repairToolPairing`
会把悬挂的 tool result 占位补在这条用户消息之前，写出的序列仍然合法。

---

## 5. 状态所有权矩阵

| 状态 | 现在 owner | 目标 owner | 载体 | 恢复 |
|---|---|---|---|---|
| 会话规范消息 | 服务端 loop | 不变（服务端投影） | `agent_chat_session.model_messages_json` | 读会话 |
| UI transcript | 服务端投影 | 不变 | `messages_json` | 读会话 |
| run 状态 | 服务端 supervisor | **租约 host 写，服务端校验** | `agent_run` + `agent_host_lease` | claim |
| run 事件 | 服务端 loop | **客户端分配 seq + 服务端落库** | `agent_run_event` | `afterSeq` 重放 |
| checkpoint | 服务端 loop | **客户端写，服务端存** | `agent_run_checkpoint` | claim 返回 |
| 待执行工具 | checkpoint | **checkpoint + `agent_tool_call`** | 两张表 | claim + ledger 判定 |
| 外部输入 | 客户端内存 / `POST /resume` | **`agent_run_input`** | 新表 | 未消费即重放 |
| 审批 | 客户端内存 + `agent_tool_call` | **`agent_run_input` + `agent_tool_call`** | 两张表 | 同上 |
| 表单 | 客户端内存 | **`agent_run_input`**（可跨设备填） | 新表 | 同上 |
| 后台任务 | 客户端内存 + `agent_bg_task` | 不变（客户端执行、服务端存） | `agent_bg_task` | 任务板 |
| 目标 | 服务端 dispatcher | **服务端存，客户端 tick** | `agent_goal` + 租约 | claim |
| 团队 | 服务端 dispatcher | **服务端存，客户端 tick** | `agent_team*` + 租约 | claim |
| 用量/计费 | 服务端 | 不变（代理记账） | `agent_usage` / 价格表 | — |
| 草稿/滚动/面板 | 组件内存 | 客户端本地 | IndexedDB | 本地 |

### 5.1 建议的表变更（P1）

```sql
-- 通用租约（run / goal / team / team_run 共用）
CREATE TABLE agent_host_lease (
  resource_kind VARCHAR(16)  NOT NULL,   -- run|goal|team
  resource_id   VARCHAR(64)  NOT NULL,
  host_id       VARCHAR(128) NOT NULL,
  device_id     VARCHAR(128) DEFAULT NULL,
  fencing_token BIGINT       NOT NULL,
  expires_at    BIGINT       NOT NULL,
  update_time   BIGINT       NOT NULL,
  PRIMARY KEY (resource_kind, resource_id),
  KEY idx_expiry (expires_at),
  KEY idx_host (host_id)
);

-- 创建时冻结的 run 输入
CREATE TABLE agent_run_envelope (
  run_id        VARCHAR(64)  NOT NULL,
  envelope_json LONGTEXT     NOT NULL,
  create_time   BIGINT       NOT NULL,
  PRIMARY KEY (run_id)
);

-- 外部输入收件箱
CREATE TABLE agent_run_input (
  id              BIGINT       NOT NULL AUTO_INCREMENT,
  input_id        VARCHAR(64)  NOT NULL,
  run_id          VARCHAR(64)  NOT NULL,
  tenant_id       BIGINT       NOT NULL,
  user_id         BIGINT       NOT NULL,
  kind            VARCHAR(24)  NOT NULL,
  payload_json    LONGTEXT     NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  status          VARCHAR(16)  NOT NULL DEFAULT 'pending', -- pending|consumed
  create_time     BIGINT       NOT NULL,
  consumed_at     BIGINT       DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_input_id (input_id),
  UNIQUE KEY uk_run_idem (run_id, idempotency_key),
  KEY idx_pending (run_id, status, id)
);

-- 在线客户端（host=client 的目标要挑一个宿主；也让 UI 显示"哪台设备在跑"）
CREATE TABLE agent_client (
  host_id          VARCHAR(128) NOT NULL,
  device_id        VARCHAR(128) DEFAULT NULL,
  tenant_id        BIGINT       NOT NULL,
  user_id          BIGINT       NOT NULL,
  platform         VARCHAR(16)  NOT NULL,        -- web|desktop
  app_version      VARCHAR(64)  DEFAULT NULL,
  capabilities_json TEXT        COMMENT '工具名 + backgroundScheduling，用于目标/接管挑选',
  last_seen_at     BIGINT       NOT NULL,
  PRIMARY KEY (host_id),
  KEY idx_owner_seen (tenant_id, user_id, last_seen_at)
);

-- 事件批次（响应丢失后的幂等重放；也用于审计"这批是谁写的"）
CREATE TABLE agent_run_event_batch (
  run_id      VARCHAR(64) NOT NULL,
  batch_id    VARCHAR(64) NOT NULL,
  host_id     VARCHAR(128) NOT NULL,
  first_seq   BIGINT      NOT NULL,
  last_seq    BIGINT      NOT NULL,
  event_count INT         NOT NULL,
  create_time BIGINT      NOT NULL,
  PRIMARY KEY (run_id, batch_id),
  KEY idx_run_last (run_id, last_seq)
);

-- 终态收尾的幂等键（替代已不再单调的 as_of_seq 判据）
CREATE TABLE agent_run_terminal (
  run_id       VARCHAR(64) NOT NULL,
  status       VARCHAR(16) NOT NULL,
  terminal_seq BIGINT      NOT NULL,
  finalized_at BIGINT      NOT NULL,
  PRIMARY KEY (run_id)
);

-- 只有 host 是 run 自身的属性；租约全部放 agent_host_lease，不在 agent_run 上重复。
ALTER TABLE agent_run
  ADD COLUMN host VARCHAR(16) NOT NULL DEFAULT 'server';

-- 事件标来源，便于兼容期分辨服务端/客户端写入与排障。
ALTER TABLE agent_run_event
  ADD COLUMN origin VARCHAR(16) NOT NULL DEFAULT 'server',
  ADD COLUMN idempotency_key VARCHAR(128) DEFAULT NULL;

-- 目标声明所需能力，供 host 挑选（没有满足的客户端时保持 pending，不失败）。
ALTER TABLE agent_goal
  ADD COLUMN required_capabilities_json TEXT;
```

### 5.2 P1 必须同时改的现有语义（不只是加端点）

> 本轮已完成：**#1（新 run 只建档、`host=client`）/ #2（无 reconcile）/ #3（V52 `last_seq` CAS 取代进程内计数）/
> #5（checkpoint 单调写）/ #6（`agent_run_terminal` + finalize 幂等 + envelope 边界回退）/ #7（todos 可选 fence 校验）/
> #8（目标只接受 client host）/ #9（RunLock 异常时 fail-open 到服务端租约）**。
> #4 随 `RunStreamer` 删除而消失（SSE 已移除）；历史 `host=server` run 只读/可取消。

| # | 现状 | 必须改成 | 不改的后果 |
|---|---|---|---|
| 1 | `POST /runs` 建档后立刻 `startLoop` | `host=client` 时**只建档**；`host=server` 保持旧路径 | 客户端 claim 的服务端已经在跑，双执行器 |
| 2 | `DefaultRunSupervisor.reconcile` 扫所有非终态 run | **按 `host` 过滤**，永不接管 `host=client` | 客户端刚写的终态被服务端"恢复"回 RUNNING |
| 3 | `DefaultRunEventLog.seqCounters` 进程内 `AtomicLong` | 客户端 run 停用；服务端 run 也改成 **DB `last_seq` CAS** | 兼容期两套编号，`uk_run_seq` 冲突 |
| 4 | `RunStreamer.replayDurable` 遇 gap 直接关流 | gap 时回落**冷层分页重放**；retention 至少保留到终态 + 7 天 | 事件被裁到 2000 条后，任何 attach 都断流且无法恢复 |
| 5 | checkpoint 最新覆盖、无 CAS | `WHERE seq <= ?` 单调写 + `(runId, seq)` 幂等 | 迟到的旧快照把新状态盖回去 |
| 6 | transcript 终态幂等靠 `as_of_seq` 单调 | 用 `agent_run_terminal(run_id)` + `finalize` 幂等 | 换设备后 `as_of_seq` 相同但内容不同，投影重复或丢失 |
| 7 | `update_todos` 在服务端工具里写 `agent_session_task` | 客户端执行后调 `POST /runs/{id}/todos` 同步索引 | 任务清单在会话列表里停止更新 |
| 8 | `GoalService` 硬拒 `host!=server`；`recoverStaleDispatch` 按 `update_time` 全表回收 | 允许 `host=client`；回收必须先看 `agent_host_lease` | 客户端正持租约的目标被抢走 |
| 9 | `RunLock` 在 Web Locks 异常时 fail-closed（返回 null） | **fail-open 到服务端租约** | 浏览器不支持/异常时整个 agent 不可用 |

---

## 6. Java → TS 模块映射

| Java | TS（建议） | 备注 |
|---|---|---|
| `RunStatus` / `RunView` | `ai/host/run-machine.ts` + 既有 `agent/types.ts` | **已落地** |
| `RunLease` | `ai/host/lease.ts` | **已落地**（纯逻辑） |
| `RunEvents` | `ai/host/protocol.ts` | **已落地**（事件类型沿用现有 union） |
| `ToolCallAccumulator` | `ai/host/tool-call-accumulator.ts` | **已落地**，与 Java 行为对齐 |
| `DefaultRunSupervisor` | `core/ai/host/run-registry.ts` | create/claim/cancel/release、reconcile 只读 |
| `AgentLoop` | `core/ai/host/run-engine.ts`（建议再拆 iteration / routing / delegation / suspension） | P2 核心 |
| `CheckpointStore` | `core/ai/host/checkpoint-sync.ts` + IndexedDB | |
| `ResumeGate` | `core/ai/host/inbox.ts` | Promise 队列，不是阻塞队列 |
| `LlmGateway` | `core/ai/host/llm-client.ts`（+ 服务端 `/llm/stream`） | 续写在客户端 |
| `ContextManager` / `AgentPrompts` | `common/src/ai/prompt/*` | P2/P3 |
| `TeamDispatcher` | `core/ai/host/scheduler.ts`（team tick） | P4 |
| `GoalDispatcher` | `core/ai/host/scheduler.ts`（goal tick） | P4 |
| 后端工具 | `core/ai/tools/*` + `common/src/ai/tools/*` | 大部分已在客户端 |

> 客户端已有 `tool-name-recovery.ts`，与 Java `AgentLoop.routeToolCallNames` 是同一套规则的两次实现；
> 移植时以它为起点，两边测试用例合并到一处共享 fixture。

**阻塞 → 事件循环**：Java 有 4 处 `gate.await(1000)`（工具等待、预算、计划审批、children park）。
TS 里必须变成 `Promise.race([nextInput(), deadlineTimer, cancelPromise])`；**不能**直接翻译成 1s 轮询——
浏览器是单线程，一个 run 的 park 轮询会拖住同页其它 run 的推进和 UI。

---

## 7. 迁移阶段与验收

| 阶段 | 范围 | 验收（可执行） | 退出条件 |
|---|---|---|---|
| **P0（已完成）** | 设计 + 契约 | `pnpm --filter @kn/common check:agent-host` 76 项通过；无运行时改动 | 契约冻结 |
| **P1 客户端引擎**（已完成） | `RunEngine`：主循环、状态机、工具挂起/恢复、checkpoint、事件追加、取消、截断续写 | 内存状态 API + 脚本化 LLM 的端到端测试：文本 run / 工具 run / 崩溃重放 / 取消 / 截断（`check:agent-runtime` 35 项） | 引擎能在无服务端 loop 的情况下跑完一个 run |
| **P2 状态 API + UI 接线**（接近完成） | V52 + 全部端点；`host=client` 只建档；reconcile 排除 client run；取消走 heartbeat；checkpoint 保留客户端 schema 并可投影；`HostedAgentClient` 已通过 `configureAgentClientFactory` 注册，`useEditorAgent` 自动使用本地引擎。**剩：`seqCounters` 下线、RunStreamer gap、真实浏览器冒烟** | 客户端引擎接真 API 端到端；新建 run 100% host=client | 已完成代码路径切换 |
| **P3 LLM 代理 + prompt/工具平权**（进行中） | `/llm/stream`、prompt 已落地；引擎内联 todos/scratchpad/run_state/memory/web/plan/delegate/wait/team 工具已落地；客户端会每 20s 认领无人执行的 client run | 工具矩阵逐项一致；目标/团队 run 能被在线客户端接管 | 客户端能力覆盖现有功能 |
| **P4 目标/团队客户端化**（均本地化） | 团队由 `LocalAgentTeams`、目标由 `LocalAgentGoals` 在客户端持久化并执行 tick；服务端 TeamService/TeamScheduler/TeamController 与 `/teams/*` 已移除；桌面 Goal 改走本地存储/runner/验收（once/manual/interval/cron/event，本地页面保存发布 wiki/page.updated 事件），服务端 Goal 实现已移除 | 目标到点触发并验收；团队事件唤醒、成员 spawn 与消息收发 | 调度器不再跑在服务端 |
| **P5 删除服务端 loop**（已完成删除） | `AgentLoop` / `LoopHandle` / `ResumeGate` / `Delegator` / `GoalDispatcher` / `TeamDispatcher` / SSE `RunStreamer` 已删除；supervisor 只剩建档/查询/取消；resume/messages 端点移除 | 全仓构建 + 后端 410 个单测通过；`grep` 只剩注释 | 循环只剩客户端一条路径 |

**每阶段的硬门槛**：同一段 LLM chunk 脚本，Java 与 TS 产出的**事件序列逐条相等**（除时间戳）；
不等就不许进入下一阶段。这是唯一能防止"两套语义慢慢分叉"的手段。

### 7.1 删除清单（P5，按依赖顺序）

- [x] `agent_run.host` 写入（否则 reconcile 仍把 client run 当 server）
- [x] reconcile 排除 client run
- [x] 取消走 heartbeat 标志（服务端不再替 client run 写终态）
- [x] checkpoint 保留客户端 schema + `inputMessageCount` 可投影
- [x] `HostedAgentClient` 注册（新聊天 run 已不经过服务端 loop）
- [x] `POST /runs` 无条件只建档（`CreateRunRequest.host` / `startLoop` 已删除）
- [x] 删除 `AgentLoop` / `LoopHandle` / `ResumeGate` / `ResumePayload` / `Delegator` 及其测试
- [x] 删除 `GoalDispatcher` / `TeamDispatcher` 的服务端 `@Scheduled`
- [x] 删除 `/runs/{id}/resume`、`/messages`、`/runs/{id}/events`（SSE）及 `RunStreamer`
- [x] 删除服务端内置工具实现（`core/tool/builtin/*`、`ClientToolActivation`）与相关单测
- [x] 防回归守卫：`pnpm check:agent-host-only`（禁止 `AgentLoop`/dispatcher/`RunStreamer`/`host=server` 代码回到后端）
- [ ] 下线 `DefaultRunEventLog.seqCounters`（仍被 `supervisor.get` 的 lastSeq 读取；无写者，低风险）
- [ ] `RunTerminalStore` 投影删掉"no_java_checkpoint"降级路径（客户端 checkpoint 已可投影）
- [ ] P3/P4：后端工具（web/memory/todos/delegate/team）迁到客户端 + 客户端目标/团队 tick

---

## 8. 风险与缓解

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| 1 | **双权威**：客户端写终态，服务端 reconcile 又重建 | run 复活/重复计费 | I6：reconcile 按 `host` 过滤；`host=client` 只回收过期租约，不重建 |
| 2 | 多标签页/跨设备同时跑 | 双倍 token、事件分叉 | 服务端租约 + fencing；Web Locks 仅本地优化 |
| 3 | seq 冲突/批量写丢 | transcript 错乱 | `baseSeq` CAS；冲突重读重编号；`uk_run_seq` 兜底 |
| 4 | partial text 与 transcript 所有权 | 刷新后文本缺失/重复 | checkpoint 存 `assistantText`；服务端只从 checkpoint 投影 |
| 5 | 浏览器后台节流 | 长任务停摆 | 桌面主进程持有后台执行；Web 明确"最小化可能暂停" |
| 6 | LLM key/配额 | 泄漏/刷量 | 代理持有 key；usage 服务端记账；客户端不可信 |
| 7 | 续写语义丢失 | 断流后回答截断 | 客户端实现 continuation nudge（已有 Java 规则） |
| 8 | `web_fetch` CORS | 工具不可用 | 服务端能力端点（无状态） |
| 9 | 插件工具跨设备缺失 | 接管后工具报错 | `adoptionReport` 明确列出缺失工具；逐调用失败 |
| 10 | 事件量/存储成本 | 账单上涨 | 文本 delta 合并 + 200ms flush；`maxEventsPerRun` 沿用 |
| 11 | 客户端内存/大结果 | 页面卡死 | 结果截断沿用 `ToolResultLimiter`；大图不进事件 |
| 12 | 兼容期两套执行器 | 排障困难 | 每个 run 带 `host`；日志/用量按 host 分维 |
| 13 | 事件 retention（2000 条）裁剪造成回放 gap | 换设备/重连无法恢复 | §5.2-4：gap 回冷层；retention 保留到终态 + 7 天 |
| 14 | 工具副作用后崩溃、租约被接管后重放 | 重复副作用（写两次页面） | `agent_tool_call.started` + `uncertain` 需人工确认；unsafe 工具走审批 |
| 15 | 响应丢失后的 `events` 重试 | 重复事件/重复计费 | `batchId` 幂等 + `replayed` 响应（§4.4） |
| 16 | 客户端/服务端时钟偏差 | 误判过期或误接管 | 所有过期判断用服务端 `now`；客户端只做本地预估 |

---

## 9. 测试策略

1. **纯逻辑单测**（已有）：状态机、围栏、累积器、adoption、路径。
2. **对拍（parity）**：录制 `LlmStreamEvent` 脚本 + 固定工具结果，分别喂给 Java loop 与 TS engine，
   断言事件序列逐条相等。工具名恢复、nudge 计数、todo 归一、delegation 重建各一组。
3. **故障注入**：每个挂起点 kill（审批/工具/子 run/预算）、租约被抢、seq 冲突、代理 429/5xx/半流、磁盘/IndexedDB 配额满。
4. **多端 e2e**：两个标签页 + 桌面窗口；断言只有一个持有租约、接管后事件连续、UI 不重复。
5. **回归**：客户端 loop 关闭（`host=server`）时全部现有测试必须仍绿。

---

## 10. 未决问题

1. **prompt 版本与灰度**：prompt 移到客户端后，服务端无法单独调 prompt；是否需要"prompt 包"版本接口？
2. **跨设备接管的工具降级**：缺失工具是"逐调用失败"还是"接管前要求用户确认"？（当前契约是前者）
3. **目标判据求值位置**：客户端算完回写，还是服务端从 run 事件复算？建议后者（纯函数、可审计）。
4. **桌面后台**：主进程是否需要一个无窗口的 host？还是复用现有窗口（关窗即停）？
5. **事件冷热层**：客户端批量写是否会打爆 MySQL（写放大）？需要按会话限流/合并。
6. **`agent_run_envelope` 的体积**：工具 schema 很大，是否需要压缩/分片？
---

## 11. 交付物（P0 契约 + P1 引擎）

| 文件 | 作用 |
|---|---|
| `packages/common/src/ai/host/protocol.ts` | 租约/围栏、run envelope、事件追加、输入收件箱、创建/认领、错误码、端点目录 |
| `packages/common/src/ai/host/run-machine.ts` | 纯状态机 + 输入可接受性 + seq 连续性校验 |
| `packages/common/src/ai/host/lease.ts` | 租约存活/续期、fencing token、claim 退避、停写判定 |
| `packages/common/src/ai/host/llm.ts` | 无状态代理的请求/流帧/错误契约 |
| `packages/common/src/ai/host/tool-call-accumulator.ts` | Java `ToolCallAccumulator` 的逐行为移植 |
| `packages/common/src/ai/host/state-client.ts` | `AgentHostStateApi` 接口（由 `@kn/core` 实现） |
| `packages/common/src/ai/host/host.ts` | host 身份/能力、接管能力差异、后台 host 选择 |
| `packages/common/src/ai/host/host-contract.check.ts` | 76 项契约自检 |
| `packages/common/src/ai/host/engine/run-engine.ts` | 客户端 run 引擎（P1）：主循环、工具挂起/恢复、checkpoint、取消、截断续写 |
| `packages/common/src/ai/host/engine/journal.ts` | 事件追加：本地 seq、批量、响应丢失幂等 |
| `packages/common/src/ai/host/engine/in-memory-state.ts` | 测试用状态 API（强制 fence/CAS/幂等） |
| `packages/common/src/ai/host/engine/run-engine.check.ts` | 112 项端到端引擎自检（含 prompt 组装、插话安全边界） |
| `packages/common/src/ai/host/prompt.ts` | 领域无关 system prompt（Java `AgentPrompts` 的 TS 版）+ 纯文本 instruction |
| `packages/common/src/ai/host/engine/event-channel.ts` | 本地事件 fan-out（多订阅者 + `afterSeq` 回放） |
| `packages/common/src/ai/host/engine/run-manager.ts` | 传输无关的 run 管理（claim/attach/事件/串行驱动/心跳/恢复），`HostedAgentClient` 只剩产品端口 |
| `packages/common/src/ai/host/engine/run-manager.check.ts` | 24 项适配器级集成自检：创建→流→工具→resume→换 host 恢复→取消 |
| `packages/common/src/ai/host/engine/native-tools.ts` | 引擎内联工具：todos/scratchpad/run_state/memory/web/plan + `delegate` / `wait_for_children`（子 run） |
| ~~`packages/core/src/ai/host/api-transport.ts` 状态 API 部分~~ | 已删除；现文件只保留无状态 web 能力端口 |
| `packages/core/src/ai/host/local-llm-transport.ts` | 客户端直连 Provider 的流式客户端（OpenAI-compatible / Anthropic Messages；服务端 LLM 代码已删除） |
| `packages/core/src/ai/host/api-transport.ts` | 仅无状态 web 能力（`/tools/web_search|web_fetch`）；HTTP state API 客户端已删除 |
| `backend/.../core/web/WebToolsController.java` | 无状态出网能力端点（服务端 key / CORS） |
| `packages/core/src/ai/host/run-host.ts` | 客户端 run 宿主：create/claim/attach/submit/tick/detach（拒绝 `host=server`） |
| `packages/core/src/ai/host/hosted-agent-client.ts` | `AgentClient` 的本地实现：引擎 + 事件 channel + 心跳 + 恢复，已注册为宿主默认客户端 |
| `packages/common/src/ai/agent/client-factory.ts` | 宿主客户端工厂缝（core 注册、hooks 取用，避免 common→core 依赖） |
| `backend/.../script/migration/V52__agent_host.sql` | 租约/信封/输入/事件批次/终态/在线客户端 6 表 + 幂等 ALTER |
| ~~`backend/.../core/host/*`~~ | 已删除；服务端不再保留 run/checkpoint store 或已保存技能编译 |
| ~~`backend/.../core/web/AgentHostController.java`~~ | 已删除；本地 `LocalAgentState` 承载状态 |
| ~~`backend/.../core/web/LlmStreamController.java`~~ | 已删除；服务端 `LlmGateway`/`LlmClientFactory`/`ChatEndpoint`/`ModelController` 及已保存技能编译也已删除 |

验证：`pnpm --filter @kn/common check:agent-host`（76 passed）、
`pnpm --filter @kn/common check:agent-runtime`（112 passed）、
`pnpm --filter @kn/common check:agent-manager`（24 passed）。

**运行时状态**：P1 引擎、P2 状态 API 与 UI 适配器都已接线——`HostedAgentClient` 在 core 启动时
通过 `configureAgentClientFactory` 注册，`useEditorAgent` 取到它之后新聊天 run 由本地引擎执行。
服务端 loop 仍存在，但已不再是新 run 的执行者；删除（P5）与 goals/team 客户端化是剩余工作。

---

## 12. 研究底稿

四份逐文件核对过的调查笔记（含 `file:line`），是 P1–P4 的施工参考。
它们**不是规范**：与代码冲突时以代码为准，与本文冲突时以本文为准。

| 文档 | 内容 |
|---|---|
| [run-lifecycle-port-spec.md](design/client-hosted-agent/run-lifecycle-port-spec.md) | `AgentLoop` 全语义、状态迁移、checkpoint 字段、挂起/恢复、委派、23 条隐式行为、阻塞点移植 |
| [state-api-inventory.md](design/client-hosted-agent/state-api-inventory.md) | 84 个端点全表、28 张 `agent_*` 表、新端点/DDL 草案、多客户端并发方案 |
| [llm-proxy-contract.md](design/client-hosted-agent/llm-proxy-contract.md) | 模型调用链、流式格式、重试/续写、模型目录、计费口径、代理实现清单与 10 条缺口 |
| [client-sdk-inventory.md](design/client-hosted-agent/client-sdk-inventory.md) | 前端 SDK 复用清单、必须改接口的 9 个文件、必须新写的 8 个模块、40+ 条"假设服务端"的位置 |
