# Java AgentCore run 循环 → TypeScript 客户端 移植规格

> **2026-12 本地优先改造后**：团队工具（team_spawn/publish/inbox）改由客户端 `LocalAgentTeams` 处理；服务端 TeamService / TeamScheduler / TeamController 与 `/teams/tools` 已移除。服务端 `ThreadSummarizer` / `ProfileExtractionService` / `ProfileExtractor` 也已删除；桌面端会话摘要与画像抽取改由本地 LLM 完成。本文中的服务端语义仅作历史设计参考。

只读研究笔记。全部结论来自源码阅读，附 `file:line`。标注「未确认」的条目表示代码里没有直接证据。

基准路径（下文简写）：

- `L` = `backend/knowledgecloud/knowledge-service/knowledge-agent-skills/src/main/java/com/knowledge/agent/core/loop/AgentLoop.java`
- `S` = `.../core/supervisor/DefaultRunSupervisor.java`
- `E` = `.../core/event/DefaultRunEventLog.java`
- `RS` = `.../core/web/RunStreamer.java`
- `S7` = `backend/knowledgecloud/script/migration/V7__agentcore.sql`
- `S48` = `backend/knowledgecloud/script/migration/V48__agent_state_actions.sql`
- `P` = `.../core/config/AgentCoreProperties.java`
- 客户端现状：`packages/common/src/ai/agent/`（已存在 SSE/工具执行/SDK 骨架）

---

## 0. 一句话结构

`supervisor`（生命周期权威：create / resume / cancel / reconcile / lease / quota） + `AgentLoop`（每 run 一个线程的同步驱动） + `RunEventLog`（先落盘再 fan-out 的 append-only 日志） + `CheckpointStore`（每步快照，崩溃重建的唯一依据） + `ResumeGate`（阻塞队列，把 resume/cancel 送进被挂起的 loop）。

`L:46-71` 的类注释是这个模型的权威描述：「循环是刻意阻塞的：一个 loop = 一个 executor 线程。崩溃恢复精确重建该状态，最多重跑在飞的那一步（已发出的 event 被客户端的 afterSeq 跳过）。」

---

## 1. run 状态机

### 1.1 状态全集

`RunStatus`（`core/run/RunStatus.java:12-29`）：

| 状态 | isTerminal | 语义 | 写入点 |
|---|---|---|---|
| `QUEUED` | false | 刚创建，loop 还没开始 | `AgentRun.create` (`AgentRun.java:95`)、`AgentRun.status` 默认值 (`:46`) |
| `RUNNING` | false | 正在推理/执行工具 | `L:677`（每轮迭代顶部）、`L:1815`、`L:1935`、`L:2329`、`L:2601` |
| `WAITING_TOOLS` | false | 等前端工具结果 | 只在 `L:1699`（`pauseForPendingTools`） |
| `SUSPENDED` | false | 挂起，`suspendReason` 区分原因 | `L:1845`、`L:2298`、`L:2562`、`L:2618` |
| `COMPLETED` | true | 正常终态 | `L:2636` |
| `FAILED` | true | 失败终态 | `L:2651`、`S:886` |
| `CANCELLED` | true | 取消终态 | `S:616`、`S:674` |

`isActive() = !isTerminal()`（`RunStatus.java:26-28`），SQL 侧等价于 `status IN ('QUEUED','RUNNING','WAITING_TOOLS','SUSPENDED')`（`core/mapper/AgentRunMapper.java:79`）。

### 1.2 `suspendReason` 取值

| 值 | 产生处 | 说明 |
|---|---|---|
| `plan_approval` | `L:2563` | 等 `present_plan` 审批 |
| `budget` | `L:2619` | 步数预算耗尽，等 `continue` |
| `children` | `L:2299`（常量 `L:210`） | 显式 `wait_for_children`，或本轮写完但子 agent 未交付 |
| `client_detached` | `L:1846` | 前端工具窗口到期无人应答；**这是唯一一个不带 resume 也能长期存在的挂起**（见 §5.7） |

注意：`suspendForDetachedClient` 把 status 置 `SUSPENDED` + reason `client_detached`，但发出去的事件 reason 仍是 `waiting_tools`（`L:1848`），让客户端 reducer 重建 pending 卡片。

### 1.3 合法迁移表

| # | From | To | 触发者 | 位置 |
|---|---|---|---|---|
| 1 | （无） | `QUEUED` | `supervisor.create` / `createChild` | `S:192`、`S:283` |
| 2 | `QUEUED` | `RUNNING` | loop 首次迭代 | `L:677` |
| 3 | `RUNNING` | `RUNNING` | 每轮迭代顶部（幂等重写 + `persist()`） | `L:677-679` |
| 4 | `RUNNING` | `WAITING_TOOLS` | 本批有前端工具调用 | `L:1699` |
| 5 | `WAITING_TOOLS` | `RUNNING` | 所有 pending 都被应用 | `L:1814-1817` |
| 6 | `WAITING_TOOLS` | `SUSPENDED/client_detached` | 等待窗口到期且无结果 | `L:1845-1846` |
| 7 | `RUNNING` | `SUSPENDED/plan_approval` | 模型调 `present_plan`（plan 模式） | `L:2562-2563` |
| 8 | `SUSPENDED/plan_approval` | `RUNNING` | 收到 `planDecision` | `L:2601-2602` |
| 9 | `RUNNING` | `SUSPENDED/budget` | `nextStep > stepBudget` | `L:929`→`L:2618` |
| 10 | `SUSPENDED/budget` | `RUNNING` | 收到 `action=continue` | `L:1935-1938` |
| 11 | `RUNNING` | `SUSPENDED/children` | `wait_for_children` 或无工具调用但仍有在飞子 run | `L:2298` |
| 12 | `SUSPENDED/children` | `RUNNING` | 被观察的子 run 全部 settled 或等待预算到期 | `L:2328-2332`（`finally`） |
| 13 | 任意 active | `COMPLETED` | `complete()` | `L:2636` |
| 14 | 任意 active | `FAILED` | `fail()` / `markFailed()` | `L:2651`、`S:886` |
| 15 | 任意 active | `CANCELLED` | `supervisor.cancel()`（权威写） | `S:616` |
| 16 | 任意 active | `CANCELLED` | `onLoopExit` 补写（跨实例 cancel 标记） | `S:673-681` |
| 17 | 非终态但 loop 线程异常退出 | `FAILED/loop_exit` | `onLoopExit` 兜底 | `S:701-710` |

### 1.4 终态判定（权威在谁手里）

- loop 内部 `complete()`/`fail()` 都先检查 `run.statusEnum().isTerminal() || isCancelled()`，是终态就直接 return（`L:2633`、`L:2648`）——注释写明「cancelled/failed raced us — supervisor owns the terminal state」。
- `supervisor.cancel()` 是唯一写 `CANCELLED` 的地方，且顺序固定：**先 `cancelFlag.mark(runId)`（Redis）+ `loop.requestCancel()`，再写 status**（`S:612-624`）。原因见注释 `S:608-611`：反向顺序会让 loop 的迟到写把 run 复活。
- `persist()` / `saveHot()` 在 `isCancelled()` 时是 no-op（`L:3039-3044`、`L:3047-3050`），这是「取消后不许覆盖」的第二道保险。
- `onLoopExit`（`S:661-726`）是终态收敛点：`externallyCancelled` → 补写 CANCELLED；`client_detached` → 保留可恢复、不 fail；lease 丢失 → 保留给 reconcile；无终态且无 lease → `markFailed(loop_exit)`。

---

## 2. run 创建

### 2.1 `CreateRunCommand` 全字段

`core/supervisor/CreateRunCommand.java`

| 字段 | 类型 | 语义 | 行 |
|---|---|---|---|
| `conversationId` | String | 会话/线程 id，必填（`S:177-179` 校验） | 18 |
| `model` | String | 模型 id | 20 |
| `mode` | String | `execute` \| `plan`，默认 `execute` | 23 |
| `messages` | List\<ChatMessage\> | 含最新用户消息的历史 | 26 |
| `tools` | List\<ToolSpec\> | 客户端（编辑器）工具，**总是**给模型 | 29 |
| `skillTools` | List\<ToolSpec\> | 延迟工具池：可调用但从 `tools` 数组中隐去，只在 system prompt 里按 name+description 播报 | 36 |
| `skillFragments` | List\<String\> | 技能 prompt 片段（每轮） | 39 |
| `systemPrompt` | String | **后端内部** persona 覆盖，wire 上不可达，只来自 `delegate({systemPrompt})` | 46 |
| `memoryLines` | List\<String\> | 长期记忆行，run 启动时注入 | 49 |
| `profileLines` | List\<String\> | 低敏用户画像行（可选） | 55 |
| `threadSummary` | String | 会话滚动摘要（跨 run 连续性的载体） | 62 |
| `savedSkillProvenance` | List\<SavedSkillProvenance\> | 本次 run 召回的私人技能溯源 | 65 |
| `instruction` | String | 纯文本 run（`noTools`）的整个 system message | 71 |
| `temperature` | Double | 采样温度 | 73 |
| `maxTokens` | Integer | 输出上限 | 75 |
| `contextNote` | String | 本轮易变上下文（如绑定页面），折进 appended context block，**绝不进 system prefix** | 82 |
| `contextInHistory` | boolean | true = 注入上下文已在调用方历史里（supervisor 已持久化），loop 不再重复注入 | 89 |
| `maxSteps` | Integer | 步数预算（子 run 可覆盖，null = 配置默认） | 92 |
| `noTools` | boolean | 纯文本模式：不给模型任何工具 | 95 |
| `userId` / `tenantId` | Long | 归属 | 97/99 |
| `token` | String | 调用方 JWT，转发远程技能回调 | 102 |
| `spaceId` / `pageId` | String | 记忆作用域 | 105/107 |
| `cancelActive` | boolean | 默认 true：新 run 取消同会话其它 active run；goal 派发设 false | 115 |
| `teamRun` | boolean | 团队 run 才可见 team_spawn/publish/inbox | 118 |

### 2.2 `supervisor.create()` 的完整动作序列

`S:176-241`，严格按序：

