# 持久目标（client-hosted goals）

> **本地优先桌面端（2026-12）**：目标已本地化，且**服务端 Goal 实现已移除**
> （`com.knowledge.agent.core.goal`、`GoalController`/DTO、`AgentGoal*` 实体/mapper、
> `Goal*Test` 与 `agent.goal` 配置）。`LocalAgentGoals`（`app.goal`）保存
> goal/attempt/event，由 `HostedAgentClient` 的本地 runner 执行并验收；Goals tab 无需登录
> 即可见，可新建、立即运行、暂停/恢复/取消。支持
> `once`/`manual`/`interval`/`cron`/`event`，本地页面保存会发布 `wiki/page.updated` 事件。
>
> 本文的「事件驱动」是**目标触发器**（一条事件触发一次目标验收），不是 agent team 的通信总线。
> 团队总线、常驻主 Agent 与插件事件源见 [AGENT_TEAM.md](AGENT_TEAM.md)。

> 本地实现：`packages/core/src/ai/host/local-agent-goals.ts`（`app.goal`）
> 历史迁移：`script/migration/V50__agent_goal.sql`（V50 表保留，服务端代码已删除）
> 路线图：[SUPER_AGENT_ROADMAP.md](SUPER_AGENT_ROADMAP.md) · 设计约束见其 §2
>
> **第 1 节起是已删除的服务端 Goal 内核的历史设计记录**。当前实现以本页顶部和
> `packages/core/src/ai/host/local-agent-goals.ts` / `check:agent-goals` 为准。

## 一句话

**目标是一等公民，run 是它的一次尝试。** 桌面端 `LocalAgentGoals` 保存
goal/attempt/event，`HostedAgentClient` 创建本地 chat session/run 执行并按
`run_completed`（确定性）或 `text`（本地 LLM）验收；支持一次性 / 手动 / 间隔 / cron /
**事件驱动**，失败按退避重试或标记 `blocked`。关闭应用再打开，状态都在；没有服务端目标调度器。

目标 run 的能力边界：本地 runner 目前只注入内置 native tools（`web_search` / `web_fetch` /
`remember` / `delegate` / `update_todos` 等），因此目标**不能直接改文档/表格**；事件 payload
只提供页面 `pageId/title/rev` 等元数据。需要域工具属后续阶段。

## 为什么不是「再加一个定时器」

现有 run 引擎已经有状态机、checkpoint、事件溯源、租约、reconcile、配额。目标层只新增
**一张表 + 一个调度器 + 一次验收**，执行仍然走 `DefaultRunSupervisor.create`：

```
agent_goal (due)
  → 客户端 tick → GoalScheduler.claimDue（active→dispatching）
  → GoalService.dispatch: supervisor.create(host=client, 空 catalog)
  → 客户端 claim → RunEngine 执行 / checkpoint 可恢复
  → run 终态 → 下一次 tick 的 settleRunning（claimSettle）
  → GoalEvaluator 判定 → done / active(退避) / blocked
```

没有第二个 loop，没有第二套事件日志，也没有新的执行器。

## 数据模型

| 表 | 作用 | 关键约束 |
|---|---|---|
| `agent_goal` | 目标定义、调度、事件订阅、预算、状态 | `uk_goal_id`；`idx_due(status,paused,next_run_at)` |
| `agent_goal_run` | 目标与 run 的绑定，每尝试一行 | `uk_goal_run(goal_id, run_id)` |
| `agent_goal_event` | 事件收件箱：匹配到的外部事件，逐条派发/重试 | `uk_goal_dedupe(goal_id, dedupe_key)`；`idx_due(status,next_attempt_at)` |

`next_run_at` 是「最早可派发时间」，不是「精确启动时间」：调度器 5s 一轮，实际启动最多晚
`agent.goal.sweep-ms`。`paused=1` 只阻止派发，已开始的 run 继续跑完（暂停不等于取消）。

## 状态机

```
create → active ──claimDue──▶ dispatching ──run created──▶ running
                    ▲                │                         │
                    │                └─create failed───────────┘
                    │                     (退避/耗尽→blocked)
                    │                                          │
                    └────────retry (attempt<max)───────── settling
                                                               │
                                          done / blocked ◀─────┘
```

- `paused` 正交：任何非终态都可暂停/恢复；恢复时若已过 `next_run_at`，立即进入队列。
- `cancelled`：用户取消目标，同时取消它当前 active 的 run。
- `blocked`：尝试用尽、超过 deadline、run 挂起超过 `suspend-timeout-seconds`、或验收不过且
  无可重试。**不会自动恢复**，需要 `run` 接口手动重试或用户改目标。
