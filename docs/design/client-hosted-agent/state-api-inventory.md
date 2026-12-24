# 状态 API 与数据模型盘点（客户端宿主的前置调查）

> **历史文档（2026-12，本地优先改造）**：桌面端已改为本地状态 + 客户端直连模型厂商；
> 文中 `/llm/stream` 代理端点已删除，部分状态 API 在桌面端也不再使用；团队状态 API /
> TeamController / TeamService 已移除，当前团队由客户端 `LocalAgentTeams` 实现；画像 API
> （`UserProfileController`）也已移除，画像由客户端本地实现；目标 API（`GoalController`）与
> 服务端 Goal 实现已移除，目标由客户端 `LocalAgentGoals` 实现。本文保留为历史调查记录。

> 只读研究笔记。结论全部来自源码阅读，附 `file:line`；标注「未确认」的地方表示代码里没有直接证据。
> 目标问题：把 agent 循环 / 团队调度 / 目标调度搬到客户端后，后端只留「状态存储 + 无状态 LLM 代理」，
> 现有的状态面够不够、差什么、怎么补。

## 基准路径（下文简写）

| 简写 | 展开 |
|---|---|
| `W` | `backend/knowledgecloud/knowledge-service/knowledge-agent-skills/src/main/java/com/knowledge/agent/core/web` |
| `S` | `.../core/session` |
| `ST` | `.../core/state` |
| `T` | `.../core/team` |
| `G` | `.../core/goal` |
| `TK` | `.../core/task` |
| `SV` | `.../core/supervisor` |
| `EV` | `.../core/event` |
| `MIG` | `backend/knowledgecloud/script/migration` |
| `FE` | `packages/common/src/ai/agent`（客户端 SDK） |
| `HOST` | `packages/common/src/ai/host`（客户端宿主协议草案） |

姊妹笔记（同目录）：`run-lifecycle.md`（Java loop → TS 移植规格）、`client-sdk.md`。

---

## 0. 结论摘要

**数字**：本次盘点的 core 范围内共 **84 个 HTTP 端点**（14 个 controller），另有管理端 `/admin/ai/**` 10 个、
远程技能 `/api/v1/skills/**`（契约不变，不计入）。**`agent_*` 表 28 张仍在用**（27 张状态 + 1 张
`agent_model_price` 计费；另有 4 张 legacy：`agent_definition` / `agent_task` / `agent_task_event` /
`agent_memory`，代码已不用、表保留）。端点按读写分：**写 50 / 读 34**
（写远多于读，正是"状态机在后端"的形状）。

**三条判断**：

1. **状态面已经比「后端执行」所需的更宽**。会话日志、run/checkpoint/事件、工具账本、表单收件箱、审批、
   session task、bg-task lease（含 `lease_token_hash` / `lease_expires_at` / `heartbeat_ms` / `cancel_requested`）、
   目标状态机、团队总线——这些都不依赖「谁在执行」。搬到客户端**不需要重写这些表**，需要的是
   **一个 run 级别的租约 + 一个客户端能追加事件的入口**。
2. **缺的东西是「写入口」，不是「数据模型」**。今天的写入口全部是「服务端 loop 内部直写」：
   `agent_run.last_seq` 由 `DefaultRunEventLog` 用进程内 `AtomicLong` 分配（`EV/DefaultRunEventLog.java:45,77`），
   `agent_run_checkpoint` 只有 `uk_run_id` 没有版本列（`MIG/V7__agentcore.sql:55-63`），
   `agent_run` 没有任何 lease 列。客户端宿主一旦存在，这两处立刻变成多写者。
3. **客户端协议已经写好，服务端一行都没有**。决策文档是 **[docs/AGENT_CLIENT_HOSTED.md](../../docs/AGENT_CLIENT_HOSTED.md)**
   （P0 契约已落地，含 D1 后端无状态 LLM 代理 / D2 应用在跑才跑 / D3 双栈灰度），
   契约代码在 `HOST/protocol.ts:291-303`（11 条 `AGENT_HOST_APIS`）、`HOST/state-client.ts`、`HOST/lease.ts`。
   **后端 `core/web` 里 grep 不到上述任何一个路径**（只有 bg-task 自己的 `/bg-tasks/{id}/heartbeat`）。
   这是当前最大的落差：客户端已经假定服务端会拒绝无 fence 的写入。

> 本文与 `AGENT_CLIENT_HOSTED.md` 冲突时**以它为准**。下面把它已决定的点标成「✅ 已定」，
> 把它没覆盖、需要补的（幂等 SQL、既有代码的具体障碍）标成「补」。
> 已定：seq 由**客户端编号**、服务端 `baseSeq` CAS 裁决（§4.4）；租约是**通用表** `agent_host_lease`
> （resource_kind=run|goal|team，§5.1）；终态后由 `POST /runs/{id}/finalize` 让服务端投影 transcript（§4.6）；
> 目标是「应用在跑才跑」，不承诺关机续跑（D2）。

**必须新增的 6 个端点**（对应本次问题的 6 条能力；与决策文档 §4.1/§4.4/§4.6/§4.9 一致）：

| # | 端点 | 为什么是它 |
|---|---|---|
| 1 | `POST /runs/{runId}/claim` | 唯一的「成为写者」入口；返回 lease+fence+envelope+checkpoint+pendingInputs，一次往返完成接管 |
| 2 | `POST /runs/{runId}/heartbeat` | 续租 + 下发控制（cancel / 新 inputs 计数）；失锁立刻 409 停写；顺带 upsert 在线表 |
| 3 | `POST /runs/{runId}/events` | 客户端产生的事件入口；**seq 由客户端编号（`baseSeq+1…+n`），服务端 CAS `last_seq=baseSeq` 裁决** |
| 4 | `PUT /runs/{runId}/checkpoint` | 断点写入；按 `(runId, seq)` 幂等 + 禁止 seq 回退 |
| 5 | `POST /goals/{goalId}/claim` | `host=client` 目标的派发/认领（今天 `host` 只接受 `server`，`G/GoalService.java:785-792`） |
| 6 | `POST /teams/{teamId}/tick`（或 doc 的 `GET /teams/{id}/due` + `POST /teams/{id}/claim`） | 团队时钟由客户端驱动；内部复用 `active→dispatching` 条件抢占，避免多客户端重复派发 |

**紧随其后的 4 个（决策文档 P1 实际也需要，合计新增面约 10 条）**：
`POST /runs/{id}/finalize`（服务端投影 transcript，**不可省**）、`POST /runs/{id}/release`、
`POST /runs/{id}/inputs` + `/inputs/ack`（durable intent）、`POST /llm/stream`（D1 的另一半）。
`GET /runs/{id}/state` 是 P1 便利端点；`GET /runs/active` **不要新增**（与 `GET /runs/{runId}` 路由冲突，见 §1.11）。

**3 个最难的并发问题**（详见 §6.7）：

1. **seq 的分配权与「失联重试」**。决策已定「客户端编号 + 服务端 `baseSeq` CAS」（§4.4），
   这个方案本身是对的（整批原子接受 ⇒ 不可能留洞），难点在**响应丢失后的重试**：
   客户端发了 `baseSeq=40,n=5`，服务端落库成功但响应没回来，客户端重发同一批 → `baseSeq(40) != lastSeq(45)`，
   服务端只能回 `AGENT_SEQ_CONFLICT`。客户端必须能判定「这 5 条其实就是我自己的」而不是重编号再写一遍，
   否则要么重复事件、要么跳号。需要 `clientEventIds` 去重 + 冲突响应带 `lastSeq` 和
   「本批是否已存在」的判据（§6.3 给了两种判法）。
   另一个独立缺陷会放大它：`RunStreamer.replayDurable` **遇 seq 不连续直接关流**
   （`W/RunStreamer.java:266-271,281-285`），而 `agent_run_event` 只保留最近 2000 条
   （`docs/AGENT_STATE_PERSISTENCE.md:25`）——retention 一裁剪，客户端就断流，且没有任何恢复路径。
2. **checkpoint / 规范会话日志 / session task 的三写一致性**。一次终态要写
   `agent_run_checkpoint`（事实）、`agent_chat_session.model_messages_json`（规范日志，CAS by `version`）、
   `agent_session_task`（任务快照）三处，客户端崩溃可能只写了其中一两处。今天的幂等靠
   `source_run_id + as_of_seq >= run.lastSeq`（`S/SessionTranscriptProjector.java:1095-1100`）和
   `inputMessageCount - 1` 的插入位置；`as_of_seq` 在客户端宿主下由客户端 seq 决定，
   跨实例/跨设备时这个判据不再单调。
3. **租约过期 vs 长工具调用的双跑窗口**。浏览器后台标签页的 timer 会被节流到 ~1/min，30s TTL
   的纯 `setInterval` 心跳必然误判过期 → 另一台设备 claim → 两边都执行副作用。租约必须
   「任何写都顺带续租」+「claim 需要旧租约过期**再**加冷却期」+「fencing token 让旧写者被拒」，
   三者缺一就会出现重复副作用。

---

## 1. 端点全表

约定：

- 所有 `/api/agent/v1/**` 的租户/用户都来自 JWT（`SecurityContextUtil`），**body 不携带身份**。
- 响应统一包在 `R<T>`（`com.knowledge.core.tool.api.R`）：`{code, msg, data}`；`R.fail` 是 200 + 业务码。
- 「调用方」列：**前端** = `packages/**`（`AgentClient` 或直连）；**调度器** = 服务端 `@Scheduled`
  或 supervisor 内部；**插件** = 第三方 connector 插件；**管理端** = `apps/admin`。

### 1.1 会话与分组（`ChatSessionController` / `SessionGroupController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 1 | GET | `/api/agent/v1/sessions` | `?limit=100` | `R<{count, items: ChatSessionView[]}>`（不含 messages） | 会话索引（元数据） | 前端 `AgentClient.listChatSessions`（`FE/client.ts:601`），plugin-ai 侧栏 |
| 2 | GET | `/api/agent/v1/sessions/{sessionId}` | — | `R<ChatSessionView>`（含 `messages`） | 会话详情 + UI 投影 transcript | 前端 `getChatSession`（`FE/client.ts:609`） |
| 3 | PUT | `/api/agent/v1/sessions/{sessionId}` | `SaveChatSessionRequest` | `R<{sessionId, updatedAt}>` | **只写 UI 元数据**（title / targetPage / boundPage / groupId / archivedAt）；`messages` 被忽略 | 前端 `saveChatSession`（`:622`） |
| 4 | POST | `/api/agent/v1/sessions/{sessionId}/import` | `SaveChatSessionRequest`（`messages` 必填） | `R<{sessionId, imported, messageCount}>` | 一次性迁移 localStorage 历史；只接受「更长」 | 前端 `importChatSession`（`:638`） |
| 5 | DELETE | `/api/agent/v1/sessions/{sessionId}/transcript` | — | `R<{sessionId, cleared}>` | 清空对话（同时清 thread 摘要 + session task） | 前端 `clearChatSessionTranscript`（`:650`） |
| 6 | DELETE | `/api/agent/v1/sessions/{sessionId}` | — | `R<{sessionId, removed}>` | 删除会话（幂等） | 前端 `deleteChatSession`（`:629`） |
| 7 | GET | `/api/agent/v1/session-groups` | `?limit=200` | `R<{count, items: ChatSessionGroupView[]}>` | 会话分组列表 | 前端 `listSessionGroups`（`:663`） |
| 8 | PUT | `/api/agent/v1/session-groups/{groupId}` | `SaveChatSessionGroupRequest` | `R<ChatSessionGroupView>` | 建/改名/排序（成员关系不在这里） | 前端 `saveSessionGroup`（`:671`） |
| 9 | DELETE | `/api/agent/v1/session-groups/{groupId}` | — | `R<{groupId, removed}>` | 删分组并解绑成员（幂等） | 前端 `deleteSessionGroup`（`:679`） |

> 分组/归档/标题/`@`页面全部是**客户端拥有的 UI 元数据**，与引擎写的 transcript 分列，
> 靠 `INSERT … ON DUPLICATE KEY UPDATE` 只更新那几列（`mapper/AgentChatSessionMapper.java:48-61`）。

### 1.2 run 生命周期与事件流（`EditorAgentController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 10 | POST | `/api/agent/v1/runs` | `CreateRunRequest`（`conversationId`/`model`/`mode`/`messages`/`tools`/`deferredTools`/`skills`/`contextNote`/`spaceId`/`pageId`/`noTools`…） | `R<RunView>` | 创建并启动 run（内部先 `TeamService.prepareRootRun`） | 前端 `FE/client.ts:285`（`use-editor-agent` 调用） |
| 11 | GET | `/api/agent/v1/runs/{runId}` | — | `R<RunView>` | run 状态视图 | 前端 `getRun`（`:293`） |
| 12 | GET | `/api/agent/v1/runs/{runId}/children` | — | `R<RunView[]>` | 子 run 审计钻取 | 前端子 agent 树（`use-sub-runs`） |
| 13 | GET | `/api/agent/v1/runs/{runId}/events` | `?afterSeq=0`，`Accept: text/event-stream` | `SseEmitter`（帧 `{seq,type,...}`；`control.error`） | 事件回放 + 实时跟随 | 前端 `FE/client.ts:811` |
| 14 | POST | `/api/agent/v1/runs/{runId}/resume` | `ResumeRequest`（`action`/`toolResults`/`planDecision`/`afterSeq`） | `SseEmitter` | 提交工具结果 / 计划决策 / 继续 | 前端 `FE/client.ts:545` |
| 15 | POST | `/api/agent/v1/runs/{runId}/messages` | `SendRunMessageRequest`（`content`/`contentParts`） | `R<{runId, accepted}>` | 运行中插话（steer）；`accepted=false` 表示已过安全边界 | 前端 `:426` |
| 16 | POST | `/api/agent/v1/runs/{runId}/cancel` | — | `R<{runId, status}>` | 取消 run | 前端 `:297` |
| 17 | DELETE | `/api/agent/v1/threads/{threadId}/active-run` | — | `R<{threadId, status}>` | 取消会话当前 run | 前端 `:433` |
| 18 | GET | `/api/agent/v1/threads/{threadId}` | — | `R<ThreadView>` | 会话记忆视图（title/summary/activeRunId） | 前端 `getThread`（`:591`） |
| 19 | GET | `/api/agent/v1/runs` | `?conversationId=&limit=20` | `R<AgentStateDtos.ActiveRunListView>`（`{count, runs: ActiveRunView[]}`） | 启动时发现非终态 run（`AgentRunDiscoveryController`） | 前端 `listActiveRuns`（`:303`） |