| # | 动作 | 行 |
|---|---|---|
| 1 | 校验 `conversationId` 非空，否则 `IllegalArgumentException` | 177-179 |
| 2 | `quota.checkCreateAllowed(userId, tenantId)`：租户每分钟创建速率（Redis INCR+EXPIRE 60s）、租户并发 active、权益日 run 数、权益并发、月度积分 | 180 → `RunQuota.java:48-117` |
| 3 | `cancelActive==true` → `cancelActiveByConversation`（最多 10 条，逐条 `cancel`） | 181-183 → 647-656 |
| 4 | 注入长期记忆 / 画像 / 私人技能（失败 fail-open） | 186-190 |
| 5 | `AgentRun.create(UUID, ...)`：status=QUEUED，`planGateOpen = !"plan".equals(mode)` | 192-193 → `AgentRun.java:86-100` |
| 6 | `nextStep=1`、spaceId/pageId/token | 194-197 |
| 7 | `cancelFlag.clear(runId)`（清掉 24h TTL 的取消标记） | 198 |
| 8 | `runStore.persist(run)`（JDBC upsert）+ `saveHot(run)`（Redis 24h） | 199-200 |
| 9 | **append `run.created`，并把返回 seq 写回 `run.lastSeq`** | 202-204 |
| 10 | `threadStore.upsertActive(conversationId, userId, tenantId, runId)` —— 单 active run 指针 | 205 |
| 11 | 读 thread：有 summary → `cmd.threadSummary`；无 title → 用首条消息生成 title | 209-216 |
| 12 | 组装三段注入上下文：`stableSkills`（技能目录）/ `stableTools`（延迟工具目录）/ `perTurnContext`（页面说明/记忆/画像/摘要） | 227-229 |
| 13 | `transcriptProjector.prepareHistory(run, cmd.messages, ...)` —— 根 run 的历史由引擎侧规范会话日志重建，调用方只提供本轮新 turn | 230-231 |
| 14 | `cmd.setContextInHistory(containsInjectedContext(history))` | 235 |
| 15 | `startLoop(run, null, new CommandRunInput(cmd, history))` —— 注意 checkpoint 传 **null**（fresh 由 loop 自己建） | 236 |
| 16 | handle == null → `markFailed(run, "lease_unavailable", "无法获取执行租约")` | 237-239 |
| 17 | 返回 `RunView.of(run)` | 240 |

**`startLoop`（`S:855-882`）**：`lease.acquire(runId, ttl=30s)`（Redis `SET NX EX`，`RunLease.java:30-39`）→ `new ResumeGate()` → `new AgentLoop(...)`（把 `this::onLoopExit`、`quota::checkUserCreditBudget` 作为回调注入）→ 选池（root: `agentLoopExecutor`，child: `agentChildLoopExecutor`，`S:870`）→ `executor.submit(loop)`；`RejectedExecutionException` → 释放 lease 返回 null（`S:874-878`）。

池参数（`AgentCoreAutoConfiguration.java:56-85`）：root `8..64` SynchronousQueue + AbortPolicy；child `8..128`；tool `4..16` + LinkedBlockingQueue(512)。

### 2.3 `createChild()` 的差异

`S:279-362`：

| 差异 | 位置 |
|---|---|
| 同样的 `quota.checkCreateAllowed`（注释：否则一个父 run 可无界 fan-out） | 282 |
| `run.setParentRunId(parentRunId)` | 285 |
| **不做** `upsertActive`、**不读/写** thread summary/title | （无调用） |
| checkpoint 由 supervisor 自己建（不用 `initFreshCheckpoint`）：system message 用 `buildSystemMessage(run, true)`（追加 delegated-child 规则）或 `buildPlainTextSystemMessage(instruction)` | 297-310 |
| `checkpoint.delegateDepth = delegateDepth` | 303 |
| 跳过调用方传来的 system message | 311-323 |
| `attachVolatileContext(..., cmd.getThreadSummary()=null)` —— 子 run 不继承 thread summary | 326-328 |
| `checkpointStore.save(checkpoint)` 后 `startLoop(run, checkpoint, new CommandRunInput(cmd))` | 354-357 |
| 注释：子 run 无状态、永不投影进 session | 356 |

### 2.4 幂等键

- **run 创建没有幂等键**。`CreateRunCommand` 无该字段，`POST /api/agent/v1/runs` 每次调用都建新 run（`EditorAgentController.java:102-210`）。全仓 `idempot` 搜索未命中 supervisor（只有 `BgTask` / `goal` / `agent_tool_call` 有）。
- 实际存在的幂等机制只有两处：
  1. **工具结果按 `callId` 幂等**：`applyToolResults` 找不到匹配的 `PendingToolCall` 就跳过（`L:1884-1886`）；`supervisor.resume` 另有 `toolResultsAlreadyApplied`，判据是 checkpoint 里是否已有对应 `role=tool` 且 `toolCallId` 相同的消息，而非 pending 集合（`S:538-560`，注释 `S:530-536` 解释为什么不看 pending）。
  2. **`agent_tool_call.idempotency_key`** = `sha256(runId + "\n" + callId + "\n" + argsHash)`（默认，`AgentToolCallStore.java:88-91`），唯一键 `uk_idem`（`S48`）。
- 客户端侧的「重投 batch」是 `POST /resume` 重试，靠上面两条收敛。

---

## 3. 事件溯源

### 3.1 seq 分配与原子性

`E:74-124`：

```
AtomicLong counter = seqCounters.computeIfAbsent(runId, this::initCounter);
long seq = counter.incrementAndGet();
```

- 计数器是**进程内** `ConcurrentHashMap<String, AtomicLong>`（`E:45`）。
- `initCounter`（`E:222-242`）：先读 Redis ZSET 的最高 score（`reverseRange(key,0,0)` → 反序列化取 `seq`），为 0 再 `eventMapper.selectMaxSeq(runId)`。所以重启后从持久水位续号。
- **原子性边界**：单实例内 `AtomicLong` 保证无重复；**跨实例无全局原子分配**——靠 `RunLease`（每 run 同一时刻只允许一个实例驱动，`RunLease.java:10-13`）来排他，而不是靠 seq 的分布式锁。因此 seq 的唯一性前提是「租约生效」。`uk_run_seq (run_id, seq)` 唯一键（`S7:51`）是最后一道防线。
- `append` 的第一步就是持久化：Redis ZSET `add(key=agent:run:events:{runId}, member=event JSON, score=seq)`，再 `EXPIRE ttlHours`，再按 `maxEventsPerRun` 裁剪（`E:84-101`）。**只有 hotOk 才排队异步冷镜像**；Redis 失败则同步写 MySQL 单行，仍失败则 `log.error(... "delivered live only")`（`E:102-114`）。
- 顺序不变量：**先落盘 → 再 fan-out**（`E:81-83`、`E:116-122` 注释与实现一致）。

### 3.2 事件类型与 payload 全表

payload 工厂是唯一协议真相：`core/event/RunEvents.java`。SSE 帧形状是 `{seq, type, ...payload}` 平铺（`RS:306-316`），**不是** `{seq,type,payload:{...}}`。

| type | payload 字段 | 工厂 | 发射点 |
|---|---|---|---|
| `run.created` | `runId, conversationId, model, mode` | `RunEvents.java:53-55` | `S:202-204`、`S:292-294`（child） |
| `step.started` | `step` | `:57-59` | `L:682` |
| `text.delta` | `content` | `:61-63` | `L:710-714`（流式每个 chunk） |
| `reasoning.delta` | `content` | `:65-67` | `L:717-719` |
| `tool.requested` | `callId, tool, args`(JSON 字符串) | `:69-71` | backend 批次 `L:1594-1597`；前端批 `L:1674-1677`；被拒调用 `L:1083-1084`；delegate `L:1955-1956`；wait_for_children `L:2364-2365` |
| `tool.completed` | `callId, tool, ok, result, error, durationMs`（+ 可选 `subRunId`） | `:73-93` | backend `L:1625-1628`；前端结果 `L:1916-1918`；被拒 `L:1085-1086`；delegate 失败 `L:1983-1984`；delegate 收尾 `L:2225-2232`；子 run 孤儿工具 `L:2539-2542`；wait 结果 `L:2435-2437` |
| `sub.spawned` | `callId, subRunId, task` | `:95-97` | `Delegator.java:150-151` |
| `sub.completed` | `callId, subRunId, ok, result` | `:99-101` | `L:2223-2224` |
| `sub.failed` | `callId, subRunId, ok=false, error` | `:103-105` | `L:2229-2230` |
| `plan.proposed` | `callId, plan`(args JSON 字符串) | `:107-109` | `L:2559` |
| `todo.updated` | `items`(整表快照) | `:112-114` | `L:1650`（仅内容变化时） |
| `user.message` | `content, pending` | `:124-126` | `L:497-499`（采用中途用户消息时） |
| `run.suspended` | `reason, pendingCallIds` | `:116-118` | `L:1717`（waiting_tools）、`L:1848`（client_detached 但 reason 仍是 waiting_tools）、`L:2301-2302`（children）、`L:2565`（plan_approval）、`L:2621`（budget） |
| `run.completed` | `finishReason, usage{promptTokens,completionTokens,cachedPromptTokens}` | `:133-138` | `L:2639-2641` |
| `run.failed` | `code, error`（+ 可选 `usage{...}`） | `:140-154` | `L:2656-2658`（带 usage）、`S:891-892`（markFailed，**不带 usage**） |
| `run.cancelled` | `{}`（+ 可选 `usage{...}`） | `:156-166` | `S:621-623`、`S:677-679`（带 usage） |
| `control.error` | `seq=0, type, code, error` | `RS:336-343` | 非持久化控制帧：`RUN_NOT_FOUND` / `RUN_BUSY` |

`reason` 的取值集合：`waiting_tools` \| `plan_approval` \| `budget` \| `children`。客户端类型定义已对齐 `packages/common/src/ai/agent/types.ts:412-441`。

`tool.completed.subRunId` 只在归属子 run 时出现（`RunEvents.java:84-93`），父 run 的 payload 形状不变。

### 3.3 热/冷存储与裁剪

| 层 | 结构 | TTL/上限 | 位置 |
|---|---|---|---|
| 热（Redis ZSET） | `agent:run:events:{runId}`，member = 完整 event JSON，score = seq | `event.ttlHours=24`；`event.maxEventsPerRun=2000`（超出 `removeRange(0, size-max-1)` 砍最旧） | `E:37`、`E:89-100`、`P:246-250` |
| 冷（MySQL `agent_run_event`） | `(run_id, seq, event_type, payload LONGTEXT, create_time)`，`uk_run_seq` | `event.retentionDays=30`，每 6h（`fixedDelay=21600000`）分批删除，单次最多 100 批 × 1000 行 | `S7:43-53`、`E:350-367` |
| 镜像 | 单线程 `agentcore-event-mirror` + `LinkedBlockingQueue`，按 seq 顺序批量 INSERT | `mirrorBatchSize=100`、`mirrorFlushIntervalMs=200`；批失败退化为逐行 insert | `E:52-59`、`E:273-333`、`P:256-258` |
| 关停 | `@PreDestroy` 先 flush 队列再退出（最多等 5s） | — | `E:204-218` |