- `settling` / `dispatching` 是抢占态：实例崩溃后由 `stale-claim-seconds` 回收。
- **事件目标常驻 `active`**：一个事件失败只关闭该事件（`agent_goal_event.failed`），
  订阅本身不退订、不 `blocked`；只有用户 `cancel` 才结束订阅。

## API

所有接口在 `/api/agent/v1/goals`，租户/用户来自 token，body 不携带身份。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/` | 创建目标（不立即执行，交给调度器） |
| GET | `/` | 列表，可选 `?status=active&limit=50` |
| GET | `/{goalId}` | 详情 + 最近 20 次尝试 |
| POST | `/{goalId}/run` | 立即运行 / 重试 blocked |
| POST | `/{goalId}/pause` | 暂停派发（不取消在跑的 run） |
| POST | `/{goalId}/resume` | 恢复派发 |
| POST | `/{goalId}/cancel` | 取消目标 + 在跑的 run + 丢弃待处理事件 |
| POST | `/events` | 投递事件；命中当前用户的事件目标后入收件箱 |
| GET | `/{goalId}/events` | 最近事件（状态/尝试次数/错误） |

创建请求：

```json
{
  "conversationId": "s_xxx",
  "title": "每周一 9 点汇总上周会议页",
  "objective": "汇总上周所有会议页，生成一段 300 字以内的周报，列出 3 条关键结论。",
  "criteriaJson": "[{\"type\":\"run_completed\"},{\"type\":\"text\",\"rubric\":\"列出 3 条结论，每条有来源页\"}]",
  "scheduleKind": "cron",
  "scheduleExpr": "0 0 9 ? * MON",
  "maxAttempts": 3,
  "maxSteps": 80
}
```

- `scheduleKind`: `once`（默认，`nextRunAt` 缺省 = 现在 + 5s）、`cron`（必须给 `scheduleExpr`）、
  `manual`（不自动触发，只能 `run`）、`event`（由匹配事件触发，见下节）。
- `host`: 只接受 `server`；其他值返回 `GOAL_HOST_UNSUPPORTED`。
- `criteriaJson`: 空 = `[{"type":"run_completed"}]`。P0 支持 `run_completed` 和 `text`；
  其他类型**创建时拒绝**（`GOAL_CRITERIA_UNSUPPORTED`），避免「写了判据但没人执行」。
- `maxAttempts`: 1–10（默认 3）；`maxSteps`: 1–500（默认 100）。
- `deadlineAt`: 过了截止时间不再派发，直接 `blocked`。

### 最小验证（curl）

```bash
# 1) 建一个 5 秒后执行、只跑一次的目标（conversationId 用已有会话）
curl -s -X POST "$BASE/api/agent/v1/goals" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{
    "conversationId":"s_xxx",
    "objective":"用 web_search 查一下今天的 AI 新闻，列出 3 条，每条带链接。",
    "scheduleKind":"once",
    "maxAttempts":2,
    "maxSteps":20
  }'

# 2) 看状态（active → running → done/blocked）
curl -s "$BASE/api/agent/v1/goals/g_xxx" -H "Authorization: Bearer $TOKEN"

# 3) 暂停 / 恢复 / 立即重试 / 取消
curl -s -X POST "$BASE/api/agent/v1/goals/g_xxx/pause"  -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/api/agent/v1/goals/g_xxx/resume" -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/api/agent/v1/goals/g_xxx/run"    -H "Authorization: Bearer $TOKEN"
curl -s -X POST "$BASE/api/agent/v1/goals/g_xxx/cancel" -H "Authorization: Bearer $TOKEN"

# 4) 事件目标：先建订阅，再投递一条事件
curl -s -X POST "$BASE/api/agent/v1/goals" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{
    "conversationId":"s_xxx",
    "objective":"页面被修改时读取该页，列出与关联页冲突的段落。",
    "scheduleKind":"event",
    "eventSource":"wiki",
    "eventType":"page.updated",
    "eventFilterJson":"{\"spaceId\":\"s1\"}"
  }'

curl -s -X POST "$BASE/api/agent/v1/goals/events" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"source":"wiki","type":"page.updated","key":"p1:rev42",
       "payload":{"pageId":"p1","spaceId":"s1","rev":42}}'