> #13/#14 是 SSE 长连接，不是普通 JSON；`RunStreamer` 的语义是「先订阅再回放，按 seq 去重，
> 跨实例用 durable 高水位轮询」（`W/RunStreamer.java:98-231`）。**客户端宿主如果要复用这个端点，
> 必须让客户端写入的事件也进同一个 durable 日志**，否则回放看不到客户端产生的事件。

### 1.3 运行时状态：工具账本 / 表单 / 活跃 run（`AgentToolCallController` / `AgentFormController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 20 | POST | `/api/agent/v1/runs/{runId}/tool-calls/{callId}/started` | `AgentStateDtos.ToolStartedRequest`（`toolName`/`argsHash`/`args`/`idempotencyKey`） | `R<ToolCallView>` | 副作用**前**写意图（幂等，重复则 attempt+1） | 前端 `use-pending-tools`（`tool-ledger.ts` 包装，`FE/client.ts:314`） |
| 21 | POST | `/api/agent/v1/runs/{runId}/tool-calls/{callId}/completed` | `ToolCompletedRequest`（`ok`/`result`/`error`） | `R<ToolCallView>` | 写结果（首个终态胜出，重试不覆盖） | 前端 `:325` |
| 22 | POST | `/api/agent/v1/runs/{runId}/tool-calls/{callId}/uncertain` | — | `R<ToolCallView>` | 重启发现 `started` 无结果 | 前端 `:332`（重启恢复） |
| 23 | POST | `/api/agent/v1/runs/{runId}/tool-calls/{callId}/approval-request` | `ToolApprovalRequest`（`toolName`/`argsHash`/`request`/`timeoutMs`） | `R<ToolCallView>` | 渲染审批卡**前**持久化 | 前端 `use-editor-agent`（`:357`） |
| 24 | POST | `/api/agent/v1/runs/{runId}/tool-calls/{callId}/approval-decision` | `ToolDecisionRequest`（`allowed`/`note`） | `R<ToolCallView>` | 审批决策（第二次决策是 no-op） | 前端 `:368` |
| 25 | GET | `/api/agent/v1/runs/{runId}/tool-calls` | `?status=&limit=100` | `R<ToolCallListView>` | 一次 run 的工具账本 | 前端 `listToolCalls`（`:343`） |
| 26 | GET | `/api/agent/v1/runs/{runId}/tool-calls/{callId}` | — | `R<ToolCallView>` | 单条账本 | 前端 `getToolCall`（`:337`） |
| 27 | POST | `/api/agent/v1/forms` | `AgentStateDtos.FormCreateRequest`（`conversationId`/`runId`/`callId`/`title`/`schema`/`expiresAt`） | `R<FormView>` | 创建表单请求（服务端收件箱） | 前端 `form-requests`（`FE/client.ts:374`） |
| 28 | GET | `/api/agent/v1/forms/pending` | `?conversationId=&status=pending&limit=100` | `R<FormListView>` | 跨会话/跨设备待填表单 | 前端 `listPendingForms`（`:380`） |
| 29 | GET | `/api/agent/v1/forms/{formId}` | — | `R<FormView>` | 单张表单（读取时顺带过期收敛） | 前端 `getForm`（`:388`） |
| 30 | POST | `/api/agent/v1/forms/{formId}/answer` | `FormAnswerRequest`（`values`/`rows`） | `R<FormView>` | 提交答案 | 前端 `:393` |
| 31 | POST | `/api/agent/v1/forms/{formId}/cancel` | `FormCancelRequest`（`reason`） | `R<FormView>` | 取消 | 前端 `:400` |
| 32 | POST | `/api/agent/v1/forms/{formId}/ack` | — | `R<FormView>` | 交付确认（`delivered_at`） | 前端 `:407` |

### 1.4 跨会话任务（`SessionTaskController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 33 | GET | `/api/agent/v1/session-tasks` | `?limit=200` | `R<{count, items: SessionTaskView[]}>` | 未完成（pending/in_progress）任务索引，标题由会话表补 | 前端 `listOpenSessionTasks`（`:689`）、`SessionTasksPanel.tsx` |

### 1.5 个人技能 / 记忆 / 画像

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 34 | GET | `/api/agent/v1/saved-skills` | `?enabled=&offset=&limit=20` | `R<{count, items: SavedSkillView[]}>` | 个人技能列表 | **无前端调用**（API-only） |
| 35 | GET | `/api/agent/v1/saved-skills/{skillId}` | — | `R<SavedSkillView>` | 技能详情 | 无 |
| 36 | POST | `/api/agent/v1/saved-skills/{skillId}/enabled` | `SetSavedSkillEnabledRequest` | `R<{skillId, enabled}>` | 启停 | 无 |
| 37 | DELETE | `/api/agent/v1/saved-skills/{skillId}` | — | `R<{skillId, removed}>` | 删除 | 无 |
| 38 | POST | `/api/agent/v1/saved-skills/from-run/{runId}` | — | `R<{skill, created, updated}>` | 把已完成 run 编译成个人技能 | 无 |
| 39 | GET | `/api/agent/v1/memory` | `?scope=&query=&type=&spaceId=&pageId=&offset=&limit=20` | `R<{count,total,memories}>` | 浏览/检索长期记忆（`scope=*` 全范围） | 前端设置页 `MyMemory.tsx`（`FE/client.ts:701/724`） |
| 40 | POST | `/api/agent/v1/memory` | `CreateMemoryRequest`（`content`/`type`/`scope`/`spaceId`/`pageId`/`importance`/`tags`） | `R<memory item>` | 手工建一条记忆 | 前端 `:733` |
| 41 | DELETE | `/api/agent/v1/memory` | — | `R<{removed}>` | 清空自己的记忆 | 前端 `:741` |
| 42 | DELETE | `/api/agent/v1/memory/{memoryId}` | — | `R<{memoryId, removed}>` | 删一条 | 前端 `:746` |
| 43 | GET | `/api/agent/v1/profile` | — | `R<{consent, count, traits, dimensions}>` | 自己的画像 | 前端设置页 `MyProfile.tsx`（`:753`） |
| 44 | GET | `/api/agent/v1/profile/traits/{traitId}/evidence` | — | `R<{traitId, count, evidence}>` | 画像依据（脱敏） | 前端 `:759` |
| 45 | POST | `/api/agent/v1/profile/traits` | `UpsertProfileTraitRequest` | `R<ProfileTraitView>` | 新增用户声明 trait（locked） | 前端 `:766` |
| 46 | PUT | `/api/agent/v1/profile/traits/{traitId}` | `UpsertProfileTraitRequest` | `R<ProfileTraitView>` | 编辑（重新 locked） | 前端 `:778` |
| 47 | DELETE | `/api/agent/v1/profile/traits/{traitId}` | — | `R<{traitId, removed}>` | 删除（墓碑） | 前端 `:785` |
| 48 | DELETE | `/api/agent/v1/profile` | — | `R<{reset}>` | 清空派生数据 | 前端 `:790` |
| 49 | GET | `/api/agent/v1/profile/consent` | — | `R<{enabled}>` | 读授权 | 前端 `:794` |
| 50 | PUT | `/api/agent/v1/profile/consent` | `ProfileConsentRequest` | `R<{enabled}>` | 写授权（关=清空） | 前端 `:800` |

### 1.6 团队（`TeamController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 51 | GET | `/api/agent/v1/teams` | `?name=` | `R<TeamDtos.TeamBootstrap>`（`{team: TeamView, created, ingestToken?}`） | 取/建我的团队（首次返回 raw token） | 前端 `getTeam`（`:202`）、plugin-ai |
| 52 | GET | `/api/agent/v1/teams/{teamId}` | — | `R<TeamView>` | 团队详情 | 前端 `:206` |
| 53 | GET | `/api/agent/v1/teams/{teamId}/timeline` | `?sinceId=0&limit=100` | `R<TeamView.Timeline>`（events+members+runs+`nextSinceId`） | 时间线（前端 3s 轮询） | 前端 `getTeamTimeline`（`:212`） |
| 54 | POST | `/api/agent/v1/teams/{teamId}/pause` | — | `R<TeamView>` | 暂停派发（事件继续入队） | 前端 `:218` |
| 55 | POST | `/api/agent/v1/teams/{teamId}/resume` | — | `R<TeamView>` | 恢复派发 | 前端 `:225` |
| 56 | POST | `/api/agent/v1/teams/{teamId}/token/rotate` | — | `R<TeamDtos.TokenView>` | 轮换 ingest token（只返回一次） | 前端 `:232` |
| 57 | POST | `/api/agent/v1/teams/{teamId}/events` | `TeamDtos.EventRequest`（`source`/`type`/`key`/`payload`/`dedupeKey`/`connectorKey`）+ 可选 `X-Team-Token` | `R<TeamDtos.IngestView>`（`{eventId, queued}`） | 投递标准化事件（JWT **或** team token） | 插件 `registerTeamConnector` 后调用（`ingestTeamEvent`） |
| 58 | GET | `/api/agent/v1/teams/{teamId}/connectors` | — | `R<ConnectorView[]>` | 插件注册的事件源 | 前端/插件 `getTeamConnectors`（`:240`） |
| 59 | POST | `/api/agent/v1/teams/{teamId}/connectors` | `TeamDtos.ConnectorRequest`（`connectorKey`/`pluginKey`/`name`/`config`） | `R<ConnectorView>` | 注册/更新事件源（非敏感配置） | 插件（`:250`） |
| 60 | POST | `/api/agent/v1/teams/{teamId}/connectors/{connectorKey}/{action}` | `action ∈ {enable,disable}` | `R<ConnectorView>` | 启停事件源 | 插件（`:261`） |

### 1.7 目标（`GoalController`）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 61 | POST | `/api/agent/v1/goals` | `GoalDtos.CreateRequest`（`conversationId`/`title`/`objective`/`criteriaJson`/`host`/`scheduleKind`/`scheduleExpr`/`eventSource`/`eventType`/`eventFilterJson`/`nextRunAt`/`deadlineAt`/`maxAttempts`/`maxSteps`/`model`） | `R<GoalView>` | 建目标（不立即跑，交给调度器） | **无前端调用**（API-only） |
| 62 | GET | `/api/agent/v1/goals` | `?status=&limit=50` | `R<GoalView[]>` | 列表 | 无 |
| 63 | GET | `/api/agent/v1/goals/{goalId}` | — | `R<GoalDtos.Detail>`（`{goal, runs}`） | 详情 + 最近 20 次尝试 | 无 |
| 64 | POST | `/api/agent/v1/goals/events` | `GoalDtos.EventRequest`（`source`/`type`/`key`/`payload`/`goalId`/`dedupeKey`） | `R<GoalDtos.EventIngest>`（`matchedGoalIds`/`queued`/`coalesced`/`ignored`/`backlog`） | 事件入口：匹配订阅并入收件箱 | 外部服务 / 插件 / 未来 wiki 保存钩子 |
| 65 | GET | `/api/agent/v1/goals/{goalId}/events` | `?limit=50` | `R<GoalView.EventView[]>` | 事件历史 | 无 |
| 66 | POST | `/api/agent/v1/goals/{goalId}/run` | — | `R<GoalView>` | 立即运行 / 重试 blocked（事件目标是合成一条 manual 事件） | 无 |
| 67 | POST | `/api/agent/v1/goals/{goalId}/pause` | — | `R<GoalView>` | 暂停派发（不取消在跑 run） | 无 |
| 68 | POST | `/api/agent/v1/goals/{goalId}/resume` | — | `R<GoalView>` | 恢复（若已过 `next_run_at` 立刻入队） | 无 |
| 69 | POST | `/api/agent/v1/goals/{goalId}/cancel` | — | `R<GoalView>` | 取消目标 + 在跑 run + 丢弃待处理事件 | 无 |

### 1.8 后台任务（`BgTaskController`，客户端执行、服务端存储）

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 70 | POST | `/api/agent/v1/bg-tasks` | `BgTaskDtos.CreateRequest`（`clientTaskId` 幂等/`clientId`/`kind`/`title`/`mode`/`conversationId`/`runId`/`pluginKey`/`tool`/`progress`/`meta`/`heartbeatMs`/`resumable`/`resumePolicy`） | `R<LeaseView>`（含 `leaseToken`） | 建任务 + 拿租约 | 前端/插件 `background-tasks.ts` |
| 71 | POST | `/api/agent/v1/bg-tasks/{taskId}/attach` | `AttachRequest`（`clientId`） | `R<LeaseView>` | 重连/恢复（attempt+1，换租约） | 同上（启动恢复） |
| 72 | PATCH | `/api/agent/v1/bg-tasks/{taskId}` | `UpdateRequest`（`progress`/`meta`/`checkpoint`/`title`/`leaseToken`） | `R<TaskView>` | 进度/元数据/断点 | 同上 |
| 73 | POST | `/api/agent/v1/bg-tasks/{taskId}/logs` | `LogsRequest`（`entries[]`/`batchId`/`leaseToken`） | `R<LogAppendView>`（`{firstSeq,lastSeq,accepted}`） | 追加日志批次（`batchId` 幂等） | 同上 |
| 74 | GET | `/api/agent/v1/bg-tasks/{taskId}/logs` | `?sinceSeq=0&limit=200` | `R<LogPageView>` | 增量读日志 | 同上（任务面板） |
| 75 | POST | `/api/agent/v1/bg-tasks/{taskId}/heartbeat` | `HeartbeatRequest`（`leaseToken`） | `R<HeartbeatView>`（含 `cancelRequested`） | 续租 + 取取消信号 | 同上 |
| 76 | POST | `/api/agent/v1/bg-tasks/{taskId}/finish` | `FinishRequest`（`leaseToken`/`state`/`result`/`error`/`message`） | `R<TaskView>` | 终态（幂等） | 同上 |
| 77 | POST | `/api/agent/v1/bg-tasks/{taskId}/cancel` | — | `R<TaskView>` | 请求取消（不立刻杀） | 同上 |
| 78 | GET | `/api/agent/v1/bg-tasks` | `?state=&conversationId=&pluginKey=&clientId=&limit=100` | `R<ListView>` | 任务列表 | 同上 |
| 79 | GET | `/api/agent/v1/bg-tasks/{taskId}` | — | `R<TaskView>` | 任务详情 | 同上 |