`payload` 冷层的写法：`objectMapper.writeValueAsString(event.getPayload())`（`E:255`），即**只存 payload，不存 seq/type**（它们是列）。`RunEvent` 本体在热层是「seq+type+payload+createTime」四字段（`core/event/RunEvent.java:21-34`）。

### 3.4 订阅 / 回放 / gap 处理

`replay(runId, afterSeq, limit)`（`E:126-152`）：

1. Redis `rangeByScoreWithScores(key, afterSeq+0.001, +inf, 0, limit)`。
2. **「Redis 只有从请求游标开始的连续段才可用」**：若首条 `seq <= afterSeq+1` 才直接返回；否则（head 被裁剪 / TTL 过期 / 热写不完整）回落到 `coldReplay`（MySQL `selectAfterSeq`），冷层也空才返回热层结果。
3. 这一步是**防永久 seq 洞**的关键（`E:141-146` 注释）。

`lastSeq(runId)`（`E:179-186`）：有本地计数器返回之，否则 `initCounter`（读 Redis/MySQL 最大 seq）。

`subscribe(runId)` → `EventSubscription`：`LinkedBlockingQueue(4096)`，`offer` **永不阻塞**，满则丢最旧并 `dropped++`（`EventSubscription.java:15`、`:33-44`、`:56-58`）。

`release(runId)`：移除 seq 计数器与订阅者列表；已存在的订阅者继续排空自己队列（终态事件还在里面）（`E:195-202`）。

**SSE 传输 `RunStreamer.stream(runId, afterSeq)`（`RS:61-242`）时序**：

1. 先 `subscribe`（保证不漏），再起 15s keepalive 注释帧（`RS:36`、`RS:65-75`）。
2. 立刻发一个 `comment("open")` 帧把响应头刷出去（`RS:87-96`，注释解释了「否则客户端判定无响应头」）。
3. 异步：`replayDurable(emitter, runId, lastSentSeq, eventLog.lastSeq(runId))` —— 以**开始回放那一刻的 high-water mark** 为上限，避免活跃 run 让回放追不完（`RS:104-107`）。
4. `replayDurable`（`RS:245-288`）分页（`REPLAY_LIMIT=500`）**严格连续**推进：遇到 `seq != last+1` 立即判定 gap → `sequenceGap=true` → 服务端 `emitter.complete()` 关流。
5. 之后进入 live tail：先看 `droppedCount` 增长 → 先补一段 durable；`subscription.poll(1000)` 超时 → 用 `eventLog.lastSeq` 探测跨实例高水位并补回放（`RS:151-177`）；收到 `seq <= lastSent` 丢弃；`seq > lastSent+1` → 先尝试 durable 补洞，补不到才关流（`RS:182-213`）。
6. 终态事件发送后 `emitter.complete()`。
7. 线程池 `8..256` SynchronousQueue + AbortPolicy，饱和直接快速失败并 close（`RS:48-53`、`RS:233-240`）。

**gap 语义总结**：服务端永不「跳过」一个 seq 继续发；补不到就**关流**，让客户端自己带着 `afterSeq` 重连。客户端已有 `AgentSequenceGapError`（`packages/common/src/ai/agent/events.ts`）。

**wire 注意**：平台 Jackson 把 Java `long` 序列化成字符串，`seq` 与 token 计数到客户端是 `"44"`；客户端在解析边界统一转 number（`packages/common/src/ai/agent/events.ts:1-9`）。

---

## 4. Checkpoint

### 4.1 字段全表

`core/checkpoint/Checkpoint.java`

| 字段 | 类型 | 语义 | 行 |
|---|---|---|---|
| `runId` | String | | 30 |
| `seq` | long | 快照时的**事件 seq 水位**（`saveCheckpoint` 写入 `run.getLastSeq()`） | 33 → `L:3004` |
| `nextStep` | int | 下一步要跑的步号 | 36 |
| `inputMessageCount` | int | 创建时消息条数（system + 调用方历史）；**该下标之后的才是本 run 产出**，会话投影据此追加 | 43 |
| `maxSteps` | Integer | 本授予周期的步数预算 | 46 |
| `noTools` | boolean | 纯文本模式 | 49 |
| `systemPrompt` | String | 内部 persona 覆盖，创建时冻结 | 56 |
| `skillFragments` | List\<String\> | 技能片段，冻结；**绝不进 system message**，走 volatile tail | 64 |
| `memoryLines` | List\<String\> | 长期记忆行，冻结，同样走 tail | 71 |
| `mode` | String | execute \| plan | 73 |
| `model` | String | | 75 |
| `temperature` | Double | 采样（恢复必须复现原 run） | 78 |
| `maxTokens` | Integer | | 80 |
| `clientTools` | List\<ToolSpec\> | 客户端工具目录，恢复时据此路由前端工具 | 83 |
| `deferredTools` | List\<ToolSpec\> | 延迟工具池（已激活的已挪进 `clientTools`） | 91 |
| `messages` | List\<ChatMessage\> | 完整对话（含 system prefix 与注入记忆） | 94 |
| `savedSkillProvenance` | List\<SavedSkillProvenance\> | 私人技能溯源，冻结 | 97 |
| `pendingToolCalls` | List\<PendingToolCall\> | 正在等的前端工具调用 | 104 |
| `delegations` | List\<DelegationRecord\> | 在飞子 run（崩溃后重新挂载用） | 107 |
| `pendingChildWaits` | List\<PendingToolCall\> | loop 自己负责完成的 `wait_for_children` 调用 | 115 |
| `suspendReason` | String | 挂起原因 | 118 |
| `pendingPlanCalls` | List\<PendingToolCall\> | 等审批的 `present_plan` 调用 | 121 |
| `assistantText` | String | 累积的助手输出（重连重建） | 124 |
| `scratchpad` | String | 工作记忆草稿 | 127 |
| `todos` | List\<TodoItem\> | 模型维护的任务清单（整表） | 134 |
| `promptTokens` / `completionTokens` / `cachedPromptTokens` | long | 累计用量 | 136-141 |
| `token` | String | 调用方 JWT，**`@JsonIgnore` 永不序列化**（JWT at rest = 凭据泄漏）；恢复优先用 `AgentRun.token` | 143-152 |
| `delegateDepth` | int | 委派深度（0 = 根） | 155 |
| `planGateOpen` | boolean | plan 门禁；审批通过后必须从 checkpoint 恢复，否则写工具会被重新判 `PLAN_MODE_BLOCKED` | 158 |
| `teamRun` | boolean | 团队 run 才允许团队工具 | 161 |
| `createTime` | long | 每次 `save` 时被覆盖为 now（`DefaultCheckpointStore.java:44`） | 163 |

`PendingToolCall`（`core/run/PendingToolCall.java:16-43`）：`callId`（LLM 生成，**resume 幂等键**）、`tool`、`argsJson`、`requestedAt`（派发给客户端的时刻，**超时窗口的锚点**）、`subRunId`（归属子 run，null = 父）、`delegateCallId`（父侧 delegate call id，`sub.spawned` 关联用）。

`DelegationRecord`（`core/checkpoint/DelegationRecord.java:18-31`）：`callId`、`subRunId`、`task`、`spawnedAt`（委派超时的基准）。

`TodoItem`（`core/run/TodoItem.java`）：`id`、`title`、`status` ∈ {`pending`,`in_progress`,`completed`}；`normalizeStatus` 把 `done/complete/finished` → completed，`inprogress/running/active/doing` → in_progress，其它 → pending（`:38-52`）。

### 4.2 何时写 checkpoint

`saveCheckpoint()`（`L:3003-3024`）会先把 loop 的活状态回填进 checkpoint（`seq=run.lastSeq`、`assistantText`、`scratchpad`、`todos`、token 计数、`delegateDepth`、`planGateOpen`、`token`、`suspendReason`），然后 `checkpointStore.save`。写之前会**临时剥离** `__agent_vision` 消息的 base64 parts（`L:2841-2851`、`L:3016-3023`），写完再还原——崩溃丢图，而不是把 MB 级 base64 写进 Redis/MySQL。

调用点全表：

| 场景 | 行 |
|---|---|
| 每步推理前的安全边界（唯一常规写） | `L:681` |
| 有 delegate / childWait / 前端挂起时，阻塞前一次性持久化整批 | `L:908` |
| 前端工具等待发布挂起（`pauseForPendingTools`） | `L:1706` |
| 工具结果应用后 | `L:1798` |
| 客户端脱管挂起 | `L:1849` |
| 子 run 结果交付（消息 + 抹掉恢复记录，同一笔写） | `L:2171` |
| `parkForChildren` 挂起 | `L:2303` |
| `serveChildWaits` 完成 | `L:2443` |
| plan 审批挂起 | `L:2566` |
| 预算挂起 | `L:2622` |
| `complete()` | `L:2642` |
| `fail()` | `L:2659` |

`DefaultCheckpointStore.save`（`DefaultCheckpointStore.java:39-69`）：`checkpoint.enabled=false` 时整体 no-op；Redis SET（TTL 24h）+ **同步** JDBC upsert（`agent_run_checkpoint`，`uk_run_id`，「一个 run 只留最新一份」）。Redis 写失败会 `delete` 该 key，避免陈旧热副本遮蔽新冷副本。

`load`（`:71-106`）：热冷都读，**取更新的一份**——冷层 `seq > hot.seq` 就用冷层。注释：低 seq 的热副本不能把对话回滚。

`CheckpointCodec`（`CheckpointCodec.java`）：Jackson；读时未知字段忽略（前向兼容）。

### 4.3 崩溃恢复算法

`run()` 开头 `L:596-664`，按顺序：

1. `checkpoint != null` → 恢复工作记忆与文本：`assistantText`、`scratchpad`、`todos`（并把 `emittedTodos` 初始化为当前值，**避免重发陈旧快照**）、`planGateOpen`、`nextStep`（`L:601-615`）。
2. 若 `delegations` 非空 → `rebuildDelegations()`（`L:621-623`）。
3. **先答欠账，再推理**（`L:624-646`）：
   - `pendingToolCalls` 非空 → `run.setPendingToolCalls(...)` 并 `dispatchWaitForPending()`；返回 false 就 `return`（取消/脱管）。
   - 否则若 `status == WAITING_TOOLS` → 结果其实已全部落地，清空 pending 继续。
   - 否则若 `SUSPENDED && suspendReason=="budget"` → `waitForBudgetGrant()`。
   - 否则若 `SUSPENDED && suspendReason=="plan_approval"` → `planApprovalWait(checkpoint.getPendingPlanCalls())`。