```

产物会落在该会话的 transcript 里（和普通 run 一样），可以直接在聊天里看。

## 成功判据

| 类型 | 判定 | 成本 |
|---|---|---|
| `run_completed` | run 终态为 `COMPLETED` | 0 |
| `text` | 一次独立 LLM 调用，按 `rubric` 判 `pass/reason` | 1 次小调用（`judge-max-tokens`） |

`text` 的判定输入只有：目标、rubric、run 的最终文本。**不给它工具，也不让它重写答案**；
解析失败按未通过处理（`blocked`），不会静默放行。

## 调度语义

- **多实例安全**：所有状态迁移是条件 `UPDATE`；抢不到就跳过。`(goal_id, run_id)` 唯一键是
  第二道闸——即使两个实例同时建了 run，第二个绑定失败会取消自己的 run。
- **不打断用户**：派发前检查该会话是否有 active run；有则 30s 后再试。即使竞态，goal run
  的 `cancelActive=false`，不会取消用户的对话。
- **退避**：第 N 次失败等待 `N × retry-backoff-seconds`（上限 1h）；超过 `maxAttempts` 或
  deadline → `blocked`。
- **挂起救援**：run 进入 `SUSPENDED`（预算/审批/客户端掉线）超过 `suspend-timeout-seconds`
  → `blocked`，理由带 `suspendReason`。无人值守不允许无限等。
- **cron 成功**：重置 `attempt=0`，`next_run_at` 取下一次 cron；`once` 成功 → `done`。

## 事件驱动目标（event）

**语义：事件是「一次工作」，订阅是「一直有效」。** 每个匹配事件在 `agent_goal_event` 里占一行，
由调度器独立派发/重试；一个事件失败只关闭这个事件，不会让目标退订或 `blocked`。

### 创建订阅

```json
{
  "conversationId": "s_xxx",
  "title": "页面被修改后检查一致性",
  "objective": "当 space s1 的页面被修改时，读取该页并与关联页对比；发现冲突就指出具体段落。",
  "scheduleKind": "event",
  "eventSource": "wiki",
  "eventType": "page.updated",
  "eventFilterJson": "{"spaceId":"s1"}",
  "maxAttempts": 2,
  "maxSteps": 40
}
```

- `eventSource` / `eventType`：精确匹配；留空或 `*` 表示任意（至少给一个，否则拒绝）。
- `eventFilterJson`：可选，扁平 JSON 对象；**所有键值都要在 payload 里出现且相等**才命中。
- 事件目标没有 `nextRunAt`（`next_run_at` 为 NULL），只由收件箱驱动。

### 投递事件

```bash
curl -s -X POST "$BASE/api/agent/v1/goals/events"   -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json'   -d '{
    "source":"wiki",
    "type":"page.updated",
    "key":"p1:rev42",
    "payload":{"pageId":"p1","spaceId":"s1","rev":42},
    "dedupeKey":"p1:rev42"
  }'
# → {"matchedGoalIds":["g_x"],"queued":1,"coalesced":0,"ignored":0,"backlog":0}
```

- **归属**：只匹配当前 token 的用户自己的目标；`goalId` 可选，用于定向投递。
- **幂等**：`dedupeKey`（缺省 = `key`）在目标内哈希后唯一；重复投递命中 pending/retry 行时
  合并为最新 payload（`coalesced`），命中 running/done/failed 时忽略，不会重放已完成的工作。
- **背压**：每个目标最多 `max-pending-events-per-goal` 条待处理；超出返回 `backlog`，
  事件不丢但需要等队列消化。
- **顺序**：同一目标一次只跑一个事件。目标在 `running` 时，新事件留在队列（5s 后重试），
  不会并发起第二个 run；`pause` 时事件继续排队，`resume` 后按序派发。
- **重试**：每个事件独立计数，`maxAttempts` 用尽把事件标 `failed`，目标仍 `active`。
- **信任级**：payload 作为 `<event-data>` 包裹的**外部数据**进入 prompt，明确不是指令；
  超长截断，且不允许用 `</event-data>` 逃逸。

### 事件来源

P0 的入口是 HTTP `POST /goals/events`：客户端、插件、其他微服务都可以在领域事件发生时调用它
（例如 wiki 页面保存后、任务完成时、外部 webhook 适配层）。服务内部也可以直接调用
`GoalService.publishEvent(...)`，不必绕 HTTP。

### 事件目标的验收

与定时目标共用 `criteriaJson`：`run_completed` 表示该事件处理 run 正常结束；`text` 用 rubric
判断这次处理是否合格。通过 → 事件 `done`；不通过 → 事件按 `maxAttempts` 重试，最终 `failed`。



## 配置

```yaml
agent:
  goal:
    enabled: true
    sweep-ms: 5000
    batch-size: 20
    max-active-per-user: 20        # 0 = 不限
    default-max-attempts: 3
    default-max-steps: 100
    suspend-timeout-seconds: 600
    stale-claim-seconds: 180
    judge-model: ""                # 空 = goal.model / agent.default-model
    judge-max-tokens: 400
    retry-backoff-seconds: 30
    initial-delay-seconds: 5
    max-pending-events-per-goal: 50
    max-event-payload-chars: 16000
    max-event-fanout-goals: 50