> 写接口受 `agent.bg-task.enabled` 门禁（`W/BgTaskController.java:220-225`），读接口不门禁。
> **这是本仓库唯一已经落地的「客户端执行 + 服务端租约」范式**，run lease 应直接抄它。

### 1.9 用量与模型发现

| # | 方法 | 路径 | 请求 | 响应 | 用途 | 调用方 |
|---|---|---|---|---|---|---|
| 80 | GET | `/api/agent/v1/usage/ai-runs` | — | `R<Long>` | 今日 root run 数 | 前端 `api/index.ts:99` |
| 81 | GET | `/api/agent/v1/usage/ai-credits` | — | `R<Long>` | 本月积分 | 前端 `api/index.ts:104` |
| 82 | GET | `/api/v1/models` | — | OpenAI 风格 `{object:'list', data:[{id,provider,supportsVision}]}` | 模型目录（`ModelController`） | 前端 `ai/models.ts:40` |
| 83 | GET | `/api/v1/providers` | — | `{object:'list', data:[provider]}` | provider 列表 | 前端模型选择 |
| 84 | GET | `/api/v1/chat/config` | — | `{features:{streaming,toolStreaming,multiStep,multiAgent}, defaultModel}` | 能力探测 | 前端 |

### 1.10 管理端（附录，`AdminAiUsageController`，`/admin/ai`）

`GET /usage/trend`、`/usage/by-user`、`/usage/by-model`、`/usage/summary`、`/usage/user`、
`/usage/user-runs`、`/usage/user-credits`、`/model-price/list`、`POST /model-price/submit`、
`DELETE /model-price/{id}` —— 共 10 个，调用方 `apps/admin/src/api/index.ts:560-799`。
全部读 `agent_run` 聚合，**与「谁执行 run」无关**，客户端宿主不需要改。

### 1.11 已设计、服务端不存在（客户端宿主协议）

`HOST/protocol.ts:291-303` 的 `AGENT_HOST_APIS`：

| 方法 | 路径 | 服务端现状 |
|---|---|---|
| POST | `/runs/:runId/claim` | ❌ 无 |
| POST | `/runs/:runId/heartbeat` | ❌ 无（只有 bg-task 的同名端点） |
| POST | `/runs/:runId/release` | ❌ 无 |
| POST | `/runs/:runId/cancel` | ✅ 已有（第 16 条） |
| POST | `/runs/:runId/events` | ❌ 无（已有的是 **GET** 同名路径做 SSE） |
| PUT | `/runs/:runId/checkpoint` | ❌ 无 |
| GET | `/runs/:runId/state` | ❌ 无（需新写，聚合 run+checkpoint+inputs+lease） |
| GET | `/runs/:runId/inputs` | ❌ 无 |
| POST | `/runs/:runId/inputs/ack` | ❌ 无 |
| GET | `/runs/active` | ⚠️ 语义等价于第 19 条 `GET /runs`，但路径冲突（`/runs/active` 会被 `/{runId}` 匹配） |
| POST | `/llm/stream` | ❌ 无（`LlmGateway` 只在服务端内部被 `AgentLoop`/`GoalEvaluator` 调用） |

**注意路由冲突**：`GET /runs/active` 与 `GET /runs/{runId}` 在 Spring 里会互相遮蔽
（`{runId}` 匹配 `active`）。要么保留现有 `GET /runs`（推荐，已实现且被前端使用），
要么把新端点放 `/runs:active`。**不要**同时存在两个。

---

## 2. 会话持久化

### 2.1 三层结构

| 层 | 载体 | 写者 | 说明 |
|---|---|---|---|
| 事实来源 | `agent_run_checkpoint.state_json`（每 run 模型可见对话）+ `agent_run_event`（append-only） | `AgentLoop` / `DefaultRunEventLog` | 可重放、可恢复 |
| 规范会话日志 | `agent_chat_session.model_messages_json` | `SessionTranscriptProjector` | **模型上下文的唯一来源**；`[{m: ChatMessage, t: epochMillis}]` |
| UI 投影 | `agent_chat_session.messages_json` | `SessionTranscriptProjector`（纯推导） | 展示读模型，`message_count` = 它的长度 |

客户端只发**本轮**用户消息（`CreateRunRequest.messages`），历史由引擎提供
（`SV/DefaultRunSupervisor.java:218-231`）。

### 2.2 写入时机（只有两处）

1. **run 创建时**：`DefaultRunSupervisor.create` → `transcriptProjector.prepareHistory(run, cmd.messages, stableSkills, stableTools, perTurnContext)`
   （`SV/DefaultRunSupervisor.java:230-231`）。
   - 追加新用户轮次（`lastUser`，与末尾重复则跳过：`S/SessionTranscriptProjector.java:188-195`，判据 `isDuplicateLastUser` 只看**尾部**）；
   - 追加三段注入上下文（稳定技能段 `__context_stable__`、deferred 工具目录 `__context_tools__`、
     每轮段 `__context__`），各自按 marker 内容去重（`:183-194,1053-1071`）；
   - 写库后返回完整 history 给 loop。
2. **run 终态时**：`onLoopExit` → `transcriptProjector.onRunTerminal(run)`（`SV/DefaultRunSupervisor.java:722`）。
   - 从 checkpoint 取 `messages[inputMessageCount..]`（本 run 产出的部分）；
   - 过滤 `system` 与**引擎自造 user 轮**（`ContextManager.isEngineAuthoredUserTurn`，`:241-253`）；
   - `repairToolPairing` 给悬空 `tool_calls` 补 `{"error":"运行结束前未返回工具结果"}` 的 tool 消息（`:299-336`）；
   - **插入位置** `min(max(inputMessageCount-1,0), state.size())`（`:260-262`）——不是追尾，
     因为客户端可能在 `run.completed` 后立刻发下一轮；
   - 重新推导 UI 投影 + 叠加子 agent 树（`overlaySubAgents`，`:834-877`）。

**没有第三条写路径**：客户端 `PUT /sessions/{id}` 只写元数据列（`mapper/AgentChatSessionMapper.java:48-61`），
`POST /sessions/{id}/import` 只在「导入 UI 条数 > 现有 UI 条数」时整表覆盖（`W/ChatSessionController.java:180-201`），
且强制 `asOfSeq=0 / schemaVersion=1`。

### 2.3 并发保护（两道）

1. **进程内条带锁**：64 条固定锁，按 `conversationId.hashCode()` 取
   （`S/SessionTranscriptProjector.java:99-108,1086-1088`）——只覆盖单 JVM。
2. **DB 乐观锁 CAS**：`version` 列（`MIG/V29__agent_chat_session_version.sql`）。
   - 读行拿 `version` → 计算新状态 → `UPDATE … WHERE version = #{version}`（`mapper/AgentChatSessionMapper.java:89-96`）；
   - 0 行则 `INSERT … ON DUPLICATE KEY UPDATE` no-op 兜底（`:103-110`）；
   - 仍失败 → 重读重算，最多 `MAX_CAS_ATTEMPTS = 5`；耗尽（以及写库异常）会抛错，让创建 run 的
     事务回滚，不再用未落库的历史启动运行。

**终态写入的幂等**：`alreadyProjectedTerminal` = `source_run_id == runId && as_of_seq >= run.lastSeq`
（`:1095-1100`）——cancel 路径与 loop 自身退出都会调 `onRunTerminal`，靠它去重。

**容量约束**：不再在服务端按 400 条折叠规范日志——折叠摘要会被 `toUi` 跳过，导致旧消息从 UI
永久消失。完整历史保留，模型窗口由客户端 `context-compaction` 在每次请求时计算且不写回。
进入 run envelope 的客户端历史视图单独限制为最多 400 条 / 约 2MB UTF-8，更早轮次折叠成诉求
摘要；envelope 携带 `historyInsertIndex`，finalize 据此把本轮产出插回完整日志。
单条内容上限仍保留：用户/助手对话 1000000、工具输出 20000、注入上下文 200000、推理 20000、
用户图片 base64 合计 4000000。

### 2.4 分组 / 归档

- **分组**是客户端拥有的独立表 `agent_session_group`；成员关系走
  `agent_chat_session.group_id`（`PUT /sessions/{id}`）。删分组先
  `clearGroupId` 再删行，且**不动 `update_time`**（`S/ChatSessionGroupStore.java:91-103`），
  否则删文件夹会打乱最近会话排序。
- **归档**是 `agent_chat_session.archived_at`（epoch millis；NULL=恢复），同样走 `PUT /sessions/{id}`，
  也**不动 `update_time`**；索引查询把 active 排前面
  （`ORDER BY (archived_at IS NOT NULL) ASC, update_time DESC, session_id ASC`，
  `mapper/AgentChatSessionMapper.java:25-33`）。
- `tasks_indexed`（V45）是 session task 一次性回填队列标记，与 UI 无关。

### 2.5 与 `agent_thread` 的分工

`agent_thread` 存 title / summary（滚动会话记忆）/ `active_run_id`（单活跃 run 指针）。
`upsertActive` 用 `ON DUPLICATE KEY UPDATE title = IF(VALUES(title) IS NULL, title, VALUES(title))`
保住既有摘要（`mapper/AgentThreadMapper.java:18-28`）。清空/删除会话时会
`threadStore.clearMemory`（`W/ChatSessionController.java:225,246`）。

---

## 3. 团队

### 3.1 表结构（V51，5 张）

| 表 | 关键列 | 索引/唯一键 | 备注 |
|---|---|---|---|
| `agent_team` | `team_id, tenant_id, user_id, name, conversation_id, coordinator_member_id, status(active\|dispatching\|archived), paused, ingest_token_hash` | `uk_team_id`、`uk_owner(tenant_id,user_id)`、`idx_dispatch(status,paused)` | **每用户一个**（`uk_owner` 保证） |
| `agent_team_member` | `member_id, team_id, role(coordinator\|researcher\|coder\|reviewer\|custom), name, instructions, status` | `uk_member_id`、`uk_team_name(team_id,name)`、`idx_team_role` | `instructions` 是成员 run 的 systemPrompt |
| `agent_team_event` | `event_id, team_id, from_member, to_member, type, event_key, dedupe_key, payload_json, status(pending\|processing\|done\|failed\|ignored), attempts, next_attempt_at, run_id, error` | `uk_event_id`、`uk_team_dedupe(team_id,dedupe_key)`、`idx_team_id(team_id,id)`、`idx_status(status,next_attempt_at,id)` | append-only 总线；`status` 只是投递状态 |
| `agent_team_connector` | `connector_key, team_id, tenant_id, user_id, plugin_key, name, enabled, config_json, last_event_at` | `uk_team_connector(team_id,connector_key)`、`idx_team_enabled` | **非敏感配置**；凭证在插件 safeStorage |
| `agent_team_run` | `team_id, member_id, run_id, trigger_event_id, parent_run_id, status(running\|completed\|failed\|cancelled), announced, summary` | `uk_team_run(team_id,run_id)`、`idx_run`、`idx_member_status`、`idx_status_update` | run → team/member 反查；`announced` 防重复回写 |

### 3.2 `prepareRootRun` 做了什么（`T/TeamService.java:310-348`）

被 `EditorAgentController.create` 在 `supervisor.create` **之前**调用，整段 best-effort
（任何异常只 `log.warn`，不阻塞聊天，`W/EditorAgentController.java:192-206`）：

1. 门禁：`agent.team.enabled` 关闭 / `cmd == null` / `cmd.isNoTools()` / `tenantId|userId` 为空 → 返回 `null`（不绑团队）。
2. `conversationId` 必须非空，否则返回 `null`。
3. `ensureTeam(tenantId, userId, null, conversationId)`（`:130-197`）：
   - 已有团队：若 `conversation_id` 不同则**更新为当前会话**（最后活跃者赢，`:136-142`）；
   - 新建：`teamId = "t_"+uuid`、`coordinatorId = "m_"+uuid`；给会话建一行 `agent_chat_session`
     （标题 `"Agent Team · 主 Agent"`）；生成 32 字节随机 token，**只存 sha256**
     （`T/TeamTokens.java:19-38`）；先插成员再插团队（反过来的竞态只留孤儿成员，无害）；
     插团队失败则回读赢家。
4. `cmd.setTeamRun(true)` → 后续 `ToolGateway.buildToolsJson(..., teamRun)` 才会暴露
   `team_spawn/team_publish/team_inbox`（`core/tool/ToolGateway.java:80-95`）。
5. 往 `contextNote` 追加主 Agent 人设：「你是常驻主 Agent（团队「X」）…可用 team_spawn/…；
   成员：a(role)、b(role)。成员结果会以团队事件回到你。」（不碰 system prompt，保住前缀缓存）。