4. `pendingChildWaits` 非空 → `serveChildWaits(...)`（等待记录**先写后挂起**，所以崩溃必然留下未答调用）（`L:647-654`）。
5. 非 childWait 场景但 `SUSPENDED/children` → `parkForChildren(null, 0)` + `deliverChildNotifications()`（`L:655-664`）。
6. 进入主 `while`。

**重建细节**：

- `rebuildDelegations()`（`L:2010-2039`）：以 `subRunId` 去重合并 `delegations`；再兼容**旧格式** checkpoint（子 run 的 pending 调用里带 `subRunId`+`delegateCallId`）；对每条 `delegator.attach(parentRunId, record)`（`Delegator.java:175-185`，**保留原始 spawnedAt** 以免恢复白送一个新的超时窗口，但 `timeoutMs` 用新配置重算）；`runStore.load(subRunId)` 若已终态 → 抹掉该子的遗留 pending + `synthesizeTerminal(child)` 造一个终态事件。
- `synthesizeTerminal`（`L:2070-2089`）：COMPLETED → `run.completed`（带 usage）；FAILED → `run.failed`；其它 → `run.cancelled`。`seq` 取 child 的 `lastSeq`，`createTime` 取 now。
- 子 run 文本重建：`runStore.load(child).assistantText`，为空则 `replayChildText(subRunId)` 翻子 run 的事件日志把所有 `text.delta.content` 拼起来（`L:2042-2068`、`L:2178-2184`）。
- 工具/todos：`todos` 直接从 checkpoint 恢复（整表，不重放）；`pendingToolCalls` 从 checkpoint 恢复；`scratchpad` 同理。
- **重放起始点**：不重放事件来重建状态——状态全在 checkpoint 里；事件只用于「客户端续传」和「子 run 文本重建」。所以 `checkpoint.seq` 是让客户端知道「到哪个 seq 为止的状态是自洽的」，`RunView.replayThroughSeq` 独立取 `eventLog.lastSeq(runId)`（`S:375`，注释解释不能只推进 lastSeq）。

### 4.4 checkpoint 与事件的关系

- 二者是**双轨**：事件是 append-only 的「发生过什么」，checkpoint 是「现在的完整状态」。`emit()` 只更新 `run.lastSeq`（`L:3028`），**不触发 checkpoint 写**。
- 因此 `checkpoint.seq` 只能通过显式 `saveCheckpoint()` 前进；重跑的那一步已发事件由客户端 `afterSeq` 跳过（`L:67-70` 注释）。
- 终态事件**先emit、再saveCheckpoint、再persist、再saveHot**（`L:2639-2644` / `L:2656-2661`），所以「终态事件存在但 checkpoint 是旧状态」是可恢复的（`run.statusEnum().isTerminal()` 优先）。

---

## 5. 循环语义

### 5.1 一次迭代的完整步骤（主循环 `L:668-935`）

| # | 步骤 | 行 |
|---|---|---|
| 1 | `deliverChildResults()`：tick 所有子 run（非阻塞 poll 终态 + 超时判定），把已 settled 未 delivered 的子 run 转成**上下文通知**（`role=user`，`SessionTranscriptProjector` 不投影它），并发 `sub.completed/sub.failed` + 父侧 `tool.completed` | `L:672` → `2140-2172` |
| 2 | `adoptPendingUserTurns()`：把中途用户消息折进对话并发 `user.message` | `L:676` |
| 3 | `status=RUNNING`、`touch()`、`persist()` | `L:677-679` |
| 4 | `saveCheckpoint()` —— 推理前的安全边界 | `L:681` |
| 5 | `emit(step.started, {step: nextStep})` | `L:682` |
| 6 | 构建 `toolsJson`（`noTools` → null），`contextManager.assemble(messages, model, conversationId, toolsJson)`（L1 确定性裁剪 + L2 前锚压缩 + L3 强裁），估算 token，超 `maxContextTokens*1.5` 只 warn | `L:686-698` |
| 7 | `LlmInferRequest{model, messages, toolsJson, temperature(默认0.7), maxTokens(默认8192)}` | `L:700-706` |
| 8 | `llmGateway.streamInfer(req, sink, this::isCancelled)`；sink.onText 累加 `run.assistantText` → `emit(text.delta)` → `saveHot(false)`（节流 1s）；onReasoning → `emit(reasoning.delta)` | `L:708-720` |
| 9 | 累计 token（checkpoint + run 各写一份） | `L:728-733` |
| 10 | `creditGuard.accept(userId)`：月度积分中途熔断（抛 `EntitlementException` → `fail("quota_exceeded")`） | `L:738-740` |
| 11 | `isCancelled()` → return | `L:742-744` |
| 12 | **无 tool calls** → 见 5.2 | `L:746-817` |
| 13 | 追加带 `tool_calls` 的 assistant 消息（**必须在任何 tool 消息之前**） | `L:821` |
| 14 | `routeToolCallNames(...)` 纠正臆造/丢命名空间的工具名 | `L:830` |
| 15 | 五路分流：plan / delegate / wait_for_children / backend / frontend，未识别 → `rejectToolCall` | `L:832-881` |
| 16 | `executeBackend(backendCalls)`（分批并发） | `L:883` |
| 17 | 再查 `isCancelled()`（长批次里可能来取消） | `L:888-890` |
| 18 | `planApprovalFlow(planCalls)` | `L:892-896` |
| 19 | `spawnDelegations(delegateCalls)`（fire-and-forget） | `L:897-901` |
| 20 | `prepareChildWaits(waitCalls)` + `prepareFrontendCalls(frontendCalls)`；三者任一非空 → **一次性** `saveCheckpoint()+persist()`（阻塞前把整批落盘） | `L:905-910` |
| 21 | 前端调用先挂起（`pauseForPendingTools` + `dispatchWaitForPending`）——顺序原因：resume 不能落在 children park 里被吞掉 | `L:911-918` |
| 22 | `serveChildWaits(childWaits)` | `L:919-923` |
| 23 | `nextStep++`；`nextStep > stepBudget` → `suspendBudget()` + `waitForBudgetGrant()` → 成功后 `nextStep=1` | `L:925-934` |

异常收尾：`InterruptedException` → 非取消则 `fail("interrupted", ...)`（`L:936-940`）；`Throwable` → 区分 `LlmTimeoutException`→`llm_timeout`、`EntitlementException`→`quota_exceeded`、其它→`loop_error`（`L:941-961`，注释解释为什么必须 catch `Throwable`：`Error` 曾静默杀死 loop 线程，run 永远停在 WAITING_TOOLS）；`finally` → `exitCallback.onExit(runId)`（`L:962-968`）。

### 5.2 无工具调用的收束顺序（`L:746-817`）

1. `finishReason = result.finishReason ?? "stop"`。
2. **截断续写**：`finishReason ∈ {length, max_tokens, max_output_tokens}`（`L:157-158`）且非 `noTools` 且 `truncationContinues < 3`（`L:161`）→ 把本轮文本作为 assistant 消息追加 + 追加一条 `role=user, name=__nudge__` 的续写提示（`L:164-166`，中文：「你的上一条回复因输出长度上限被截断…请从中断处继续，直接调用必要的工具…不要重复已完成的步骤，也不要只描述计划。」）→ `continue`（**不复位** counters）。
3. **子 agent 仍在飞**（`!activeDelegations.isEmpty()`）→ `parkForChildren(null, 0)` → `continue`。注释（`L:776-782`）：本轮文本**故意丢弃**，客户端渲染最后一步的文本，重答会替换掉它。
4. 非空文本 → 追加 assistant 消息。
5. **未完成任务清单 nudge**：`continueForUnfinishedTodos()`（`L:534-584`）——非 `noTools` 且非 plan；`todoContinues < 2`（`L:173`）；且「开放项 id:status 串」与上次不同（避免同一份清单重复 nudge，`L:556-558`）→ 递增，追加 `role=user, name=__nudge__` 的中文提示（最多列 10 条，超出写「…另有 N 项」）。返回 true → `adoptPendingUserTurns()` + `continue`。
6. **中途steering**：`closeOrAdoptPendingUserTurns() > 0` → `truncationContinues = 0` + `continue`（`L:811-814`）。
7. 否则 `complete(finishReason)` → return。

`closeOrAdoptPendingUserTurns`（`L:510-521`）是最后边界上的仲裁：队空则**在同一把锁里把 `acceptingUserTurns` 置 false**（封口），否则全部采纳并继续跑。没有这个封口，落在「判空」与 `complete()` 之间的消息会静默丢失。

### 5.3 模型流式输出 → 事件

- 只有两种 delta：`text.delta` / `reasoning.delta`，payload 都是 `{content}`。
- `text.delta` 的 sink 里**同时**做三件事：拼 `run.assistantText`、emit、`saveHot(false)`（`L:710-714`）。`saveHot` 受 `assistantFlushIntervalMs=1000` 节流（`L:3047-3057`，注释 O(n²) guard）——即助手文本最多每 1s 落一次 Redis 热态。
- `reasoning.delta` **不落 assistantText**，只 emit（`L:717-719`）。
- 工具调用不是流式事件：它们在一次 `streamInfer` 返回的 `LlmResult.toolCalls` 里，整批进入第 15 步分流。
- 取消检查以 `this::isCancelled` 形式传进 gateway（`L:720`），由 gateway 在流中回查。

### 5.4 工具分批与并发

`executeBackend`（`L:1570-1579`）：按 `agent.tool.max-parallel`（默认 5，`P:165`）**顺序切批**，每批内并发。

`executeBackendBatch`（`L:1581-1634`）：

1. 先把**整批** submit 到 `toolExecutor`（`L:1585-1591`），每个任务里 `buildToolContext()` 后 `toolGateway.executeBackend(...)`。
2. 然后才为整批 emit `tool.requested`（`L:1594-1597`）——注释：先启动并行批，再付事件持久化的代价；完成事件在本循环之后才发，**生命周期顺序得以保持**（同批全部 requested 先于任何 completed）。
3. 逐个 `future.get(remaining, MILLISECONDS)`，deadline = 开始时刻 + `agent.tool.timeout-seconds`（默认 180，`P:163`）；超时 `future.cancel(true)` + `ToolOutcome.failure("工具执行超时（180s）")`（`L:1609-1613`）；异常 → failure。
4. 每个结果：提取 `__agentImages`（`L:2727`）；事件里的 result 用 `boundResult(result, toolResultBudget(result))`，有图则用 `imageToolSummary`（**base64 绝不进事件日志/SSE**，`L:1620-1624`）；emit `tool.completed`；追加 `role=tool` 消息；有图则 `appendImageVisionMessage`（非视觉模型 → 换成一段中文说明追加，`L:2792-2799`）；`checkpoint.scratchpad = scratchpad.read()`；`syncTodos()`。