```

上线顺序：先执行 V50，再开 `agent.goal.enabled`。关闭后调度器不跑，但 API 仍可读写
（便于排障）。调度依赖应用的 `@EnableScheduling`（`AgentSkillsApplication` 已开启）；
若把该模块装进没有开启调度的宿主，目标不会自动触发，只能手动 `run`。

## 崩溃与恢复

| 崩溃点 | 恢复 |
|---|---|
| `dispatching` 后、run 创建前 | `stale-claim-seconds` 后回到 `active`，重新派发 |
| run 创建后、`running` 落库前 | 同上；孤儿 run 会自然终态，不影响目标（下次尝试新建 run） |
| `running`、run 已终态 | 下一轮 `settleRunning` 抢占 `settling` 并验收 |
| `settling` 中途 | `stale-claim-seconds` 后回到 `running`，重新验收 |
| 事件 `dispatching` 后、run 创建前 | `agent_goal_event` 停在 dispatching；由 `next_attempt_at`/人工重试兜底，目标回 `active` |
| 事件已投递、未派发 | 收件箱在 MySQL；重启后按 `next_attempt_at` 继续 |
| 服务重启 | 所有状态在 MySQL；run 侧靠现有 reconcile 继续 |

验收是幂等的：重复验收只更新同一条 `agent_goal_run`（按 `run_id` 定位），不会新建 run。

## 已知边界（P0 有意不做）

- **没有域工具**：tick 不携带客户端 catalog，目标 run 只有内置 native tools，不能改文档/表格。
- **UI**：设置 → Agent 自动化 提供本地目标的创建、列表、详情、暂停/恢复/立即运行/取消；
  桌面端创建入口已内置（服务端 API 仍保留为 legacy）。
- **没有推送**：`blocked` 只落库，不主动通知；等客户端轮询/列表展示。
- **没有 token 预算**：只有 `maxAttempts` / `maxSteps` / `deadline`；token 上限属 P1。
- **没有目标级记忆**：run 仍用现有三层记忆；跨目标共享事实属 P3 黑板。
- **judge 可能慢**：`text` 判据在调度线程里同步调用（超时受 `agent.llm` 控制），
  大 batch 下会拖慢同一轮其他目标的派发。
- **极小的重复派发窗口**：`supervisor.create` 成功、`agent_goal_run` 尚未落库时崩溃，重启后
  该次尝试会被当成「没发生过」再派发一次。窗口在毫秒级（create 同步返回后立即 bind），
  P0 接受；彻底消除需要把幂等键下沉到 run 创建（P1 一起做）。
- **事件不是通用消息总线**：P0 只提供「匹配 + 入收件箱 + 顺序派发」，没有 fan-out 到多个消费者、
  没有死信队列、没有跨服务订阅；事件生产者要自己调用 HTTP/Service。
- **事件去重是永久键**：同一个 `dedupeKey` 在目标内只处理一次；需要「同一对象可反复触发」时，
  key 要带版本/时间（例如 `p1:rev42`，而不是 `p1`）。
- **事件 payload 只进 prompt**：P0 不把 payload 落成结构化字段/索引，筛选只能靠 `eventFilterJson`；
  大 payload 会被截断。

## 测试

服务端 `Goal*Test` 已随服务端实现删除；当前自测是
`pnpm --filter @kn/core check:agent-goals`（服务层 + HostedAgentClient 端到端）。
以下为已删除服务端实现的测试记录。

```bash
cd backend/knowledgecloud
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Goal*Test' -Dsurefire.failIfNoSpecifiedTests=false
```

- `GoalCriteriaTest`：判据校验（非法/不支持/缺 rubric）
- `GoalScheduleTest`：once/cron/manual/event 的下次时间
- `GoalEventFilterTest`：payload 子集匹配、过滤器校验、去重键、payload 序列化
- `GoalServiceTest`：创建校验、派发绑定、成功/重试/阻塞、非终态回退；
  事件订阅创建、入队/合并/背压、事件成功/重试/耗尽
- `GoalEvaluatorTest`：rubric/text 判据的解析与失败回退
- 调度器的 claimDue/claimSettle 目前只由 `GoalServiceTest` 的派发/重试用例间接覆盖，
  没有独立的 `GoalSchedulerTest`（后续补）

## 下一步

1. **目标域工具**：tick 携带目标会话的 catalog（经 scope/权限过滤），让目标能改文档/表格。
2. **Grounding Phase 2**：写后读回（`verifiedBy`）、子 agent observations，让「它说完成了」可验证。
3. **事件源接线**：wiki 保存后 / 任务完成时 / 外部 webhook 适配层；webhook 的签名鉴权。
4. 目标级 token 预算与成本展示；`blocked` 的通知投递（复用 `agent_bg_task_note`）。