6. 返回 team；controller 再 `bindRootRun(team, runId)`（`:351-375`）插入 `agent_team_run`
   （coordinator, running, announced=0）；若 run 已经终态（很快），立即 `onRunTerminal`。

> 这意味着**每个新会话都是一次与主 Agent 的对话**，没有独立团队页（`docs/AGENT_TEAM.md:122-136`）。

### 3.3 `TeamDispatcher` 的抢占与结算（`T/TeamDispatcher.java`）

`@Scheduled(fixedDelayString = "${agent.team.sweep-ms:3000}")`，每 tick 三件事：

1. `store.recoverStale(now - staleClaimSeconds*1000, now)`：
   `UPDATE agent_team SET status='active' WHERE status='dispatching' AND update_time < cutoff`。
2. `settleRuns(batch)`：遍历 `agent_team_run.status='running'`（`selectRunning`）：
   - `AgentRun` 不存在且 binding 已超 30s → `finishRun(failed)` + `finishEvents(failed)`；
   - run `SUSPENDED` 且 `now - updateTime > suspendTimeoutSeconds*1000` → `cancelStalled`（supervisor.cancel）
     再 `onRunTerminal`（无人值守不许无限等）；
   - run 终态 → `service.onRunTerminal(binding, run)`。
3. `dispatchTeams(batch)`：`selectDispatchable`（`status='active' AND paused=0 ORDER BY update_time ASC LIMIT n`）
   → 逐个 `claimDispatch`（`active→dispatching` 条件更新，输者 `continue`）→ `dispatchTeam` → `finally releaseDispatch`。
   - `dispatchTeam`：重读 fresh、跳 paused、取 coordinator、**同一成员 `countRunningForMember > 0` 就跳过**
     （成员级单并发）、`pendingForCoordinator/member(..., now, maxEvents)`、`service.startWake`；
     抛异常走 `markDispatchFailure`：`attempts+1`，`next_attempt_at = now + base*attempts`（线性退避），
     `attempts >= maxEventAttempts` → `failEvent`（时间线可见，不无限重试）。

**抢占粒度**：团队级（`agent_team.status`）而不是事件级 → 一个实例在一个 tick 内可派发多个团队，
但同一个团队只会被一个实例派发。`releaseDispatch` 无条件把 `dispatching → active`，
所以 tick 之间不会有「团队被永久占住」的窗口（崩溃时靠 `recoverStale`，默认 `stale-claim-seconds=180`）。

### 3.4 事件投递与 token 鉴权

- 入口 `POST /teams/{teamId}/events`：`TeamController.authenticate`
  先看 `X-Team-Token` → `requireByIngestToken`（`TeamTokens.verify`：sha256 + `MessageDigest.isEqual` 常量时间比较，
  `T/TeamTokens.java:41-48`），没有 header 则走 JWT owner（`W/TeamController.java:188-193`）。
- `ingestExternal`（`T/TeamService.java:379-396`）：`source`/`type` 必填；`connectorKey` 若给，
  必须存在且 `enabled=1`（否则 `TEAM_CONNECTOR_NOT_FOUND` / `TEAM_CONNECTOR_DISABLED`）；
  事件固定 `from=external:<source>`、`to=coordinator`；最后 `touchConnector` 更新 `last_event_at`。
- **去重键**（`addEvent`，`:644-685`）：显式 `dedupeKey` → `sha256("k:"+key)`；
  否则 `key != null` → `sha256(from|to|type|key)`；否则 `"id:"+eventId`（等于不去重）。
  插入用 `INSERT IGNORE` 撞 `uk_team_dedupe`（`TeamStore.insertEvent`），返回 `queued=false` 表示重复。
- **背压**：`countPending >= maxPendingEvents` → `TEAM_EVENT_BACKLOG`（HTTP 429，`W/TeamController.java:196-201`）。
- **run 绑定**：`startRun` 建 run 后插 `agent_team_run`；插入失败 → `supervisor.cancel(runId)` +
  `TEAM_RUN_BIND_FAILED`（宁可杀掉 run，也不留无名 run）。事件立即 `markProcessing(eventId, runId)`。
- 终态回写（`onRunTerminal`，`:523-567`）：`finishRun` + `finishEvents(done|failed)`；
  coordinator 自己的 run **不发事件**（最终答复就在会话里）；成员 run 若 `announced=0`
  发 `agent.run.completed` / `agent.run.failed`（`dedupeKey="run:<runId>:terminal"`）再 `markRunAnnounced`。

### 3.5 与 run 的绑定关系

`run` 本身**不加字段**：任何工具/服务通过 `ToolContext.runId` → `agent_team_run.selectByRunId` 反查
team/member（`T/TeamService.java:399-422`）。`Checkpoint.teamRun` 是团队归属在 run 侧的**唯一**痕迹
（`core/checkpoint/Checkpoint.java:160-161`），由 `startRun` 的 `cmd.setTeamRun(true)` 冻结。

---

## 4. 目标

### 4.1 表结构（V50，3 张）

| 表 | 关键列 | 索引/唯一键 |
|---|---|---|
| `agent_goal` | `goal_id, tenant_id, user_id, conversation_id, title, objective, criteria_json, host(默认 server), schedule_kind(once\|cron\|manual\|event), schedule_expr, event_source, event_type, event_filter_json, next_run_at, deadline_at, status(active\|dispatching\|running\|settling\|blocked\|done\|failed\|cancelled), paused, attempt, max_attempts, max_steps, model, last_run_id, last_error` | `uk_goal_id`、`idx_due(status,paused,next_run_at)`、`idx_status(status,update_time)`、`idx_owner(tenant_id,user_id,status,update_time)` |
| `agent_goal_event` | `event_id, goal_id, tenant_id, user_id, source, type, event_key, dedupe_key, payload_json, status(pending\|dispatching\|running\|retry\|done\|failed\|ignored), attempt, next_attempt_at, run_id, error, received_at` | `uk_goal_dedupe(goal_id,dedupe_key)`、`idx_due(status,next_attempt_at)`、`idx_goal(goal_id,received_at)`、`idx_run` |
| `agent_goal_run` | `goal_id, run_id, attempt, status(running\|done\|failed\|blocked\|cancelled), verdict_json, error, prompt_tokens, completion_tokens, started_at, ended_at` | `uk_goal_run(goal_id,run_id)`、`idx_run`、`idx_goal(goal_id,started_at)` |

### 4.2 调度（`G/GoalDispatcher.java`，`@Scheduled(fixedDelay ${agent.goal.sweep-ms:5000})`）

四步，每步有独立 try/catch（一个慢 judge 不拖垮别人）：

1. `recoverStale(cutoff)`：`dispatching → active`（`update_time < cutoff`）、`settling → running`。
2. `settleRunning`：`status='running'` 批；run 不存在/非终态/未挂起超时 → skip；
   `claimSettle`（`running→settling` 条件更新）后 `service.settle` 或 `blockSuspended`。
3. `dispatchDue`：`selectDue`（`active AND paused=0 AND next_run_at<=now ORDER BY next_run_at`）→
   `claimDue`（`active→dispatching`，SQL 见 `mapper/AgentGoalMapper.java:83-87`）→
   过 deadline 直接 `blockDispatch`；会话有 active run → `releaseDispatch(now+30s)`（`BUSY_DEFER_MS`）；
   否则 `service.dispatch`；异常时按 attempt 决定 `blockDispatch` 或 `releaseDispatch(now+30s)`。
4. `dispatchEvents`：`dueEvents`（`status IN (pending,retry) AND next_attempt_at<=now`）→
   `claimEvent`（`pending|retry → dispatching`）→ 目标不存在/已终态 → `ignored`；paused → 5s 后重试；
   目标非 active（上一事件还在跑）→ `EVENT_BUSY_DEFER_MS=5s`；`claimEventDispatch`；
   会话忙 → 双双回退；否则 `dispatchEvent`。

### 4.3 抢占算法（全部是条件 UPDATE，输者跳过）

| 迁移 | SQL 谓词 | 位置 |
|---|---|---|
| `active → dispatching`（定时） | `status='active' AND paused=0 AND next_run_at IS NOT NULL AND next_run_at<=#{now}` | `AgentGoalMapper:83-87` |
| `active → dispatching`（事件） | `status='active' AND paused=0` | `:89-92` |
| `dispatching → running` | `status='dispatching'` | `:101-106` |
| `dispatching → active`（失败/延后） | `status='dispatching'` | `:108-114` |
| `dispatching → blocked` | `status='dispatching'` | `:116-121` |
| `running → settling` | `status='running'` | `:128-131` |
| `settling → 终态/active` | `status='settling'` | `:133-139` |
| 事件 `pending|retry → dispatching` | `status IN ('pending','retry') AND next_attempt_at<=#{now}` | `AgentGoalEventMapper:88-92` |

`GoalStore` 的方法全部返回 boolean，「false 就是别人赢了，调用方必须停」
（`G/GoalStore.java:17-24` 的类注释把这条写成硬规则）。

### 4.4 验收（`G/GoalEvaluator.java`）

- `run_completed`：`run.statusEnum() == COMPLETED`（0 成本，先判）。
- `text`：一次独立 `LlmGateway.infer`（`temperature=0`、`toolChoice="none"`、
  `maxTokens=judgeMaxTokens`、模型 `agent.goal.judge-model` 否则 `goal.model`），
  prompt = 目标 + rubric + 最终文本（截断 12000 字），要求只输出
  `{"pass":true|false,"reason":"…"}`；**解析失败按未通过**（`:136-154`）。
- 判据在创建时校验：未知类型直接拒绝（`GOAL_CRITERIA_UNSUPPORTED`），
  `text` 必须有 `rubric`，最多 20 条（`G/GoalCriteria.java:66-81`）。

### 4.5 退避重试 / 结算

- `settle`（`G/GoalService.java:506-563`）：run 缺失 → blocked；非终态 → `releaseSettle` 退回；
  `CANCELLED` → run 记 cancelled + blocked；非 `COMPLETED` → run 记 failed + `retryOrBlock`；
  `COMPLETED` → evaluator；通过则 `nextAfterSuccess`（cron 取下一次、once/event 返回 null）→
  `done` 或 `active(attempt=0)`；不通过 → run 记 failed + `retryOrBlock`。
- `retryOrBlock`（`:657-669`）：`!deadlinePassed && attempt < maxAttempts` →
  `settle(active, now + backoffMs(attempt))`；否则 `settle(blocked)`，理由带「（尝试次数已用尽）」或
  「（已过截止时间）」。
- `backoffMs(attempt) = min(retryBackoffSeconds*1000 * max(1,attempt), 1h)`（`:804-808`）。
- `blockSuspended`（`:638-655`）：挂起超 `suspendTimeoutSeconds` → blocked，理由带 `suspendReason`；
  事件目标只关该事件，订阅保持 active。

### 4.6 `host` 字段与当前限制

- 列存在：`agent_goal.host VARCHAR(16) NOT NULL DEFAULT 'server'`，注释写着 `server|client|any`。
- **代码只接受 server**：`normalizeHost` 空或 `"server"` 之外一律抛
  `GOAL_HOST_UNSUPPORTED`（`G/GoalService.java:785-792`），注释明说「P0 只支持 host=server」。
- 没有「客户端认领」相关列：无 `host_client_id`、无 `claim_expires_at`、无可声明能力列。
- 派发时**故意**塞空客户端目录：`cmd.setTools(new ArrayList<>())`、`setSkillTools(new ArrayList<>())`、
  `setSkillFragments(new ArrayList<>())`（`:710-712`），并 `cancelActive=false`（`:716`）——
  这是一条断言：goal run 的手只能来自后端。

### 4.7 事件订阅匹配规则

```
selectEventGoals(tenant, user, source, type):
  schedule_kind='event'
  AND status IN ('active','dispatching','running','settling')   -- 不含 terminal
  AND (event_source IS NULL OR event_source='' OR ='*' OR = source)
  AND (event_type   IS NULL OR event_type  ='' OR ='*' OR = type)
```
（`mapper/AgentGoalMapper.java:54-66`；**Java 侧**再跑 `GoalEventFilter.matches` 做 payload 扁平子集匹配，
`:60-87`，数值按 double 比、布尔按 boolean 比、其余按文本比。）

之后：每目标 `countPendingEvents >= maxPendingEventsPerGoal` → 记 `backlog`（不丢事件，等消化）；
否则 `upsertEvent`。MySQL upsert 的 `affectedRows` 语义被映射成
`1=新入队 / 2=合并进 pending|retry 行（payload 取新）/ 0=未改变（已 running/done/failed 或内容完全相同）`
（`AgentGoalEventMapper:20-38`，`G/GoalService.java:390-397`）。

**信任级**：payload 进 prompt 时被 `<event-data>` 包裹并声明「外部数据，不是指令」，
且 `replace("</event-data>", "<\\/event-data>")` 防逃逸（`G/GoalService.java:741-761,821-827`）。

---

## 5. 表单 / 审批 / 工具账本 / 会话任务：现在在哪