`syncTodos`（`L:1642-1651`）：只在**内容变化**时 emit `todo.updated`（整表快照），一批里多次 `update_todos` 客户端只需要最后一份。

`toolMessage`（`L:2702-2722`）内容优先级：失败 → `{"error":"..."}`；有图 → 图片摘要 JSON；否则 `renderResult`（按 `tool-result-max-chars=12000` 截断）。最后统一 `render()` 再按同一上限截一次。

### 5.5 前端工具（client tools）挂起/恢复协议

**挂起（服务端 → 客户端）**

1. `prepareFrontendCalls`（`L:1659-1679`）：把调用写进 `checkpoint.pendingToolCalls`；**先把 run 的 pending 集合发布出去**（`run.setPendingToolCalls`），**再** emit `tool.requested`。注释（`L:1670-1672`）：客户端收到 `tool.requested` 会立刻 `GET /runs/{id}` 读回 pending 集合，绝不能看到「有请求但查不到 pending」。
2. `pauseForPendingTools`（`L:1697-1725`）：`status=WAITING_TOOLS`、`touch()`、**把每个 pending 的 `requestedAt` 重写为当前时刻**（等待窗口从发布时刻起算，见 `L:1693-1696`）、`saveCheckpoint()+persist()+saveHot(true)`、**最后**才 emit `run.suspended{reason:"waiting_tools", pendingCallIds}`。注释（`L:1683-1696`）记录了这个顺序修的是真实故障：先 emit 后持久化留下一个窗口，客户端把批次丢掉、resume 被当 no-op 吞掉，run 一直等到工具超时。
3. 超过 2000ms 的持久化/emit 都会打 warn（`L:1710-1722`）。

**等待（loop 内）** `dispatchWaitForPending`（`L:1747-1824`）：

- deadline 锚定**最早**的 `requestedAt`（恢复安全，崩溃不重启等待时钟）。
- 循环条件 `!isCancelled() && !pendingToolCalls.isEmpty()`；`gate.await(min(remaining, 1000))`；每 30s 打一次「还活着」心跳日志（`L:1765-1772`）。
- deadline 已过 → `gate.await(0)` 取一次，再 `gate.await(1000)` 做一次宽限轮询（「迟到的答案胜过假超时」），仍空 → `suspendForDetachedClient()`。
- 收到 payload：`action=="cancel"` → false；有 `toolResults` → `applyToolResults` + `saveCheckpoint()+persist()+saveHot(true)`（**强制热写**：客户端 resume 后立刻读 run view 判断批次是否被确认，节流会读到陈旧 WAITING_TOOLS）；无结果 → warn 继续等。
- 循环正常结束：清空 `run.pendingToolCalls`、`status=RUNNING`、`suspendReason=null`、`persist()+saveHot(false)`（`L:1811-1823`）。

**应用结果** `applyToolResults`（`L:1871-1923`）：

- 按 `callId` 在 `pendingToolCalls` 里找匹配；找不到 → **跳过（幂等）**。
- 命中则先从 pending 移除；若 `match.subRunId != null` → 归到该子 run 的列表，最后 `delegator.resumeChild(subRunId, items)` 直接 resume 子 run（`L:1920-1922`）；否则写入 `role=tool` 消息（`toolCallId`、`name=工具名`、内容见 5.5 的 `toolMessageContent`）。
- `frozenDeferredTools()`（默认 true，`P:232`）时，延迟工具的**首次**结果会追加一段「参数结构」说明（`deferredSchemaNote`，`L:2898-2914`），使 `tools` 数组保持字节稳定、provider 前缀缓存不失效。
- `ok` 且结果是 discovery payload → `registerClientActivatedTools`（`L:2928-2953`）：把 `activateTools` 里的 specs 放进 `deferredToolSpecs`，写回 checkpoint（只影响路由，不合并进 `tools` 数组，理由见 `L:2916-2926`）；`freezeDeferredTools=false` 时才真正 `activateDeferred`。
- emit `tool.completed`（带 `subRunId`）。

**脱管挂起** `suspendForDetachedClient`（`L:1838-1853`）：不 fail。`status=SUSPENDED`、`suspendReason=client_detached`，emit `run.suspended{reason:"waiting_tools"}`，保留 pending 集合，`saveCheckpoint+persist+saveHot(true)`，返回 false 让 loop 退出。之后要重新拉起靠 `POST /resume` → `supervisor.resume` 发现 `handles` 无 handle 且 `lease.isHeld==false` → `checkpointStore.load` → `startLoop`（`S:461-477`）。`reconcile` **故意跳过** `client_detached`（`S:746-753`），否则每轮 sweep 都会重建并重复追加 `run.suspended`。

**客户端 resume 的 wire 协议**：`POST /api/agent/v1/runs/{runId}/resume`，body `{action, toolResults[], planDecision, afterSeq}`（`EditorAgentController.java:253-276`），响应是 **SSE 流**（从 `afterSeq` 开始）。服务端 `supervisor.resume` 返回 false → `control.error{RUN_BUSY}`。

`supervisor.resume` 的分支（`S:449-526`）值得逐条移植：

| 情况 | 行为 | 行 |
|---|---|---|
| run 不存在 | 抛 `RUN_NOT_FOUND` | 451-453 |
| 已终态 | `return true`（no-op，调用方自己从事件日志重新对齐） | 454-457 |
| 本地无 handle 且 lease 被别人持有 | `return false` | 464-467 |
| 本地无 handle、lease 空闲 | 从 checkpoint `startLoop` 重建；checkpoint 缺失 → `markFailed(unrecoverable)` | 468-477 |
| `waiting`（status ∈ {WAITING_TOOLS, SUSPENDED}） | `handle.gate.offer(payload)`，返回是否入队 | 489-500 |
| 不 waiting 但 checkpoint 仍有 pending | 把 `waiting` 提升为 true（热状态可能滞后于事件） | 478-488 |
| 不 waiting、`action=tool_results`、批次已应用 | `return true`（幂等确认，让客户端停止重试） | 501-518 |
| 不 waiting、`action=tool_results`、未应用 | 入队给 loop 下次等待（「早于挂起可见到达的结果」不能丢） | 519-522 |
| 其它（没有人等这个 payload） | `return false`（否则审批/预算授予会静默消失） | 523-525 |

### 5.6 审批（plan_approval）与预算（budget）

**plan 模式门禁**（`L:2862-2876`）：`mode=plan && !planGateOpen` 时，backend 工具「不存在或非 readOnly」即拒（`PLAN_MODE_BLOCKED`）；client 工具「spec 缺失或非 readOnly」即拒。`present_plan` 在 plan 模式下**不分流到 backend**，直接进 `planCalls`（`L:838-841`）；`wait_for_children` 是 readOnly，plan 模式放行（`L:851-857`）。

**审批流程** `planApprovalFlow`（`L:2549-2570`）：

1. 每个 call → `PendingToolCall.of(id, "present_plan", args, now)` 放进 `planPending`，emit `plan.proposed{callId, plan:args}`。
2. `checkpoint.pendingPlanCalls = planPending`；`status=SUSPENDED`、`suspendReason=plan_approval`；emit `run.suspended{reason:"plan_approval", pendingCallIds}`。
3. `saveCheckpoint()+persist()+saveHot(true)`，再 `planApprovalWait(planPending)`。

`planApprovalWait`（`L:2573-2608`）：`gate.await(1000)` 轮询；`cancel` → false；`payload.planDecision != null` → 为**每个** pending plan call 写一条 `role=tool, name=present_plan` 消息，内容 `{"approved":true}` 或 `{"approved":false,"feedback":"..."}`（`feedback` 只做 `\` 和 `"` 转义）；清空 `pendingPlanCalls`；approved → `run.planGateOpen=true` **且** `checkpoint.planGateOpen=true`（崩溃后必须恢复，`L:609-613` 注释）；`status=RUNNING`、`suspendReason=null`。

**预算**：`suspendBudget`（`L:2614-2625`）→ `SUSPENDED/budget` + `run.suspended{reason:"budget", pendingCallIds:null}` + 三写。`waitForBudgetGrant`（`L:1925-1943`）：`gate.await(1000)` 轮询；`cancel` → false；`continue` → `RUNNING`、`suspendReason=null`、**`nextStep=1`**（重新计数）。默认 `run.max-steps=100`（`P:97`）。

### 5.7 子 agent 委派与 children 挂起

**spawn**（`L:1953-1990` + `Delegator.java:73-168`）：

1. emit `tool.requested`，然后 `delegator.spawn(buildToolContext(), call)`。
2. spawn 内部先校验：`task` 非空；`delegateDepth < maxDelegateDepth`（默认 2，`P:99`）；活跃子 run 数 `< maxChildrenPerRun`（默认 16，`P:101`，按 `selectByParentRunId` 数 active）。
3. 组装子 `CreateRunCommand`：继承 conversationId/user/tenant/token/space/page/model、`mode="execute"`、`noTools`、父的 `systemPrompt`/`skillFragments`/`memoryLines`/`savedSkillProvenance`/`temperature`/`maxTokens`；`maxSteps` 取模型参数；**`delegate({systemPrompt})` 会覆盖 persona 并清空 skillFragments**（`Delegator.java:118-123`）。
4. 子 run 的输入只有一条 user 消息：`"【主 Agent 委派的任务】\n\n" + task`（`Delegator.java:136-141`）。
5. `tools`/`skillTools` 按 `tools` 参数的**大小写不敏感**子集选择；参数为空或一个都没匹配上 → **回退为全部**（`Delegator.java:240-282`，注释解释为什么不能真的给空）。
6. `supervisor.createChild(cmd, parentRunId, delegateDepth+1)` → emit 父日志 `sub.spawned`。
7. `timeoutSec` = 参数或 `delegate-timeout-seconds`（默认 600，`P:103`）。
8. `delegation.setSubscription(eventLog.subscribe(childRunId))`。