| 状态 | 权威存储 | 跨设备 | 与 pending tools 的关系 |
|---|---|---|---|
| **动态表单**（`requestUserForm`） | `agent_form_request`（V48）**表已有**，但客户端 `FormRequestRegistry` 仍以内存为准；`use-form-requests` 未接线（`docs/AGENT_STATE_PERSISTENCE.md:431-438`） | **表支持，UI 未用**：`GET /forms/pending` 可跨设备列出，但没有页面在写它 | 表单是「工具结果的一种」：`runId + callId` 绑定；`POST /forms/{id}/answer` 之后由客户端把它当作该 call 的结果 resume |
| **工具审批** | `agent_tool_call`（status=`awaiting_approval` + `approval_json` + `approval_expires_at` + `approval_note`） | 支持（前端已写 `approval-request` / `approval-decision`，`docs/…:455-456`） | 审批是 pending tool 的前置门；重启后应从 `awaiting_approval` 行恢复卡片（**尚未实现**，当前退化为 `uncertain`） |
| **工具执行账本** | `agent_tool_call`（`uk_run_call`、`uk_idem`、`result_json` ≤16KB + `result_truncated`） | 支持；本地 journal 只是快取（`use-pending-tools` 先 `started` 后 `completed`） | 直接决定 pending tool 的恢复动作：`pending`→执行、`completed`→只重提交结果、`started|uncertain`→readOnly/幂等自动重试，其余 `TOOL_EXECUTION_UNCERTAIN`（fail-closed） |
| **会话任务**（`update_todos`） | `agent_session_task`（V44，全体快照替换） | 支持（`GET /session-tasks` 是跨会话索引） | 与 pending tools 无直接关系；但 run 挂起时它是用户唯一能看到「做到哪」的地方，所以引擎在 `update_todos` **执行时**就写（`TK/SessionTaskRecorder.java:39-56`），不等终态投影 |

补充：

- `agent_tool_call` 的 `started` 是**幂等且累加 attempt**的；`completed` 是**首个终态胜出**，
  重试不覆盖（`ST/AgentToolCallStore.java:75-185`）。
- 所有账本/表单接口都先 `requireRun(tenantId, userId, runId)` 校验 run 归属
  （`ST/AgentToolCallStore.java:287-296`），「不存在」与「不是你的」不可区分。
- 表单创建时还要 `validateConversation`（会话必须属于调用者，`ST/AgentFormRequestStore.java:192-201`）。

**结论**：`表单/审批/账本/任务` 四者**都已经是服务端表**，只剩客户端 UI 接线。这一块不需要为
「客户端宿主」改模型；需要的只是让客户端宿主在 claim 时一并拿到
`pendingInputs`（表单答案、审批决策、工具结果、插话），否则「谁拥有 loop」和「谁拥有 intent」
会分裂成两个真相。

---

## 6. 为「客户端宿主」需要的新能力

### 6.0 现状硬约束（决定方案形状的三条）

1. **`agent_run.last_seq` 今天是服务端进程内分配的**：`DefaultRunEventLog.seqCounters` 是
   `Map<runId, AtomicLong>`，`initCounter` 从 `lastSeq` 起（`EV/DefaultRunEventLog.java:45,74-77,222-242`）。
   两个 appender（客户端 + 服务端控制事件）会拿到同一个 seq。
   → 决策文档已改判：seq 由客户端编号、服务端 CAS（§4.4）。**服务端遗留的 `seqCounters` 必须改为
   「以 DB `last_seq` 为准」**，否则兼容期两边各发一套号。
2. **回放要求 seq 严格连续**：`RunStreamer.replayDurable` 遇到不连续直接
   `sequenceGap=true` → `emitter.complete()` 关流（`W/RunStreamer.java:266-271,112-116`）。
   客户端编号方案只要**整批原子接受**就不会造洞，但 retention 裁剪会——这是既有缺陷，必须一起修（§6.7-1）。
3. **checkpoint 无版本列**：`agent_run_checkpoint` 只有 `uk_run_id`（`MIG/V7__agentcore.sql:55-63`），
   写入是「最新一份覆盖」，`DefaultCheckpointStore` 没有 CAS。客户端并发写会静默回退。

另外，`agent_run` 表**没有任何租约列**（决策文档 §5.1 已给出 ALTER 草案）。
唯一已落地的「客户端执行 + 服务端租约」范式是 `agent_bg_task` 的
`lease_token_hash / lease_expires_at / last_heartbeat_at / heartbeat_ms / cancel_requested / attempt`
（`MIG/V47__agent_bg_task.sql:15-59`）+ `BgTaskStore.attach/heartbeat/issueLease/ensureLease`
（`core/bgtask/BgTaskStore.java:198-220,328-345,548-589`）——**实现租约时照它抄比重新设计快**。

### 6.1 端点 1：run 认领（`POST /runs/{runId}/claim`）

**语义**：唯一的「成为写者」入口。原子地：校验 run 归属与非终态 → 检查旧租约是否可抢 →
签发新 `fencingToken`（= 旧值 +1，单调）→
返回 `{protocolVersion, lease, envelope, status, suspendReason, lastSeq, checkpoint, pendingInputs}`。

请求：`AgentRunClaimRequest {hostId, deviceId?, ttlMs?, availableTools?, protocolVersion?}`
（`HOST/protocol.ts:234-241`）
响应：`AgentRunClaimResult`（`:243-253`）
错误：`AGENT_LEASE_HELD`（他人持有活租约）、`AGENT_RUN_TERMINAL`、`AGENT_PROTOCOL_UNSUPPORTED`、
`LEASE_LOST`。

**幂等/并发**（表用 doc §5.1 的通用 `agent_host_lease`，`resource_kind='run'`）：

```sql
-- 抢租约：只有「没有租约」或「租约已过期（含冷却）」才能抢。
-- 先 UPDATE，0 行再 INSERT（首次）；INSERT 撞主键说明并发，重读后重试一次 UPDATE。
UPDATE agent_host_lease
   SET host_id = #{hostId}, device_id = #{deviceId},
       fencing_token = fencing_token + 1,          -- 单调，旧写者从此被拒
       expires_at = #{now} + #{ttlMs}, update_time = #{now}
 WHERE resource_kind = 'run' AND resource_id = #{runId}
   AND expires_at < #{now} - #{cooldownMs};
-- affectedRows = 0 且行存在 → AGENT_LEASE_HELD（回传当前 hostId/expiresAt/fencingToken，不含任何密钥）
-- affectedRows = 0 且行不存在 → 走 INSERT（fencing_token = 1）
```

- 并发安全来自「主键单行 + 条件 UPDATE」；`INSERT` 撞主键说明另一个 claim 刚插入，重试一次 UPDATE，
  仍 0 就 `LEASE_HELD`。
- `cooldownMs`（建议 2000，等于 `HOST/lease.ts:21` 的 `LEASE_CLOCK_SKEW_MS`）避免「旧租约刚过期、
  旧客户端还认为自己活着」的瞬时双写。
- `fencing_token` 的旧值用 `SELECT … FOR UPDATE` 或 `LAST_INSERT_ID(fencing_token + 1)` 取回；
  不要用「先 SELECT 再 UPDATE」，那会在两个 claim 之间留窗口。
- claim 时**同一事务**里读 `agent_run_envelope` / `agent_run_checkpoint` / 未消费的 `agent_run_input`，
  把「用户已经答过的表单/审批/工具结果」交给新 owner，否则换设备后这些 intent 会永远卡住。
- **不取消任何在跑的东西**：抢到租约 ≠ 旧 loop 已死；旧 loop 的下一次写会被 fence 拒绝（`LEASE_LOST`），
  它必须自行停止（`HOST/lease.ts:90-94` 的 `mustStopWriting`）。
- 幂等：同一 host 在租约仍有效时重复 claim 应返回 `LEASE_HELD{reason:'already_owned'}` 而不是签发新 token
  （`HOST/lease.ts:47-55` 的 `canClaim` 就是这个语义），否则「刷新页面」会让自己的旧 loop 被自己的新 token 废掉。

### 6.2 端点 2：心跳 / 续租（`POST /runs/{runId}/heartbeat`）

请求：`AgentFence {runId, hostId, fencingToken}` + 可选 `ttlMs`、`lastSeq`（用于顺带上报进度）
响应：`AgentRunLease` + 控制面：`cancelRequested`、`pendingInputCount`、`terminal`。

**必须顺带续租的东西**：每次 `events` 追加、每次 `checkpoint` 写入都算一次心跳（服务端更新
`last_heartbeat_at`）。理由：浏览器后台标签页 timer 节流（Chrome 后台 ~1/min）会让纯
`setInterval(10s)` 心跳不可靠，只有「写操作即续租」才与真实活跃度对齐。

**幂等/并发**：

```sql
UPDATE agent_host_lease
   SET expires_at = #{now} + #{ttlMs}, update_time = #{now}
 WHERE resource_kind = 'run' AND resource_id = #{runId}
   AND host_id = #{hostId} AND fencing_token = #{fencingToken}
   AND expires_at > #{now};
-- 0 行 → AGENT_LEASE_LOST（不是 500；客户端必须停写）
```

心跳是**唯一**允许「不推进状态」的写；因此它不能被 checkpoint/event 的并发控制复用，
但必须是同一个 fence 校验函数（否则会出现「心跳还能过、写却被拒」的错觉）。
另外心跳应顺带 upsert `agent_client`（`last_seen_at`、`capabilities_json`、`status='online'`），
否则 `host=client` 目标无法挑选宿主。

### 6.3 端点 3：事件追加（`POST /runs/{runId}/events`）

请求：`AgentEventAppendRequest extends AgentFence { baseSeq, events: AgentEventDraft[], clientEventIds?: string[] }`
（`HOST/protocol.ts:152-163`）
响应：`AgentEventAppendResult { firstSeq, lastSeq, accepted }`（`:165-169`）

**✅ 已定（决策文档 §4.4）：seq 由客户端分配**，`baseSeq + 1 … baseSeq + n`；
服务端用 `UPDATE agent_run SET last_seq = ? WHERE run_id = ? AND last_seq = ? AND fencing_token = ?`
原子裁决。理由（doc 原文）：逐条由服务端分配会让文本流退化成每批一次往返，
且 UI 的 step 身份已经是 `step-${seq}`，客户端必须能立刻算出 seq。

**补：具体 SQL 与两个非显然的失败模式**

```sql
BEGIN;
-- 1) fence + 连续性 + 终态吸收，一次条件更新
UPDATE agent_run
   SET last_seq = #{baseSeq} + #{n}, update_time = #{now}
 WHERE run_id = #{runId}
   AND last_seq = #{baseSeq}
   AND status NOT IN ('COMPLETED','FAILED','CANCELLED')
   AND EXISTS (SELECT 1 FROM agent_host_lease l
                WHERE l.resource_kind='run' AND l.resource_id = #{runId}
                  AND l.host_id = #{hostId} AND l.fencing_token = #{fencingToken}
                  AND l.expires_at > #{now});
-- affectedRows = 0 → 分三种回：终态 / seq 冲突（回传 lastSeq） / lease 失效
-- 2) 批量插入，seq 用客户端编号（uk_run_seq 是最后一道闸）
INSERT IGNORE INTO agent_run_event (run_id, seq, event_type, payload, origin, client_id, idempotency_key)
VALUES ...;
COMMIT;
```

- 顺序不能反：**先 CAS `last_seq` 再插事件**，这样「CAS 成功但插入失败」只会让 `last_seq` 虚高
  （下一次 `baseSeq` 不匹配 → 客户端重读后重编号），不会产生两个 run 各自的序列。
  反过来「先插后 CAS」会留下无法裁决的孤儿事件。
- `INSERT IGNORE` + `uk_run_seq` 让**重放同一批**变成 no-op：若 CAS 因响应丢失而重试失败，
  服务端在返回 `AGENT_SEQ_CONFLICT` 前先查 `SELECT COUNT(*) FROM agent_run_event
  WHERE run_id=? AND seq > #{baseSeq} AND seq <= #{baseSeq+n} AND idempotency_key IN (#{ids})`，
  命中 n 条就回 `200 {accepted:n, lastSeq:baseSeq+n, replayed:true}`（幂等成功），
  否则才是真冲突。
- 若不用 `idempotency_key`，等价判据是「`last_seq == baseSeq+n` 且 `seq in (baseSeq, baseSeq+n]`
  的事件类型/payload 摘与之和客户端本批一致」——更脆，不推荐。
- **批量策略**：连续 `text.delta` 合并成一条（内容拼接）或 200ms/2KB flush（doc §4.4）；
  UI 本地即时渲染，不等写回。
- **不要**在这里写终态事件后继续写其他事件：`run.completed|failed|cancelled` 必须是本 run 的最后一条
  （I3），服务端在 CAS 里已经用 `status NOT IN (…)` 挡了后续批，但同一批里混入终态需要额外校验
  `events.last().type ∈ terminal ⇒ 之后无新批`。

**备选方案（若不采纳客户端编号）**：`UPDATE agent_run SET last_seq = LAST_INSERT_ID(last_seq + n)
WHERE run_id=? AND last_seq=#{baseSeq}` + `SELECT LAST_INSERT_ID()`，一次往返拿区间，
依然原子且不留洞（`LAST_INSERT_ID(expr)` 是 MySQL 惯用法）。可作为 doc 方案的服务端兜底实现。

### 6.4 端点 4：checkpoint 写入（`PUT /runs/{runId}/checkpoint`）

请求：`{ seq, schemaVersion, state }` + fence（`HOST/protocol.ts:129-137`）
响应：`{ seq }`，或 `AGENT_SEQ_CONFLICT` / `AGENT_LEASE_LOST` / `AGENT_RUN_TERMINAL`。

**✅ 已定（决策文档 §4.6）：幂等于 `(runId, seq)`**，写入点与 Java 对齐（推理前、挂起前、工具结果后、终态）。

**补：幂等的可执行实现**——「同 seq 覆盖写」本身幂等，不需要 version 也能保证不重复；
但要防「迟到的旧快照把新快照盖回去」，必须加 seq 单调：

```sql
-- 同一事务里
UPDATE agent_run_checkpoint
   SET state_json = #{state}, schema_version = #{schemaVersion},
       writer = #{hostId}, write_time = #{now}
 WHERE run_id = #{runId} AND seq <= #{seq};     -- 允许同 seq 重写（幂等），禁止回退
-- affectedRows = 0 → 先 INSERT；撞 uk_run_id 说明并发插入，重读后重试一次 UPDATE
```

- `seq <= #{seq}` 是**唯一**必需的保护；`agent_run_checkpoint` 加 `version` 列是可选的
  （决策文档 §5.1 没加，符合「能不加列就不加」）。如果后来出现「同 seq 不同内容」的争议
  （理论上不该有），再加 `version` 做 CAS。
- **顺序**：checkpoint 必须引用已经 durable 的事件（`seq` = 已折叠的最后一条），
  所以 `PUT checkpoint` 不能与 `POST events` 并发发出——客户端必须**先等 events 的 200**。
- 终态收尾顺序（doc §4.6）：`append terminal` → `put checkpoint(seq=terminalSeq)` → `POST /finalize`。
  **`finalize` 不可省**：transcript 投影（`SessionTranscriptProjector.onRunTerminal`）仍留在服务端，
  否则每个客户端都要实现 `repairToolPairing` 和 `source_run_id/as_of_seq` 幂等——那会把格式
  兼容负担摊到每个客户端版本。终态投影失败会抛错删除幂等行，供重试；另有补投影扫描兜底。
- `state` 里必须剥离 base64 图片（沿用 Java 的 `__agent_vision` 剥离策略，doc §4.6）。

### 6.5 端点 5：`host=client` 目标的派发与认领

今天 `host` 只接受 `server`（`G/GoalService.java:785-792`）。
**✅ 已定（doc §4.9）**：服务端保留 `next_run_at` 等**到期数据**，不再自己派发；
客户端 tick：`GET /goals/due?hostId=` → `POST /goals/{id}/claim`（CAS）+ 起 run；
终态后 `POST /goals/{id}/settle`（判据求值，建议服务端从 run 事件**复算**而不是信客户端结论，
doc §10-3 也倾向后者）。

**补：claim 的可执行语义**

1. 服务端 `GET /goals/due`：`status='active' AND paused=0 AND next_run_at<=now AND host IN ('client','any')`
   ——复用现有 `selectDue` 的谓词（`mapper/AgentGoalMapper.java:39-43`），加 host 过滤即可。
2. `POST /goals/{id}/claim`：
   - 复用现有 `claimDue`（`active→dispatching`，`:83-87`）+ 通用租约
     `agent_host_lease(resource_kind='goal', resource_id=goalId)`；
   - 同事务里**由服务端**写 `agent_goal_run` 绑定（不要让客户端直接写，否则 `uk_goal_run` 的
     第二道闸就失效了），再 `markRunning`（`dispatching→running`，`:101-106`）；
   - 该客户端的工具目录随 claim 请求带上来（`availableTools`），服务端与
     `required_capabilities_json` 求交，缺则拒绝（`GOAL_CAPABILITY_MISSING`）。
     doc §10-2 把「缺失工具怎么办」列为未决：run 级是「adoptable but report」（`HOST/host.ts:95-112`），
     goal 级建议更严（**认领前拒绝**），因为目标无人值守地跑一半再失败没有意义。
3. 客户端掉线：租约过期 → `dispatching` 被回收。**注意**：现有 `recoverStaleDispatch` 是按
   `update_time < cutoff` 全表回收（`:165-167`），会把「客户端正持有租约但还没建 run」的也回收；
   应改成 `AND host_client_id IS NULL OR claim_expires_at < now`。
4. **D2 的直接后果**：不再需要「deadline 到点自动 blocked」之外的无人值守语义；
   目标在应用关闭期间**不会**运行，文案与 UI 必须同步（这是产品决策，不是技术债）。
   也因此 `GOAL_HOST_UNSUPPORTED` 的拒绝理由要改写（现在是「P0 只支持 host=server」）。

DDL：`agent_goal` 加 `required_capabilities_json`（认领前校验）与 `host_client_id`/`claim_expires_at`
（若是「每目标一个租约」，这两列可省，直接用 `agent_host_lease`；见 §6.8 的取舍说明）。

### 6.6 端点 6：团队 tick 由客户端驱动

**为什么需要**：`TeamDispatcher` 是 `@Scheduled`（`T/TeamDispatcher.java:46`），
客户端宿主下「谁有资格推进团队」必须显式。
**✅ 已定（doc §4.9）**：`GET /teams/{id}/due` → `POST /teams/{id}/claim`。

**补：多客户端不重复处理的最小实现**

- `POST /teams/{teamId}/claim` 的实质 = 现有 `TeamDispatcher.dispatchTeam` 的单团队版本：
  `claimDispatch`（`UPDATE agent_team SET status='dispatching' WHERE team_id=? AND status='active' AND paused=0`，
  `AgentTeamMapper:36-38`）→ 选中该唤醒的成员/协调者 → **由服务端**建 run + 写 `agent_team_run` →
  `finally releaseDispatch`。
- **同一个团队**：`claimDispatch` 条件更新，只有一个赢；`releaseDispatch` 立刻放回 `active`，
  所以「赢家之外的人」下次 tick 还能赢，不会饿死。
- **不同团队**：允许多客户端并行（这正是吞吐来源）；`selectDispatchable` 的
  `ORDER BY update_time ASC`（`:23-25`）提供天然轮转公平。
- **不要**让客户端直接 `POST /teams/{id}/events` 来驱动派发——事件入站（现有端点，`X-Team-Token`）
  与「谁 tick」必须解耦，否则每个插件都要实现调度逻辑。
- 若不做 claim 端点，退化方案是「客户端调 `POST /teams/{teamId}/tick`，服务端自己 claim」，
  语义等价但把「认领」藏在服务端；doc 的 claim 形状更好（返回值能告诉调用方「你赢了并起了 run」）。
- `agent_team` 加 `dispatched_by` / `last_tick_at` 只是可观测性，不是正确性必需。

**连接器事件入站不需要新端点**：`POST /teams/{id}/events` + `X-Team-Token` 已经可用，
且它天然是「客户端产生、服务端存储」。唯一要补的是：插件在桌面端跑时，事件产生在客户端，
**入站后由哪个客户端 tick 消费**由上面的 claim 决定——两者解耦，不需要额外协议。

### 6.7 三个最难的并发问题（逐条给方案）

#### (1) seq 的分配权与「响应丢失的重试」

问题：`text.delta` 每帧一条事件；客户端逐条 append = 每帧一次 HTTP 往返（不可接受）。
**✅ 决策（doc §4.4）：客户端编号 + 服务端 `baseSeq` CAS**——整批原子接受，因此不会留洞；
`uk_run_seq` 是最后一道闸。这个选择是对的，下面只补它没写的那半个问题：

1. **响应丢失 → 重发**：`baseSeq=40,n=5` 已落库、响应丢了；客户端重发同一批，`baseSeq(40) != lastSeq(45)`，
   服务端只能回 `AGENT_SEQ_CONFLICT`。若客户端「重读尾事件、重编号、重试」（doc §4.4 的指示），
   它会把这 5 条**再写一遍**（新 seq）→ 事件重复、UI 出现重复文本。
   **必须**让冲突响应可判定：带 `lastSeq` + 用 `clientEventIds` 查
   `SELECT COUNT(*) FROM agent_run_event WHERE run_id=? AND seq>40 AND seq<=45 AND idempotency_key IN (…)`，
   命中 n 条则回 `replayed:true`（幂等成功），否则才是真冲突、才允许重编号。
2. **终态只能一条**：客户端可以写 `run.completed`，但同一批里它必须是**最后一条**，且服务端要
   拒绝「终态之后的任何批」。否则两个 host 各自写 `completed` 和 `failed` 时状态机会打架
   （终态吸收 I3 靠 `agent_run.status` 条件更新落实，不靠客户端自觉）。
3. **gap 语义必须放宽（既有缺陷，会被宿主放大）**：`replayDurable` 遇到不连续直接关流
   （`W/RunStreamer.java:266-271`），而 `agent_run_event` 只保留 2000 条
   （`docs/AGENT_STATE_PERSISTENCE.md:25`）。retention 一裁剪，任何客户端 attach 都会断流且没有恢复路径。
   应改为「跳到 gap 之后继续 + 补一条 `stream.gap{fromSeq,toSeq}` 控制帧」，
   让客户端知道「这段需要从 checkpoint 重建」。这是**独立于本次重构的必修项**。
4. **服务端遗留的 `seqCounters` 必须下线**：`DefaultRunEventLog` 用进程内 `AtomicLong` 发号
   （`EV/DefaultRunEventLog.java:45,77`），兼容期它与客户端编号会各发一套号。
   改为「以 DB `last_seq` 为准」，并把发号权彻底交给 `POST /runs/{id}/events` 的 CAS。

#### (2) checkpoint / 规范日志 / session task 的三写一致性

问题：一次 run 终态要写三处（checkpoint、`model_messages_json`+`messages_json`、
`agent_session_task`），客户端崩溃可能只写了其中一两处；今天的幂等靠
`source_run_id + as_of_seq >= run.lastSeq`（`S/SessionTranscriptProjector.java:1095-1100`）与
`inputMessageCount-1` 插入位置，而 `as_of_seq` 在客户端宿主下由客户端 seq 决定。

**✅ 决策（doc §4.6）**：终态顺序 = `append terminal` → `put checkpoint(seq=terminalSeq)` → `POST /finalize`，
且 finalize「必须幂等、不写 run 状态、只消费已经终结这个事实」。

补：这句话要落地，需要三件事：

1. **finalize 的幂等键**：不能靠 `as_of_seq >= run.lastSeq`（客户端 seq 已被 run 接受，但
   `lastSeq` 与投影内容不再一一对应，比如合并批）。用
   `agent_run_terminal(run_id UNIQUE, status, last_seq, digest)`，
   finalize 先 `INSERT … ON DUPLICATE KEY UPDATE id=id`，`affectedRows=1` 才执行投影。
2. **投影来源必须是 checkpoint，不是客户端上传的 messages**：`onRunTerminal` 今天从
   `checkpointStore.load(runId)` 取 `messages[inputMessageCount..]`（`:231-263`），
   这个约定在客户端宿主下**保持不变**——`finalize` 只传 `{runId, baseSeq}`，
   服务端自己 load checkpoint。客户端能改的只有 checkpoint 内容，改不了投影算法。
3. **transcript / session task 在同一次投影里写**：`onRunTerminal` 已经在一个 CAS 里写
   `messages_json`+`model_messages_json`；`agent_session_task` 目前是 `update_todos` 执行时写
   （`TK/SessionTaskRecorder.java`），客户端宿主下 `update_todos` 在客户端执行 →
   它必须变成 `POST /runs/{id}/todos`（或随 finalize 一起提交 `todos` 快照），
   否则「用户中途离开会话找不回任务」的老问题会回来。**这是 doc 没列的一条新端点。**
   `agent_session_task` 的写入是「全体快照替换」（`TK/SessionTaskStore.java:52-70`），
   天然幂等，不需要 CAS。

#### (3) 租约过期 vs 长工具调用（双跑窗口）

问题：浏览器后台节流 → 心跳稀疏 → 租约过期 → 另一设备 claim → **两边都执行同一个副作用**。
这是唯一会造成真实数据损坏的一类并发。

方案（四道，必须全上）：

1. **写即续租**：任何 `events` / `checkpoint` / `tool-calls` 写都更新 `last_heartbeat_at` 与
   `expires_at`（§6.2）。
2. **claim 冷却期**：抢「刚过期」的租约要额外等 `cooldownMs`（≥ 时钟偏移），把「旧客户端还活着」
   与「旧客户端已死」区分开（`HOST/lease.ts:21`）。
3. **fencing token 严格相等**（不是 `>=`）：旧客户端的任何写都被拒
   （`HOST/lease.ts:66-83` 的 `fenceIsValid` / `fenceMatches`），且它收到 `LEASE_LOST`
   **必须停止写**（`mustStopWriting`，`:90-94`）。
4. **副作用账本做最后一道**：`agent_tool_call.started` 已经是「副作用前写意图」；
   `unsafe` 工具在 `started` 状态下，**任何**新 owner 都必须走用户确认
   （现状是 fail-closed `TOOL_EXECUTION_UNCERTAIN`，`docs/AGENT_STATE_PERSISTENCE.md:296-300`）。
   注意 `started/completed` 必须带 **fence**，否则新 owner 会读到旧 owner 的 `started` 却以为是自己的。

### 6.8 表变更 DDL 草案

> 约定与仓库一致：无外键、epoch millis（BIGINT）、`(tenant_id,user_id)` 归属校验、utf8mb4。
>
> **与决策文档 §5.1 的关系**：`agent_host_lease` / `agent_run_envelope` / `agent_run_input` /
> `ALTER agent_run` 四块**已由 doc 给出**，下面原样收录（标 ✅），并补三块 doc 未列但我们盘点后
> 认为必需的：`agent_client`（在线表）、`agent_run_event` 的来源/幂等列、
> `agent_run_terminal`（finalize 幂等键）。`agent_tool_call` 的 fence 问题见 §6.7-3 第 4 条。