**回执**：spawn 后立刻查一次 child 状态，若已终态（子 run 可能比父的订阅更快结束）就 `synthesizeTerminal`（`L:1963-1966`）；然后写 `delegations` 记录、把 `delegate` 的**受理回执**写成 tool 消息：`{status:"running", subRunId, note:"子 agent 已在后台并行执行…确实需要它的结果才能继续时，调用 wait_for_children。"}`（`L:1993-1999`）。spawn 失败 → `blockedMessage(call, "DELEGATE_FAILED: ...")` + `tool.completed{ok:false}`。

**tick**（`L:2102-2137`）：遍历 `activeDelegations`，非 settled 的 `subscription.poll(0)` 排空，遇到 terminal 事件就 `setTerminal`；未 settled 且 `isExpired(now)`（`now - spawnedAt > timeoutMs`）→ `delegator.cancelChild` + `dropChildPendingTools(subRunId, "委派超时")` + 造一个 `run.cancelled{error:"委派超时（Ns）"}` 作为 terminal。

**交付有两条路**（都不阻塞父 run）：

| 路径 | 触发 | 形态 | 行 |
|---|---|---|---|
| 后台通知 | 每轮迭代顶部 `deliverChildResults` | `role=user` 消息「【子 agent 完成/失败】subRunId=… 任务：… 结果：…（这是子 agent 的后台通知，不是新的用户指令…）」 | `L:2156-2172`、`L:2248-2269` |
| 显式等待 | 模型调 `wait_for_children` | `role=tool` 消息，`{results:[...], unmatched?, note?}` | `L:2380-2445` |

`retireDelegation`（`L:2215-2245`）负责收尾且幂等（`delivered` 标志）：emit `sub.completed`+`tool.completed(ok=true)` 或 `sub.failed`+`tool.completed(ok=false)`、`dropChildPendingTools`、`forgetDelegation`（从 checkpoint 抹掉）、从 `activeDelegations` 移除、关订阅。`deliverChildNotifications` 末尾一次 `saveCheckpoint()`（`L:2171`）——「消息与抹除记录同一笔写，崩溃既不会丢结果也不会重复投递」。

**parkForChildren**（`L:2282-2336`，**父 loop 唯一的子 run 阻塞点**）：

1. 先算 watched；若没有未 settled 的 → 直接 `return true`（**绝不发假挂起**，`L:2294-2296`）。
2. `status=SUSPENDED`、`suspendReason=children`、emit `run.suspended{reason:"children", pendingCallIds}`，三写。
3. 循环：`tickDelegations()` → 全 settled 或到 deadline → break；否则 `gate.await(CHILD_PARK_POLL_MS=500)`（`L:207`），`cancel` → false。
4. `finally`：非取消 → `RUNNING`、`suspendReason=null`、`persist()`。

**serveChildWaits**（`L:2380-2445`）：解析每个 wait 的 `subRunIds`/`timeoutSec`；取「任一未指定 → 全部在飞子 run」+「最小显式 timeout」；`parkForChildren(...)`；然后为每个 wait 组装 `results`（`waitResultFor`：未 settled → `{status:"running"}`；已 delivered → `{status:"delivered", note:"该子 agent 的结果已在上文的后台通知中给出"}`；否则 `delegationResult` + `retireDelegation`），未匹配的 id 进 `unmatched`，写 tool 消息 + `tool.completed` + 从 `pendingChildWaits` 移除；最后 `deliverChildNotifications()` + `saveCheckpoint()`。

**父侧 pending 的清理**：`dropChildPendingTools`（`L:2531-2544`）只清理**旧格式** checkpoint 残留的子 run pending（新格式子 run 自己持有前端工具），每个补发一条 `tool.completed{ok:false, error:reason, subRunId}`。

### 5.8 取消

| 层 | 机制 | 位置 |
|---|---|---|
| 进程内 | `AgentLoop.requestCancel()`：`cancelRequested=true` + `gate.cancel()`（清空队列并塞一个 cancel marker，`ResumeGate.java:44-53`） | `L:395-398` |
| 跨实例 | `RunCancelFlag`：Redis `agent:run:cancel:{runId}` = "1"，TTL 24h | `core/run/RunCancelFlag.java:26-44` |
| loop 轮询 | `checkExternalCancel()` 每 2000ms（`L:204`）查一次 Redis；命中 → `externallyCancelled=true`、`cancelRequested=true`、`gate.cancel()` | `L:416-435` |
| 检查点 | `isCancelled()` 被调用在：每轮迭代条件、流式 sink 回调、backend 批次后、`persist()`/`saveHot()` 内、`complete()`/`fail()` 开头、各等待循环条件 | 见各处 |
| 权威写 | `supervisor.cancel()`：**先** mark flag + `requestCancel`，**再**写 CANCELLED + `run.cancelled{usage}` + persist + saveHot + `threadStore.clearActive`；本地无 handle 才自己投影 transcript | `S:601-634` |
| 级联 | cancel 之后无论父是否已终态，都 `selectByParentRunId` 递归 cancel 子 run | `S:635-644` |
| 收敛 | `onLoopExit` 若 flag 仍被标记且 run 非终态 → 补写 CANCELLED | `S:667-681` |
| 防复活 | loop 里 `persist()`/`saveHot()` 在 `isCancelled()` 时 no-op | `L:3039-3044`、`L:3047-3050` |

---

## 6. 并发与线程模型

### 6.1 阻塞点清单与 TS 中的替代

| Java 阻塞点 | 位置 | 语义 | TS 替代 |
|---|---|---|---|
| `gate.await(pollMs)`（`BlockingQueue.poll(timeout)`） | `ResumeGate.java:21-30` | 超时返回 null，取消返回 marker | `await Promise.race([queuePromise, sleep(ms), cancelPromise])`，或 `AbortSignal.timeout()` + 一个 resolve 队列 |
| `dispatchWaitForPending` 的 1s 轮询 | `L:1763` | 每秒醒来查取消/deadline | 纯事件驱动：`await nextResumeOrCancel()`，用 `setTimeout` 只做 deadline 兜底 |
| `waitForBudgetGrant` 的 1s 轮询 | `L:1927` | 同上 | 同上 |
| `planApprovalWait` 的 1s 轮询 | `L:2575` | 同上 | 同上 |
| `parkForChildren` 的 500ms 轮询（`CHILD_PARK_POLL_MS`） | `L:2322` | 子 run 事件 + 取消 + 等待预算 | 子 run 完成时 resolve 的 Promise（客户端本来就分别 stream 每个子 run）+ deadline timer |
| `future.get(remaining, ms)` 工具超时 | `L:1608` | 单批内逐 future 等，deadline 共享 | `Promise.race([toolPromise, timeout(ms)])`；注意 deadline 是**整批共享**的，不是每工具一份 |
| `toolExecutor.submit` | `L:1587` | 线程池 | `Promise.allSettled` + 手写并发闸（`maxParallel`） |
| `eventLog` 的异步镜像线程 + `LinkedBlockingQueue` | `E:52-59`、`E:273-313` | 单线程批量落冷层 | 客户端不需要；若保留「本地事件镜像」则用一个串行 async queue + 微批 flush |
| `emit` 内 `redis ZSET add`（同步） | `L:3026-3032` | 每个事件一次同步写 | 客户端是本地内存/IndexedDB 写，天然同步；若走 IndexedDB 需保证 append 顺序（单写者） |
| SSE `subscription.poll(1000)` | `RS:151` | 一个线程一条流 | 客户端 `fetch` + `ReadableStream` reader `await`，无轮询 |
| `Thread.sleep` | 无（全部走 gate/queue 超时） | — | — |

关键差别：**Java 用「阻塞线程 + 轮询超时」模拟异步；TS 是单线程事件循环，轮询会阻塞所有并发 run 的推进**。移植时这些 `await(1000)` 必须变成「等待 Promise（resume/cancel/child-settled）+ 单独的 deadline timer」，否则一个 run 的 park 会拖住其它 run 的 UI 更新。

### 6.2 flush 与可见性

| 语义 | Java 实现 | 移植注意 |
|---|---|---|
| 「先持久化，再宣告挂起」 | `pauseForPendingTools` 顺序：改状态 → saveCheckpoint → persist → saveHot(true) → emit | 顺序必须保留；客户端里 emit 就是 dispatch 到 reducer，持久化是 IndexedDB/内存写，仍然要 await 完再 dispatch |
| 挂起宣告前必须让 **run view** 可见 pending | `run.setPendingToolCalls(...)` 在 emit 之前（`L:1673`） | 客户端 reducer 里 pendingTools 必须早于 `tool.requested` 生效 |
| 工具结果应用后强制热写 | `saveHot(true)`（`L:1803`） | 客户端 resume 后立刻读 run view 判断批次是否被确认，节流会读到旧状态 |
| assistantText 节流 1s | `saveHot(false)` + `assistantFlushIntervalMs` | 客户端可保留同样节流，避免每 token 一次持久化 |
| 事件 seq 单调且连续 | 单写者（loop 线程）+ AtomicLong | 客户端单 run 单写者即可，但**子 run 各自独立 seq** |
| 跨实例可见性 | 每实例内存订阅 + `lastSeq` 高水位探测（`RS:151-177`） | 客户端只有本地，无需；但**多标签页**会重新引入这个问题（见 §9） |

### 6.3 同一 run 单线程保证

- 一个 run 一个 executor 线程，loop 是同步 `Runnable`（`L:67-71`、`S:855-882`）。
- 所有 `checkpoint.messages` 的写入都在 loop 线程：中间用户消息先入 `ConcurrentLinkedQueue`，由 loop 在安全边界 `adoptPendingUserTurns()` 采纳（`L:307-315`）。注释解释了为什么不能在到达时直接写入：插在 assistant 的 `tool_calls` 与 `tool` 结果之间会让对话对 provider 非法。
- `pendingUserTurns` 与 `acceptingUserTurns` 共用 `userTurnLock`（`L:317-326`），保证「消息要么入队并被采纳，要么被拒、由调用方新起 run」。
- 队列上限 8（`MAX_QUEUED_USER_TURNS`，`L:305`）；`ResumeGate` 队列上限 8（`ResumeGate.java:16`）。
- `activeDelegations` 是普通 `LinkedHashMap`，只在 loop 线程访问（`L:274-275`）；`Delegation.terminal`/`delivered` 是 volatile。
- `run.status` 被 loop 与 supervisor 两方写，但 supervisor 的写发生在 cancel（有 Redis flag 前置）与 create 阶段，且 loop 侧有 `isTerminal()`/`isCancelled()` 双闸。

---

## 7. 后端工具清单与依赖