```sql
-- ================= doc §5.1（✅ 已定，原样收录） =================

-- 通用租约（run / goal / team / team_run 共用一张，resource_kind 区分）
CREATE TABLE `agent_host_lease` (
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

-- 创建时冻结的 run 输入（envelope 体积见 doc §10-6，可能需要压缩）
CREATE TABLE `agent_run_envelope` (
  run_id        VARCHAR(64)  NOT NULL,
  envelope_json LONGTEXT     NOT NULL,
  create_time   BIGINT       NOT NULL,
  PRIMARY KEY (run_id)
);

-- 外部输入收件箱（用户消息 / 工具结果 / 计划决策 / 预算决策）
CREATE TABLE `agent_run_input` (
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

ALTER TABLE agent_run
  ADD COLUMN host VARCHAR(16) NOT NULL DEFAULT 'server',
  ADD COLUMN host_id VARCHAR(128) DEFAULT NULL,
  ADD COLUMN fencing_token BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN lease_expires_at BIGINT DEFAULT NULL,
  ADD COLUMN heartbeat_at BIGINT DEFAULT NULL;

-- ================= 补：doc 未列、盘点后认为必需的 =================

-- ---------------------------------------------------------------
-- A) 客户端在线表（心跳/能力/平台）——"哪些客户端现在能跑"
--    用途：host=client 目标挑选宿主、UI 显示"桌面端正在执行（可接管）"、
--    以及 claim 时校验 availableTools 与该 run 的 envelope 是否匹配。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_client` (
    `id`               BIGINT       NOT NULL AUTO_INCREMENT,
    `client_id`        VARCHAR(128) NOT NULL COMMENT '安装级 id（桌面=机器/安装 id；web=origin 级 id）',
    `tenant_id`        BIGINT       NOT NULL,
    `user_id`          BIGINT       NOT NULL,
    `platform`         VARCHAR(16)  NOT NULL DEFAULT 'web' COMMENT 'web|desktop|mobile',
    `device_label`     VARCHAR(128) DEFAULT NULL COMMENT '人可读设备名（可选）',
    `app_version`      VARCHAR(32)  DEFAULT NULL,
    `protocol_version` INT          NOT NULL DEFAULT 1,
    `capabilities_json` TEXT        COMMENT '工具名列表 + backgroundScheduling + vision（非敏感）',
    `status`           VARCHAR(16)  NOT NULL DEFAULT 'online' COMMENT 'online|draining|offline',
    `last_seen_at`     BIGINT       NOT NULL,
    `lease_ttl_ms`     INT          NOT NULL DEFAULT 30000,
    `create_time`      BIGINT       NOT NULL,
    `update_time`      BIGINT       NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_client_owner` (`tenant_id`, `user_id`, `client_id`),
    KEY `idx_online` (`tenant_id`, `user_id`, `status`, `last_seen_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='在线客户端登记（心跳驱动；用于 host=client 目标挑选宿主）';

-- ---------------------------------------------------------------
-- B) run 事件：来源 + 幂等（配合客户端编号，见 §6.3）
-- ---------------------------------------------------------------
ALTER TABLE `agent_run_event`
    ADD COLUMN `origin`          VARCHAR(16)  NOT NULL DEFAULT 'server' COMMENT 'server|client',
    ADD COLUMN `client_id`       VARCHAR(128) DEFAULT NULL,
    ADD COLUMN `idempotency_key` VARCHAR(160) DEFAULT NULL COMMENT '客户端批次/单事件幂等键',
    ADD UNIQUE KEY `uk_run_idem` (`run_id`, `idempotency_key`);   -- MySQL 允许多个 NULL

-- ---------------------------------------------------------------
-- C) run 终态结算（finalize 的幂等键，替代 as_of_seq 单调性，见 §6.7-2）
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `agent_run_terminal` (
    `id`            BIGINT      NOT NULL AUTO_INCREMENT,
    `run_id`        VARCHAR(64) NOT NULL,
    `tenant_id`     BIGINT      NOT NULL,
    `user_id`       BIGINT      NOT NULL,
    `status`        VARCHAR(24) NOT NULL COMMENT 'COMPLETED|FAILED|CANCELLED',
    `finish_reason` VARCHAR(64) DEFAULT NULL,
    `last_seq`      BIGINT      NOT NULL,
    `digest`        CHAR(64)    DEFAULT NULL COMMENT '终态候选内容的 sha256，幂等比对',
    `origin`        VARCHAR(16) NOT NULL DEFAULT 'client',
    `create_time`   BIGINT      NOT NULL,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='run 终态结算（唯一键保证 finalize 只投影一次）';

> 实际实现以代码/迁移为准：V61 另加 `projected`（新行 0，投影或确认无目标后置 1），
> repair 会继续选中 `projected = 0` 或缺失的 terminal 行。

-- ---------------------------------------------------------------
-- D) 目标/团队：只在"不建通用租约"时才需要
--    doc 用 agent_host_lease(kind=goal|team)，所以这两组列是可选项：
--    host_client_id/claim_expires_at 仅在你坚持"每行自带租约"时加。
-- ---------------------------------------------------------------
ALTER TABLE `agent_goal`
    ADD COLUMN `required_capabilities_json` TEXT COMMENT '要求的工具名/能力标签（认领前校验）';
-- 可选（与 agent_host_lease 二选一，不要两套并存）：
--   ADD COLUMN host_client_id VARCHAR(128) DEFAULT NULL,
--   ADD COLUMN claim_expires_at BIGINT DEFAULT NULL;

ALTER TABLE `agent_team`
    ADD COLUMN `dispatched_by` VARCHAR(128) DEFAULT NULL COMMENT '最近一次 tick 的 host_id',
    ADD COLUMN `last_tick_at`  BIGINT       DEFAULT NULL;
```

**为什么租约用通用表而不是给 `agent_run` 加独立列**：doc §5.1 已决定「run / goal / team / team_run 共用」。
补充理由：`agent_run` 在 loop 热路径上被频繁 `UPDATE`（`last_seq`/状态/tokens），
把租约语义塞进去会让每次写都带 fence 检查；单表还能独立做过期清扫（`idx_expiry`）和审计。
注意 doc 同时给了 `ALTER agent_run ADD host/host_id/fencing_token/lease_expires_at/heartbeat_at`——
**这两处是重复的**：如果 `agent_host_lease` 是权威，`agent_run` 上的 `fencing_token/lease_expires_at`
只是**冗余快照**（便于 `GET /runs` 一次查完、不用 join）。要么接受冗余并由写入方保持一致，
要么只留 `agent_run.host`（区分双栈）而把租约全放 `agent_host_lease`。**建议后者**，理由：
冗余字段迟早不一致，而 `host` 只写一次、永不更新，不会漂移。

### 6.9 端点清单（完整，含建议）

> 「doc 已列」= 决策文档 §4.1/§4.4/§4.6/§4.9 或 `AGENT_HOST_APIS` 里已有，只是服务端未实现。
> 优先级按「不加就无法启动客户端 loop」排，而不是按工作量。

| # | 方法 | 路径 | 请求/响应 | 幂等/并发方案 | 优先级 |
|---|---|---|---|---|---|
| 1 | POST | `/runs/{runId}/claim` | `AgentRunClaimRequest` / `AgentRunClaimResult`（doc 已列） | `agent_host_lease` 条件 UPDATE + PK INSERT 兜底；`fencing_token+1`；冷却期；同事务读 envelope/checkpoint/inputs | **P1 必须** |
| 2 | POST | `/runs/{runId}/heartbeat` | `AgentFence` / `AgentRunLease` + 控制面（doc 已列） | `WHERE host_id=… AND fencing_token=… AND expires_at>now`；0 行→`AGENT_LEASE_LOST`；顺带 upsert `agent_client` | **P1 必须** |
| 3 | POST | `/runs/{runId}/events` | `AgentEventAppendRequest` / `AgentEventAppendResult`（doc 已列） | 客户端编号 + `UPDATE agent_run SET last_seq=baseSeq+n WHERE last_seq=baseSeq`；`uk_run_seq` + `clientEventIds` 去重 | **P1 必须** |
| 4 | PUT | `/runs/{runId}/checkpoint` | `{seq,state,schemaVersion}` / `{seq}`（doc 已列） | `WHERE run_id=? AND seq<=#{seq}`；同 seq 重写幂等 | **P1 必须** |
| 5 | POST | `/runs/{runId}/finalize` | `{baseSeq}` / `{projected:boolean}`（doc 已列） | `agent_run_terminal.uk_run` + `INSERT … ON DUPLICATE KEY` 只投影一次 | **P1 必须**（否则 transcript 不更新） |
| 6 | POST | `/runs/{runId}/release` | `AgentFence` + `reason`（doc 已列） | 幂等（已释放即成功）；`releaseDispatch` 同风格 | **P1 必须** |
| 7 | POST | `/goals/{goalId}/claim` + `GET /goals/due` | `{hostId, availableTools}` / `GoalView`（doc 已列） | 复用 `claimDue`（`active→dispatching`）+ `markRunning`；租约 `kind=goal` | **P4 必须** |
| 8 | POST | `/teams/{teamId}/claim` + `GET /teams/{id}/due` | `{hostId}` / `TeamView` + 新 run 列表（doc 已列） | 复用 `claimDispatch`/`releaseDispatch`（`AgentTeamMapper:36-42`）；租约 `kind=team` | **P4 必须** |
| 9 | POST | `/runs/{runId}/inputs` 与 `/inputs/ack` | `AgentRunInputRecord` / fence+ids（doc 已列） | `uk_run_idem` 去重；ack 必须在事件落库之后 | P3（收敛 6 条通道） |
| 10 | POST | `/llm/stream` | `LlmStreamRequest` / SSE `LlmStreamEvent`（doc 已列） | 无状态；`requestId` 幂等；并发闸 + 用量记账 | **P1 必须**（D1 的另一半） |
| 11 | GET | `/runs/{runId}/state` | — / `AgentRunStateSnapshot`（doc 已列） | 纯读；run+checkpoint+inputs+lease 一次聚合 | P1 便利 |
| 12 | POST | `/runs/{runId}/todos` | `{runId, items[]}` / ok | 全体快照替换，天然幂等（`SessionTaskStore.replaceSnapshot`） | **P2 必须**（doc 未列，见 §6.7-2） |
| 13 | DELETE | `/leases?hostId=&expired=1` | — / `{reclaimed}` | 只回收本机过期租约（doc §4.9-3） | P2 |

> `GET /runs/active` 不要新增：与 `GET /runs/{runId}` 路由冲突，继续用第 19 条的 `GET /runs`
> （`AgentRunDiscoveryController`，已实现、已被前端调用；doc §5.1 也没列它）。

### 6.10 对**现有**端点的修改（不是新增，但同样是必须做的）

| 现有端点 | 现在 | 客户端宿主下必须改成 | 依据 |
|---|---|---|---|
| `POST /runs` | 创建**并启动** loop（`supervisor.create` 直接 `startLoop`，`SV/DefaultRunSupervisor.java:236`） | **只建档**：配额裁决 → 从会话投影历史 → 冻结 `agent_run_envelope` → 返回 `QUEUED` 的 runId；`clientRequestId` 必填且幂等 | doc §3.4-1/§4.1 |
| `GET /runs/{runId}/events`（SSE） | 跟随**本实例**的 loop；跨实例靠 durable 高水位轮询（`W/RunStreamer.java:151-177`） | 语义不变（它读的就是 durable 日志），但必须①回放客户端写入的事件（已满足：同一张表）；②gap 语义放宽（§6.7-1） | doc §4.4 |
| `POST /runs/{runId}/resume` | 把 tool results / plan decision 塞进 `ResumeGate` | 被 `agent_run_input` + 事件写替代；**兼容期保留**给 `host=server`。之后新客户端不应再用它（doc §4.5 明确它在"200 接受却丢 payload"上是坏的） | doc §4.5 |
| `POST /runs/{runId}/messages`（steer） | 直接写运行中 loop 的队列 | 退化为「写一条 `user_message` input」；`accepted` 语义变成「input 已落库」而不是「loop 已采纳」 | doc §4.5 |
| `DELETE /threads/{threadId}/active-run` | 取消会话的 run | **保留**：用户取消是权威操作，不需要 fence（它不该被租约阻塞）；但要同时写 `agent_run_input`/cancel flag 让宿主看到 | doc §4.9 |
| `GET /runs`（discovery） | 返回 `ActiveRunView{runId,conversationId,status,suspendReason,lastSeq,updatedAt}` | 加 `host`、`ownedByMe`（`lease.host_id == 本机`）、`leaseExpiresAt`，否则 UI 无法区分「我在跑」与「别的设备在跑」 | doc §4.3 |
| 服务端 `reconcile()` | 把租约过期的 run 从 checkpoint 重建（`SV/DefaultRunSupervisor.java:732-766`） | **必须按 `host` 过滤**：`host=client` 的 run 只回收过期租约，**绝不重建**（I6），否则客户端写入的终态会被服务端再次"复活" | doc §3.3 I6 / §8-1 |
| `POST /sessions/{id}/import` | 一次性迁移 localStorage 历史 | 迁移完成后可下线（客户端不再持历史）；在此之前保留 | doc §4.6 |

> 这一节是本次盘点里最容易被漏掉的部分：**新增端点只是"加接口"，修改语义才是"换执行权"**。
> 尤其 `reconcile` 的 host 过滤，漏掉会让「客户端已经写 completed 的 run 被服务端重建并再跑一遍」——
> 这是双权威（doc §8-1）最典型的翻车方式。

---

## 7. 多客户端 / 多标签页：怎么防止同一 run 被两个客户端跑

### 7.1 现有机制的能力边界

| 层 | 机制 | 覆盖范围 | 结论 |
|---|---|---|---|
| 同一浏览器多标签 | Web Locks `navigator.locks.request(key,{ifAvailable:true})` + localStorage 心跳兜底（`packages/core/src/ai/agent/browser-persistence.ts:230-307`） | **仅同一 origin 的同一浏览器** | 只是「省流/体验」，**不能**作为正确性保证 |
| 同一 JVM | 64 条带条带锁（`S/SessionTranscriptProjector.java:99-108`）、`handles` Map、`RunLease`（Redis SET NX EX，`SV/RunLease.java:30-39`） | 单集群内 | 服务端 loop 用；客户端宿主下无意义 |
| 跨设备 / 跨浏览器 | **不存在** | — | 必须新增服务端租约 |

关键事实：`RunLock` 在 Web Locks 抛错时**故意不回退**到 localStorage（`browser-persistence.ts:276-279`
注释：绝不混用两套后端），也就是说「Web Locks 不可用」时它直接返回 `null` → 不抢。
这在单机是安全默认，但跨设备完全无效：**另一台设备的 localStorage/Web Locks 是另一个宇宙。**

### 7.2 最小可行方案（MVP，按实现顺序）

1. **服务端租约是唯一权威**（`agent_host_lease`，`resource_kind='run'`；doc §5.1，§6.8）。
   抢租 = `INSERT … ON DUPLICATE KEY UPDATE` 或
   `UPDATE … WHERE (resource_kind,resource_id)=? AND expires_at < now - cooldown`；
   抢到即 `fencing_token += 1`（旧值从 `SELECT` 或 `LAST_INSERT_ID` 得到）。
   **不需要额外 lease token**：`hostId + fencingToken` 已是完整凭证，
   再加一个 raw token 只是把 fence 的校验点复制一份（doc 也没加，别自己加）。
2. **所有写都带 fence**：`{runId, hostId, fencingToken}`；服务端校验
   `host_id == hostId && fencing_token == 当前值 && expires_at > now`，
   否则 `AGENT_LEASE_LOST`（409，可重试但必须重新 claim）。
3. **写即续租**：events/checkpoint/tool-calls 写顺带更新 `expires_at`；心跳只负责「空闲时保活」。
   TTL 30s、心跳 10s、冷却 2s（与 `HOST/lease.ts:21-27` 的默认值一致）。
4. **终态吸收**：`COMPLETED/FAILED/CANCELLED` 之后拒绝一切写（`AGENT_RUN_TERMINAL`），
   包含心跳与 checkpoint——否则「已完成的 run 被复活」是最难查的状态污染。
5. **同一浏览器仍然用 Web Locks**，但定位改为「**减少无谓 claim 的本地优化**」（doc §4.3 已定）：
   抢不到 Web Lock 时**不要直接放弃**——先去服务端 `claim`（如果本机确实没有别的标签在跑，
   服务端会让它赢）。今天的 `RunLock` 在 Web Locks 抛错时直接返回 `null`
   （`browser-persistence.ts:276-279`），这个 fail-closed 必须改成 fail-open 到服务端，
   否则「只有一个浏览器、Web Locks 恰好不可用」就永远跑不起来。
6. **切设备/接管**：提供**显式**接管按钮（`claim?force=true`），需要用户确认，写
   `agent_host_lease` + 一条 `run.handoff` 事件（进事件日志，可审计）。
   自动接管**只允许**对「租约已过期」的 run，绝不允许抢活租约。
7. **观测**：`agent_client` 表 + `last_seen_at` 让「哪台设备在跑」可见；
   `GET /runs/{id}/state` 返回 `lease`（含 `hostId/expiresAt/fencingToken`），
   UI 显示「此对话正在桌面端执行（可接管）」。

### 7.3 仍然存在的残余风险（要写进验收）

| 风险 | 后果 | 缓解 |
|---|---|---|
| 客户端在 `started` 之后、副作用之前崩溃，租约过期，新 owner 重放 | **重复副作用** | `agent_tool_call` + `sideEffect` 声明 + `unsafe` 必须用户确认（已有 fail-closed，缺「确认后重试」出口） |
| 客户端在写完 provider 响应后、写事件前崩溃 | 重放会**重复计费** | `/llm/stream` 的 `requestId` 幂等（协议已留字段，`HOST/llm.ts:53-57`） |
| 两台设备的时钟偏差 | 误判租约过期 | 所有过期判断用**服务端** `now`；客户端只用 `expiresAt` 做本地预估（`HOST/lease.ts:57-69` 注释已强调） |
| 后台标签页 timer 节流 | 心跳断 → 误抢 | 「写即续租」+ 冷却期；桌面端后台窗口不受节流影响 |
| `agent_run_event` 只保留 2000 条 | 回放 gap → 关流 | 改 `replayDurable` 的 gap 语义（§6.7-1）；或把 retention 提到「到 run 终态 + 7 天」 |

---

## 8. 缺口清单（按「搬到客户端会被卡住」排序）

> 「doc」= 决策文档 `AGENT_CLIENT_HOSTED.md` 是否已给出方案。**方案有 ≠ 代码有**：
> 第 1–8 条目前全部是「doc 已定、服务端零实现」。

| # | 缺口 | 现状证据 | doc 有方案？ | 影响 |
|---|---|---|---|---|
| 1 | 无 run 租约 / 无 fence | `agent_run` 无租约列；`core/web` 无 claim/heartbeat | ✅ §4.3/§5.1 | 跨设备双跑，无法上线 |
| 2 | 无客户端事件写入口 | `agent_run_event` 只有服务端 append（`EV/DefaultRunEventLog.java:74-125`） | ✅ §4.4 | 客户端 loop 的事件无处可写 |
| 3 | seq 由进程内 AtomicLong 分配 | `EV/DefaultRunEventLog.java:45,77` | ✅ §4.4（客户端编号） | 兼容期会各发一套号，必须下线旧计数器 |
| 4 | checkpoint 无 CAS | `MIG/V7__agentcore.sql:55-63` | ✅ §4.6（`(runId,seq)` 幂等） | 迟到快照静默回退；需补 `seq<=` 谓词 |
| 5 | 回放遇 gap 直接关流 | `W/RunStreamer.java:266-271` | ❌ | retention 裁剪即断流，无恢复路径 |
| 6 | `host=client` 被硬拒 | `G/GoalService.java:785-792` | ✅ §4.9 | 目标不能用客户端工具 |
| 7 | 团队调度是服务端 `@Scheduled` | `T/TeamDispatcher.java:46` | ✅ §4.9 | 客户端宿主下无人驱动 |
| 8 | 无 LLM 代理端点 | `LlmGateway` 仅内部调用，`core/web` 无 `/llm/**` | ✅ §4.7 | 「后端只留 LLM 代理」缺实现 |
| 9 | `update_todos` 索引写在服务端工具里 | `TK/SessionTaskRecorder.java:39-56` | ❌ | 客户端执行 `update_todos` 后任务索引不再更新 |
| 10 | 表单/审批的客户端 UI 未接线 | `docs/AGENT_STATE_PERSISTENCE.md:431-438` | 部分（§4.5 inputs） | 表在、页面没读，换设备看不到 |
| 11 | `as_of_seq` 作为终态幂等判据 | `S/SessionTranscriptProjector.java:1095-1100` | 部分（finalize 未定幂等键） | 客户端宿主下不单调，需 `agent_run_terminal` |
| 12 | `recoverStaleDispatch` 按 `update_time` 全表回收 | `mapper/AgentGoalMapper.java:165-167` | ❌ | 会把「客户端正持租约但未建 run」的目标抢走 |

---

## 附录 A：`agent_*` 表清单（28 张在用 + 4 张 legacy，含索引要点）

| 表 | 迁移 | 关键列 | 索引/唯一键 |
|---|---|---|---|
| `agent_run` | V7 | `run_id, conversation_id, parent_run_id, user_id, tenant_id, model, mode, space_id, page_id, status, finish_reason, suspend_reason, error_code, error_message, last_seq, prompt_tokens, completion_tokens, cached_prompt_tokens(V8), create_time, update_time, projection_attempts/next_attempt_at/last_error(V59), history_insert_index(V60), history_anchor(V62)` | `uk_run_id`、`idx_conversation_id`、`idx_parent_run_id`、`idx_user_id`、`idx_status_update` |
| `agent_run_event` | V7 | `run_id, seq, event_type, payload` | `uk_run_seq(run_id,seq)`、`idx_run_id` |
| `agent_run_checkpoint` | V7 | `run_id, seq, state_json` | `uk_run_id` |
| `agent_thread` | V7 | `thread_id, user_id, tenant_id, title, summary, active_run_id` | `uk_thread_id`、`idx_user_id` |
| `agent_long_memory` | V7 | `memory_id, scope, user_id, tenant_id, space_id, page_id, type, content, importance, tags, embedding_ref, last_access_time` | `uk_memory_id`、`idx_scope`、`idx_scope_time` |
| `agent_chat_session` | V26–V29,V45,V46,V49 | `session_id, tenant_id, user_id, title, target_page_json, bound_page_json, messages_json, model_messages_json, message_count, schema_version, source_run_id, as_of_seq, version, group_id, archived_at, tasks_indexed, create_time, update_time` | `uk_chat_session_owner_session(tenant_id,user_id,session_id)`、`idx_chat_session_owner_updated`、`idx_chat_session_owner_created`、`idx_chat_session_owner_group`、`idx_chat_session_owner_archived`、`idx_chat_session_tasks_backfill` |
| `agent_session_group` | V46 | `tenant_id, user_id, group_id, name, sort_index` | `uk_session_group_owner_group`、`idx_session_group_owner_order` |
| `agent_session_task` | V44 | `tenant_id, user_id, session_id, item_id, title, status, sort_index, run_id` | `uk_session_task_item(tenant,user,session,item)`、`idx_session_task_open` |
| `agent_saved_skill` | V21 | `skill_id, tenant_id, user_id, name, description, trigger_text, example_intents_json, tags_json, system_prompt_fragment, required/optional_tool_names_json, source_conversation_id, source_run_id, source_fingerprint, enabled, version, use_count, last_used_time` | `uk_saved_skill_id`、`uk_saved_skill_owner_fingerprint`、3 个 owner 索引 |
| `agent_saved_skill_owner_lock` | V21 | `tenant_id, user_id` | PK `(tenant_id,user_id)` |
| `agent_user_profile` | V39 | `trait_id, tenant_id, user_id, dimension, trait_value, confidence, source, status, locked, evidence_count, first_seen, last_seen, expires_at` | `uk_profile_owner_dim_value`、`idx_profile_owner_status`、`idx_profile_expiry` |
| `agent_user_profile_evidence` | V39 | `trait_id, session_id, run_id, excerpt, observed_at` | `idx_evidence_trait`、`idx_evidence_created` |
| `agent_profile_extraction` | V39 | `tenant_id, user_id, session_id, extracted_message_count, last_run_id, model, status` | `uk_profile_extract_session` |
| `agent_user_profile_consent` | V39 | `tenant_id, user_id, enabled, agreed_at` | `uk_profile_consent_owner` |
| `agent_tool_call` | V48 | `call_id, run_id, conversation_id, tool_name, args_hash, args_json, status, approval_json, approval_expires_at, approval_note, result_json, result_truncated, error, idempotency_key, attempt, started_at, finished_at` | `uk_run_call(run_id,call_id)`、`uk_idem`、`idx_run_status`、`idx_owner_status` |
| `agent_form_request` | V48 | `form_id, conversation_id, run_id, call_id, title, schema_json, status, values_json, rows_json, cancel_reason, answered_at, delivered_at, expires_at` | `uk_form_id`、`idx_pending`、`idx_owner_status` |
| `agent_bg_task` | V47 | `task_id, client_task_id, client_id, conversation_id, run_id, plugin_key, tool_name, kind, title, mode, state, progress_json, result_json, meta_json, checkpoint_json, resumable, resume_policy, attempt, heartbeat_ms, lease_token_hash, lease_expires_at, last_heartbeat_at, cancel_requested, cancel_deadline, consumed_at, log_seq, log_first_seq` | `uk_task_id`、`uk_client_task(tenant,user,client_task_id)`、`idx_owner_state`、`idx_conversation`、`idx_client`、`idx_lease` |
| `agent_bg_task_log` | V47 | `task_id, seq, batch_id, batch_seq, kind, level, message, at` | `uk_task_seq`、`uk_batch_seq(task,batch,batch_seq)`、`idx_task_seq` |
| `agent_bg_task_watch` | V47 | `watch_id, task_id, conversation_id, policy_json, state, notes, last_seq, last_note_at, expires_at` | `uk_watch_id`、`uk_task_conversation`、`idx_active`、`idx_owner` |
| `agent_bg_task_note` | V47 | `note_id, task_id, watch_id, conversation_id, kind, seq_from, seq_to, payload_json, dedupe_key, delivered_at, attempts` | `uk_note_id`、`uk_dedupe`、`idx_pending` |
| `agent_goal` | V50 | 见 §4.1 | `uk_goal_id`、`idx_due`、`idx_status`、`idx_owner` |
| `agent_goal_event` | V50 | 见 §4.1 | `uk_goal_dedupe(goal_id,dedupe_key)`、`idx_due`、`idx_goal`、`idx_run` |
| `agent_goal_run` | V50 | 见 §4.1 | `uk_goal_run(goal_id,run_id)`、`idx_run`、`idx_goal` |
| `agent_team` / `agent_team_member` / `agent_team_event` / `agent_team_connector` / `agent_team_run` | V51 | 见 §3.1 | 见 §3.1 |

（不计入上表的 legacy：`agent_definition`(V2)、`agent_task`(V4,V5,V6)、`agent_task_event`(V7)、
`agent_memory`(V7) —— 代码已不再使用，表保留备查。`agent_model_price`(V29) 属管理端计费。）

## 附录 B：端点统计与归属

| Controller | 端点数 | 前缀 |
|---|---|---|
| `ChatSessionController` | 6 | `/api/agent/v1/sessions` |
| `SessionGroupController` | 3 | `/api/agent/v1/session-groups` |
| `EditorAgentController` | 9 | `/api/agent/v1`（runs/threads/memory） |
| `AgentRunDiscoveryController` | 1 | `/api/agent/v1/runs` |
| `AgentToolCallController` | 7 | `/api/agent/v1/runs/{runId}/tool-calls` |
| `AgentFormController` | 6 | `/api/agent/v1/forms` |
| `SessionTaskController` | 1 | `/api/agent/v1/session-tasks` |
| `SavedSkillController` | 5 | `/api/agent/v1/saved-skills` |
| `UserProfileController` | 8 | `/api/agent/v1/profile` |
| `TeamController` | 10 | `/api/agent/v1/teams` |
| `GoalController` | 9 | `/api/agent/v1/goals` |
| `BgTaskController` | 10 | `/api/agent/v1/bg-tasks` |
| `AgentUsageController` | 2 | `/api/agent/v1/usage` |
| `ModelController` | 3 | `/api/v1` |
| **合计** | **84** | — |
| `AdminAiUsageController`（附录，不计入） | 10 | `/admin/ai` |