全部实现 `BackendTool`（`core/tool/BackendTool.java:9-15`），由 `ToolGateway` 构造时注入 `List<BackendTool>` 收进 `LinkedHashMap`（`ToolGateway.java:34-43`）；`backendSpecs()` 再并上 `RemoteSkillRegistry.liveTools()`（远程技能）（`:46-57`）。

端口：`tools` 数组 = client tools（`teamOnly` 且非 team run 时跳过）+ backend specs（同规则）；为空返回 null（`ToolGateway.java:80-104`）。OpenAI 形状 `{type:"function", function:{name, description, parameters}}`（`:136-146`），用独立 `ObjectWriter` 保留数字类型（`:26-27`）。

| 工具 | readOnly | 作用 | 依赖服务 | 源 |
|---|---|---|---|---|
| `web_search` | ✅ | Tavily 兼容搜索（`api_url` 默认 `https://api.tavily.com/search`），返回 `{query,count,results[{title,url,content}]}`；`maxResults` 夹在 `[1, maxResultsLimit=20]` | `AgentCoreProperties.skill.webSearch`（apiKey/enabled/timeout）；`WebClient` | `WebSearchTool.java:44-104` |
| `web_fetch` | ✅ | Jsoup GET + `body().text()`，截断到 `maxContentLength=50000`，返回 `{url,title,content,length}`；只接受 `http(s)://` | `properties.skill.webFetch`（timeout=15） | `WebFetchTool.java:39-66` |
| `remember` | ❌ | 存一条长期记忆（type/importance/tags/scope，scope=auto 按 page>space>user） | `MemoryStore`（`agent_long_memory`） | `RememberTool.java` |
| `recall_memory` | ✅ | 按作用域 + 关键词/标签 + 重要性/时间检索，默认 5 条 | `MemoryStore` | `RecallMemoryTool.java` |
| `forget_memory` | ❌ | 删除自己的一条记忆 | `MemoryStore` | `ForgetMemoryTool.java` |
| `get_scratchpad` | ✅ | 读工作记忆草稿 | 无（`ToolContext.scratchpad`） | `GetScratchpadTool.java` |
| `update_scratchpad` | ❌ | `replace`/`append` 写草稿 | 无 | `UpdateScratchpadTool.java` |
| `get_run_state` | ✅ | 返回 runId / step / mode / scratchpad | 无 | `GetRunStateTool.java` |
| `update_todos` | ✅ | **整表覆盖**任务清单；`normalize`（去空标题、状态归一、id 补齐并去重 `t1/t1-2`）；上限 30 条、标题 300 字符；**副作用**：写 `sessionTaskRecorder`（`agent_session_task` 跨会话索引） | `SessionTaskRecorder`（可空，失败吞掉） | `UpdateTodosTool.java:68-145` |
| `present_plan` | ✅ | **只声明**；实际由 loop 拦截（plan 模式）（`L:838-841`） | 无 | `PresentPlanTool.java` |
| `delegate` | ❌ | **只声明**；`execute` 直接抛异常，loop 拦截（`DelegateTool.java:42-46`） | `Delegator` → supervisor | `DelegateTool.java` |
| `wait_for_children` | ✅ | **只声明**；loop 拦截（`L:851-857`） | `Delegator` | `WaitForChildrenTool.java` |
| `save_conversation_as_skill` | ❌ | 把当前会话提炼成可复用个人 Skill；会话/身份从可信上下文读，无参数 | `SavedSkillService`（`ObjectProvider`，可缺省） | `SaveConversationAsSkillTool.java:29-48` |
| `team_spawn` | ❌ | `teamOnly`；创建团队成员 run（role ∈ researcher/coder/reviewer/custom，maxSteps 默认 50 上限 200），立即返回 | `TeamStore` + `TeamService.startTask` | `TeamSpawnTool.java` |
| `team_publish` | ❌ | `teamOnly`；向团队总线发布（`to`/`type`/`payload`/`key` 幂等） | `TeamService`（`agent_team_event`） | `TeamPublishTool.java` |
| `team_inbox` | ✅ | `teamOnly`；读总线消息（`sinceId`/`limit` 默认 20 上限 50），不改投递状态 | `TeamStore` | `TeamInboxTool.java` |

**不在 builtin 里的「工具」**（loop 自己实现的伪工具）：`present_plan` / `delegate` / `wait_for_children` 三者由 loop 分流，绕过 `ToolGateway.executeBackend`。

**远端技能**：`RemoteSkillRegistry.liveTools()` / `.find(name)` 与 builtin 一起进 `backendTool(name)` 查找（`ToolGateway.java:59-65`）；心跳 `staleMs=90_000`、调用超时 30s（`P:318-320`）。

---

## 8. 移植分解

### 8.1 建议的 TS 模块边界 ↔ Java 对应物

| TS 模块（建议） | 对应 Java | 职责 | 备注 |
|---|---|---|---|
| `run/state-machine.ts` | `RunStatus`、`RunView` | 状态枚举、`isTerminal/isActive`、合法迁移校验 | 纯函数，可单测 |
| `run/types.ts` | `AgentRun`、`RunView`、`PendingToolCall`、`TodoItem` | 数据结构 | 客户端已有 `types.ts:78-127` |
| `run/commands.ts` | `CreateRunCommand` | 创建命令 | 已有 `CreateRunInput` (`types.ts:127`) |
| `run/supervisor.ts` | `DefaultRunSupervisor` | create/get/resume/cancel/reconcile 的编排 | 服务端版只剩「远端调用 + 本地 loop 池」 |
| `loop/agent-loop.ts` | `AgentLoop`（3198 行） | 主循环 | 建议再拆：`iteration.ts` / `tool-routing.ts` / `delegation.ts` / `suspension.ts` |
| `loop/checkpoint.ts` | `Checkpoint`、`CheckpointStore`、`DefaultCheckpointStore` | 快照读写（本地单写者） | |
| `loop/resume-gate.ts` | `ResumeGate`、`ResumePayload` | 挂起/恢复的会合点 | TS 用 Promise 队列，不是 BlockingQueue |
| `loop/tool-name-recovery.ts` | `resolveToolName` / `nearestToolNames` / `unknownToolMessage`（`L:1140-1555`） | 工具名纠正 + 建议 | **客户端已有** `packages/common/src/ai/agent/tool-name-recovery.ts`，两处必须一致（`L:1235-1237` 明确要求） |
| `loop/tool-batch.ts` | `executeBackend` / `executeBackendBatch` | 分批 + 并发 + 超时 | 客户端已有 `tool-batch.ts`（目前的职责是 pending ack 看门狗，语义不同，需扩展） |
| `loop/client-tools.ts` | `prepareFrontendCalls` / `pauseForPendingTools` / `dispatchWaitForPending` / `applyToolResults` | 前端工具挂起/恢复 | 客户端已有 `tool-executor.ts` / `use-pending-tools.ts` |
| `loop/approval.ts` | `planApprovalFlow` / `planApprovalWait` / `planGateBlocks*` | 计划审批 + plan 门禁 | |
| `loop/budget.ts` | `suspendBudget` / `waitForBudgetGrant` | 步数预算 | |
| `loop/delegation.ts` | `spawnDelegations` / `tickDelegations` / `deliverChildResults` / `deliverChildNotifications` / `parkForChildren` / `serveChildWaits` / `rebuildDelegations` | 子 agent | 客户端已有 `sub-run-worker.ts`（560 行，子 run 的 driver），父侧 park/serve 需要新建 |
| `loop/compaction.ts` | `ContextManager.assemble`（L1/L2/L3） | 上下文压缩 | 见 §9 的判断 |
| `loop/events.ts` | `RunEvents` | payload 工厂 = 协议唯一真相 | 客户端已有 `events.ts`（解析）+ `types.ts:412-441`（union） |
| `loop/sse.ts` | `RunStreamer` | SSE 消费 + 连续性校验 | 客户端已有 `events.ts` 的流解析；**服务端的 `replayDurable` 连续性逻辑在纯客户端里消失** |
| `tools/builtin/*.ts` | `core/tool/builtin/*` | 每个工具一个文件 | `web_fetch` 在浏览器受 CORS 限制；`web_search` 需 API key（见 §9） |
| `persistence/*` | `RunStore` + `CheckpointStore` | 本地持久化 | 客户端已有 `persistence.ts` |

### 8.2 最容易被漏掉的隐式行为（清单）

按「漏了会出什么 bug」排序：

1. **工具名恢复**（`L:830`、`L:1140-1196`）：三级解析（精确 → 归一化唯一 → 去掉命名空间前缀段后唯一）+ 最后的有序子序列模糊匹配（要求 `coverage≥0.5`，单词匹配要 ≥2 个或 1 个长词且 `coverage≥0.6`）。歧义**永不解析**（两个都像就失败）。`unknownToolMessage` 还要给 3 个最近候选。客户端已有同名模块，**两边必须同步改**（`L:1235-1237` 明确写着「两处必须接受同样的形状」）。
2. **截断续写 nudge**（`L:752-775`）：`length/max_tokens/max_output_tokens` **不是**完成；上限 3 次；nudge 用 `role=user, name=__nudge__`（不用 system，因为只接受开头 system 的 provider 会 400；name 标记让它不被投影进会话）。
3. **未完成 todo 的 nudge**（`L:534-584`、`L:801-807`）：上限 2 次，且**同一份开放清单只 nudge 一次**（`todoKey` = `id:status|` 串）——模型原地不动是「卡住」不是「忘了」，第二次相同 nudge 只烧一步。`noTools` 与 plan 模式不 nudge。
4. **空文本/重复文本重试**：Java 侧没有「空文本重试」逻辑；只有**截断**重试（上一条）。若 TS 里要加重试，属于新增行为，不是移植。**未确认**：`LlmGateway` 内部是否有空响应重试——本次未读 gateway 实现。
5. **todo 去重与归一**（`UpdateTodosTool.normalize`）：空标题丢弃、状态归一（`done/complete/finished`→completed 等）、id 冲突改 `t{i+1}`/`t{i+1}-{n}`、上限 30 条、标题 300 字符。**这是工具内的行为，不在 loop 里**——只移植 loop 会漏掉它。
6. **delegation 重建**（`L:2010-2039`）：`delegations` 记录 + **旧格式兼容**（从 pending 调用里反推）+ 已终态子 run 的 pending 清理 + `synthesizeTerminal`。漏掉会出现「子 run 已完成但父永远等」。
7. **子 run 文本重建**（`L:2042-2068`）：`assistantText` 为空时翻子 run 事件日志拼 `text.delta`。冷恢复（Redis 淘汰）时这是唯一来源。
8. **`requestedAt` 重写**（`L:1701-1704`）与**deadline 锚定最早 requestedAt**（`L:1750-1754`）：两处配合才能让「持久化慢」不吞掉客户端窗口、让「崩溃重建」不重启时钟。
9. **强制热写 `saveHot(true)`** 的 8 个点（`L:1708`、`L:1803`、`L:1851`、`L:2305`、`L:2568`、`L:2624`、`L:2644`、`L:2661`）：客户端 resume/审批后立刻读 run view，节流会读到旧状态。
10. **`__nudge__` / `__agent_vision` 两个特殊 name**（`__nudge__` = `ContextManager.SYSTEM_NUDGE_NAME`，`ContextManager.java:377`；`__agent_vision` = `L:2838`）：前者不投影进会话日志，后者的 base64 在快照前必须剥离（`L:2841-2851`）。
11. **`inputMessageCount` 边界**（`L:1073-1076`）：在 volatile tail **之后**计数，否则会话投影会把注入上下文当成 run 输出。
12. **延迟工具冻结**（`P:232` 默认 true）：`tools` 数组整轮字节不变；schema 只在首次调用后随结果返回（`L:2898-2914`）。若 TS 版「首次调用就加进 tools」，每次都会打掉 provider 前缀缓存。
13. **`tool.requested` 先于任何 `tool.completed`**（`L:1592-1597`）：同批全部 requested 先发，完成按 future 顺序逐个发。乱序会让客户端的步骤带错位。
14. **前端挂起顺序**：pending 集合先可见 → 持久化 → emit（`L:1670-1722`）。反过来就是「客户端丢掉批次、run 等到超时」的历史故障。
15. **`client_detached` 不是失败**（`L:1838-1853`、`S:682-691`、`S:746-753`）：不 fail、不清 pending、reconcile 跳过它。
16. **resume 的三种 no-op/失败语义**（`S:449-526`）：已应用 → `true`；早于挂起可见 → 入队；没人等 → `false`。TS 版若统一返回 `true`，审批/预算授予会静默丢失。
17. **取消必须先置 flag 再写状态**（`S:608-624`，双向：本地 gate + Redis flag）。
18. **`parkForChildren` 不发假挂起**（`L:2294-2296`）：没有未 settled 的子 run 就直接返回，否则 UI 会闪一次 SUSPENDED。
19. **委派超时后要 `dropChildPendingTools`**（`L:2129`、`L:2237`、`L:2539-2542`）：否则客户端的子 run 步骤带永远显示「running」。
20. **`wait_for_children` 的 delivered 语义**（`L:2464-2477`）：已经以后台通知交付过的子 run，再被 wait 到只返回 `{status:"delivered"}`，不重复给结果。
21. **plan 门禁的两个版本**（`L:2862-2876`）：backend 用 `BackendTool.spec().isReadOnly`，client 用 `clientSpec(name).isReadOnly`；`spec==null` 一律视为「非只读」→ 拒。
22. **`feedback` 的 JSON 转义只有 `\` 与 `"`**（`L:3192-3197`）：换行不转义。移植时若用 `JSON.stringify` 会改变字节（可能更好，但要与契约对齐）。
23. **图片绝不过线**（`L:1620-1624`、`L:2765-2768`）：事件里只有 `{ok, images:N, note}`。

---

## 9. 存算分离后：哪些必须留在服务端

### 9.1 判断标准

三条硬性依据：

1. **跨用户/跨设备的共享事实**——seq 分配、run 行、事件冷层、会话规范日志。
2. **必须排他的资源**——租约、配额、计费、并发上限。
3. **不属于客户端的能力**——服务端只跑的后端工具（`web_search` 的 API key、记忆库、团队总线）、定时/事件触发的 run（goal、team）。

### 9.2 必须留在服务端

| 逻辑 | 理由（代码依据） |
|---|---|
| **run 行的权威状态 + 终态写** | `cancel` 是跨实例的权威写（`S:601-645`）；`agent_run` 是 `reconcile`、管理端用量（`AdminAiUsageController`）、权益计费的数据源 |
| **seq 分配** | 虽然实现只是进程内 AtomicLong（`E:45`），但**它是客户端续传的契约**：`afterSeq` 语义、`uk_run_seq` 唯一键、冷热回放都依赖它连续（`S7:51`、`E:126-152`）。若把 seq 交给客户端，多设备同时打开同一会话就会分叉，且 `agent_run_event` 无法再作为回放源 |
| **租约（RunLease）** | 跨实例 fencing，一次只有一个 owner（`RunLease.java:10-13`、`S:855-859`、`S:769-799`）。纯客户端没有这个东西，多标签页 + 服务端 goal/team run 会同时驱动同一 run |
| **配额/计费** | 租户速率、并发、权益日 run 数、月度积分、**run 中途的 `creditGuard`**（`RunQuota.java:48-117`、`L:738-740`）。客户端可伪造，必须服务端裁决 |
| **goal / team 派发的 run** | `host=server`、不依赖客户端在线（CLAUDE.md 的 Goal/Team 章节；`GoalDispatcher` / `TeamDispatcher` 用 `supervisor.create`）。这些 run 的 loop 只能跑在服务端 |
| **会话语义（transcript projection / thread summary / 长期记忆）** | `SessionTranscriptProjector.prepareHistory` + `agent_chat_session.model_messages_json` 是模型上下文的唯一来源（`S:218-235`）；`ThreadSummarizer` / `ProfileExtractionService` 在 `onLoopExit` 里异步跑（`S:713-718`）。放到客户端就丢了跨设备连续性 |
| **事件冷层与裁剪** | `agent_run_event` 是 Redis TTL/裁剪后的回放兜底（`E:141-152`、`E:350-367`）。客户端本地存储没有跨设备权威性 |
| **跨实例取消标记** | `RunCancelFlag`（Redis）解决「cancel 请求打到不拥有 loop 的实例」（`RunCancelFlag.java:9-21`）。纯客户端无此问题，但只要服务端还有 goal/team/后台 run，这个标记仍然必要 |
| **工具调用账本（`agent_tool_call`）与服务端表单收件箱** | 注释明确「服务端拥有 ledger，客户端只需要决定 execute/resume/ask」（`packages/common/src/ai/agent/runtime-state.ts:1-8`、`S48`） |

### 9.3 可以（也应该）放到客户端

| 逻辑 | 理由 |
|---|---|
| **LLM 流式推理本身 + `text.delta`/`reasoning.delta` 的产生** | 无共享状态；放客户端省一次服务端线程与网络跳数。前提：API key 不能下发 → **需要服务端做 token 代理或短期凭证**（这是移植的前置决策，代码里目前是服务端直连，见 `LlmGateway`，本次未细读） |
| **工具批次调度、并发上限、单批 deadline** | 纯执行策略（`L:1570-1634`），无跨 run 共享；`maxParallel`/`timeoutSeconds` 可配置下发 |
| **前端工具的执行**（本来就在客户端） | `prepareFrontendCalls`/`pauseForPendingTools`/`applyToolResults` 的**状态机**可搬；但「pending 集合可见性」要与本地 reducer 顺序对齐（§6.2） |
| **checkpoint 的本地写 + 恢复** | 单写者、单 run 私有。但**必须保留一份服务端/可同步副本**用于跨设备 attach（否则换设备就丢 pending 调用） |
| **plan 审批、预算续跑的挂起/恢复状态机** | 纯 run 内状态；决定权仍在用户（UI） |
| **子 run 的驱动（`sub-run-worker.ts`）** | 客户端已经在做：子 run 自己的前端工具由客户端直接 stream + resume（`sub-run-worker.ts` 头注释），父侧只需 `parkForChildren`/`serveChildWaits` 的等价物 |
| **工具名恢复、nudge 文案与计数、todo 归一** | 纯函数，无共享状态；但**必须与服务端版本保持一致**（`L:1235-1237`） |
| **上下文压缩（`ContextManager.assemble` 的 L1/L2/L3）** | 纯函数，输入只有 messages + toolsJson；放客户端减少往返。**但压缩摘要有跨 run 复用缓存**（`CompactionSummaryStore` + Redis，`ContextManager.java:881-888`），那部分要留在服务端或接受重复计算 |

### 9.4 灰色地带（需要决策，不是纯技术）

| 项 | 留服务端 | 放客户端 |
|---|---|---|
| **后端工具**（web_search / web_fetch / memory / save_skill） | API key 与配额必须服务端；`web_fetch` 在浏览器受 CORS 限制 | 由客户端代理调用服务端 endpoint，loop 仍在客户端 → 需要设计「远程工具调用」协议（Java 里 `BackendTool.execute` 是进程内调用，没有这个协议） |
| **子 agent 的 spawn** | `createChild` 涉及配额、租约、父 run 关联（`S:279-362`） | 若子 run 也全客户端化，父子关系需要新的本地注册表；且失去「关掉页面子 agent 继续跑」 |
| **`client_detached` 的 180s 窗口** | 服务端用它判断「客户端是不是走了」（`P:111`） | 纯客户端里这个状态没有意义（页面关掉 loop 就没了），需要重新定义「恢复」 |
| **事件日志的 `maxEventsPerRun=2000` 裁剪** | 防止 Redis 无界增长 | 客户端 IndexedDB 也需要配额策略，但阈值可不同 |

### 9.5 结论（一句话）

**执行（loop / 工具调度 / 挂起恢复）可以客户端化；事实与裁决（run 状态、seq、租约、配额、会话规范日志、跨设备恢复、goal/team/后台 run）必须服务端化。** 最危险的不是搬 loop，而是搬完之后出现**两个权威**：客户端 loop 写了本地终态、服务端 `reconcile` 又从 checkpoint 重建一次。移植必须同时定义「谁写终态」和「哪些 run 由谁托管」，否则 §1.3 的迁移表在两个执行器之间会互相打架。

---

## 10. 遗留未确认项

1. `LlmGateway` 内部的重试/空响应处理细节——本次未读 `core/llm/LlmGateway.java`，只知道 loop 侧把 `LlmTimeoutException` 映射为 `llm_timeout`（`L:953-955`）。
2. `SessionTranscriptProjector.prepareHistory` / `onRunTerminal` 的完整投影规则——未读。
3. `MemoryStore` / `RemoteSkillRegistry` 的存储实现（Redis/MySQL 细节）——未读。
4. 多标签页并发同一 run 的现状：服务端有租约但客户端没有；客户端 `persistence.ts` 是否有跨标签页互斥——未确认。
5. `agent.tool.max-parallel` 与 provider 并发闸（`LlmConcurrencyGate`）的交互——未读 gate。