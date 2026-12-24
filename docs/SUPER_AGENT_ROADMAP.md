# Super Agent 路线图（B / C）

> 版本：v1（2026-12）。前置阅读：[agent-kernel-spec.md](agent-kernel-spec.md)、
> [AGENT_GROUNDING.md](AGENT_GROUNDING.md)、[AGENT_TASK_FRAMEWORK.md](AGENT_TASK_FRAMEWORK.md)、
> [AGENT_CHAT_SESSION_PERSISTENCE.md](AGENT_CHAT_SESSION_PERSISTENCE.md)。
>
> 本文回答一个问题：在**不重写现有 AgentCore** 的前提下，把「一次对话」升级成
> 「一个能自己跑完的目标」，再升级成「一个有手、有团队、有记性的数字员工」，
> 需要加什么、加在哪、按什么顺序加。

---

## 0. 实施状态（2026-12）

| 阶段 | 状态 | 落点 |
|---|---|---|
| **P0** server-hosted goal + 调度/事件 | ✅ 服务端实现已移除；改为客户端 `LocalAgentGoals` | `packages/core/src/ai/host/local-agent-goals.ts`、`app.goal`；V50 迁移表保留为历史；详见 [AGENT_GOALS.md](AGENT_GOALS.md) |
| **Team P0** 常驻主 Agent + 团队总线 | ✅ 已落地（本地优先改造后改为客户端 `LocalAgentTeams`；服务端 Team 已移除） | `packages/core/src/ai/host/local-agent-team.ts`、`app.team`、成员会话；详见 [AGENT_TEAM.md](AGENT_TEAM.md) |
| **P0b** client-hosted goal（能改文档） | 部分完成 | 目标已由客户端 `LocalAgentGoals` 执行/验收并接入 Goals UI；文档域工具（能改页面）尚未接入 |
| **P1** 证据平面 | 未开始 | `agent_observation` + effect 元数据 + guard |
| **P2** 世界之手 | 未开始 | sandbox / browser / MCP |
| **P3** 团队 | 未开始 | role + verifier + 黑板 |
| **P4** 学习与评估 | 未开始 | 记忆巩固 / 技能蒸馏 / eval |

> P0 实际字段比 §4.1 少：用 `max_attempts` / `max_steps` / `deadline_at` 表达预算，
> 没有 `budget_json` / `safety_json`（token 预算与安全白名单留到 P1）。这是有意的：
> 先让调度/恢复/验收闭环，再扩展预算模型。
>
> **2026-12 更新**：服务端 Goal 实现（V50 对应的 Java/mapper/HTTP/测试）已移除；下文
> server-hosted goal 的设计描述作为历史记录，当前实现见 `LocalAgentGoals` 与
> [AGENT_GOALS.md](AGENT_GOALS.md)。

## 1. 先把 B / C 定义成可验收的东西

| 代号 | 能力 | 用户可感知的验收（不是技术指标） |
|---|---|---|
| **B1** | 目标持久化 + 自主唤起 | 用户写下「每周一汇总上周所有会议页，生成周报页」，关掉应用，周一它自己跑完；重启电脑不丢 |
| **B2** | 可信的长程执行 | 它说「已改完 3 个页面」，点开证据能看到每一次写操作的 rev 和读回结果；说「做不到」时不会假装做完 |
| **B3** | 可干预的无人值守 | 跑偏了能暂停；危险动作前能拦住；预算/次数/截止时间到点自动停，并告诉用户卡在哪 |
| **C1** | 世界之手 | 能拉代码、跑测试、开浏览器查资料、调外部系统；不依赖用户开着某个页面 |
| **C2** | 团队 | 一个目标可以拆给多个角色并行做，有人专门验收，结论能交叉核对 |
| **C3** | 学习 | 同类目标第二次做明显更快/更准；失败经验会沉淀，不会重复踩坑 |
| **C4** | 可评估 | 每次改 prompt/换模型/加工具，都有一组固定任务证明「没变差」 |

**不是 B/C 的东西**（避免范围膨胀）：更花的聊天 UI、更多内置工具数量、更长的 system prompt、
把插件全部搬到服务端。

---

## 2. 三条硬约束（它们决定方案长什么样）

### 2.1 「手」有一半在客户端

一次 run 的工具目录由客户端在 `POST /runs` 时随请求带上（`CreateRunCommand.tools` /
`skillTools`），服务端只执行 backend tools。客户端不在线时，前端工具调用会把 run 挂成
`SUSPENDED/client_detached`（`AgentLoop.suspendForDetachedClient`）。

所以「无人值守」不是加一个 cron 就完了，必须先回答：**这次 run 的手从哪来？**

- **host = client**：目标由某台在线客户端认领，带着它的插件目录起 run。适合「改文档/操作应用」。
- **host = server**：服务端用自己的 backend tools（web、memory、delegate，以及 C1 新增的
  sandbox/browser/MCP）起 run。适合「查资料/跑代码/调外部系统」。
- **host = any**：谁先认领谁跑，能力不足时降级并说明。

这个字段会成为 `agent_goal.host`，也是 B 与 C 的分界线。

### 2.2 后端是 domain-blind 的

`AgentPrompts` 明确禁止后端知道页面、块、编辑器。这个决定要保住：**新增的「效果/证据」语义
必须由工具元数据声明，不能由后端硬编码领域动词**。否则 B2 会把领域知识重新漏回内核。

### 2.3 不要第二个引擎

run 状态机、checkpoint、事件溯源、租约、reconcile、配额都已经存在且有测试。B/C 的新东西
应该**长在这些机制上**：

- 目标 → 新的 `agent_goal` 表 + 调度器，**不是**新的 loop；
- 证据 → 现有 `tool.completed` 事件的扩展 + 一张 observation 表，**不是**新的日志系统；
- 团队 → 现有 `delegate` / 子 run + 角色字段，**不是**新的 agent 运行时；
- 唤醒 → 复用 `agent_bg_task_watch` / `agent_bg_task_note`（V47 已建表，尚无消费代码）。

---

## 3. 目标架构

```
┌─────────────────────────────── 现有 Run Kernel（不动）───────────────────────────────┐
│ AgentLoop · Checkpoint · EventLog · Supervisor · Lease · Reconcile · Quota          │
│ ToolGateway · ContextManager(三级压缩) · LlmGateway · Delegator · Memory/Profile     │
└───────────▲──────────────────────▲──────────────────────▲───────────────────────────┘
            │                      │                      │
┌───────────┴──────────┐ ┌─────────┴──────────┐ ┌─────────┴──────────────┐
│ Goal Plane (B1/B3)   │ │ Trust Plane (B2)    │ │ Hands / Team (C1/C2)   │
│ agent_goal           │ │ agent_observation   │ │ SandboxProvider        │
│ agent_goal_run       │ │ ToolSpec.effect     │ │ Browser sidecar        │
│ GoalDispatcher       │ │ evidence index      │ │ McpRegistry            │
│ GoalEvaluator        │ │ GroundingGuard      │ │ role + blackboard      │
│ host lease / notes   │ │ read-after-write    │ │ verifier run           │
└──────────────────────┘ └────────────────────┘ └────────────────────────┘
            │                      │                      │
            └──────────────┬───────┴──────────────────────┘
                           ▼
              Eval Plane (C4)：trajectory 回放 + 指标
```

一条主线的数据流：

```
goal 到点/被唤醒
  → GoalDispatcher 判定 host
      ├─ server：supervisor.create(backend-only catalog, goalId)
      └─ client：写 note → 在线 host 认领（lease）→ supervisor.create(带插件目录)
  → run 执行（现有 loop，checkpoint 每步落盘）
  → tool.completed 带 observation（target/rev/verified）
  → run 终态 → GoalEvaluator 按 success criteria 判定
      ├─ 达成 → done（沉淀记忆/技能草稿）
      ├─ 未达成且还有预算 → attempt+1，backoff 后再来
      └─ 需要人 → blocked + 通知（复用 notification / note）
```

---

## 4. 数据模型

### 4.1 V50：目标（B1）

```sql
CREATE TABLE agent_goal (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  goal_id       VARCHAR(64)  NOT NULL,
  tenant_id     BIGINT       NOT NULL,
  user_id       BIGINT       NOT NULL,
  conversation_id VARCHAR(128) NOT NULL,
  title         VARCHAR(512) NOT NULL,
  objective     TEXT         NOT NULL,          -- 自然语言目标
  criteria_json TEXT         NOT NULL,          -- 成功判据（见 §5.4）
  host          VARCHAR(16)  NOT NULL DEFAULT 'any',  -- client|server|any
  schedule_kind VARCHAR(16)  NOT NULL DEFAULT 'once', -- once|cron|manual|event
  schedule_expr VARCHAR(128) DEFAULT NULL,      -- cron
  event_source  VARCHAR(64)  DEFAULT NULL,      -- event：来源（空/* = 任意）
  event_type    VARCHAR(128) DEFAULT NULL,      -- event：类型（空/* = 任意）
  event_filter_json TEXT     DEFAULT NULL,      -- event：payload 子集匹配
  next_run_at   BIGINT       DEFAULT NULL,
  deadline_at   BIGINT       DEFAULT NULL,
  status        VARCHAR(24)  NOT NULL DEFAULT 'draft',
                -- draft|active|waiting_host|dispatching|running|blocked|done|failed|cancelled
  paused        TINYINT      NOT NULL DEFAULT 0,
  attempt       INT          NOT NULL DEFAULT 0,
  max_attempts  INT          NOT NULL DEFAULT 3,
  budget_json   TEXT         NOT NULL,          -- maxSteps/maxTokens/maxCost/maxWrites
  used_json     TEXT         NOT NULL,          -- 已消耗计数
  safety_json   TEXT         NOT NULL,          -- allowedTools/requireApproval
  lease_owner   VARCHAR(128) DEFAULT NULL,      -- host clientId
  lease_token_hash VARCHAR(64) DEFAULT NULL,
  lease_expires_at BIGINT    DEFAULT NULL,
  last_run_id   VARCHAR(64)  DEFAULT NULL,
  last_error    TEXT         DEFAULT NULL,
  created_at    BIGINT       NOT NULL,
  updated_at    BIGINT       NOT NULL,
  UNIQUE KEY uk_goal_id (goal_id),
  KEY idx_due (status, paused, next_run_at),
  KEY idx_owner (tenant_id, user_id, status, updated_at)
);

CREATE TABLE agent_goal_run (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  goal_id    VARCHAR(64) NOT NULL,
  run_id     VARCHAR(64) NOT NULL,
  attempt    INT         NOT NULL,
  outcome    VARCHAR(24) DEFAULT NULL,   -- done|failed|blocked|cancelled
  verdict_json TEXT      DEFAULT NULL,
  started_at BIGINT      NOT NULL,
  ended_at   BIGINT      DEFAULT NULL,
  UNIQUE KEY uk_goal_run (goal_id, run_id),
  KEY idx_run (run_id)
);

CREATE TABLE agent_goal_event (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_id    VARCHAR(64) NOT NULL,
  goal_id     VARCHAR(64) NOT NULL,
  tenant_id   BIGINT      NOT NULL,
  user_id     BIGINT      NOT NULL,
  source      VARCHAR(64) NOT NULL,
  type        VARCHAR(128) NOT NULL,
  event_key   VARCHAR(256) DEFAULT NULL,
  dedupe_key  VARCHAR(160) NOT NULL,
  payload_json TEXT       DEFAULT NULL,
  status      VARCHAR(16) NOT NULL DEFAULT 'pending',
              -- pending|dispatching|running|retry|done|failed|ignored
  attempt     INT         NOT NULL DEFAULT 1,
  next_attempt_at BIGINT  NOT NULL,
  run_id      VARCHAR(64) DEFAULT NULL,
  error       TEXT        DEFAULT NULL,
  received_at BIGINT      NOT NULL,
  updated_at  BIGINT      NOT NULL,
  UNIQUE KEY uk_goal_dedupe (goal_id, dedupe_key),
  KEY idx_due (status, next_attempt_at)
);
```

P0 不给 `agent_run` 加 `goal_id`/`role`：目标与 run 的绑定走 `agent_goal_run`，不侵入 run 表；
`role`（planner/executor/verifier）留到 P3 团队。

### 4.2 V51：证据（B2）

```sql
CREATE TABLE agent_observation (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  obs_id      VARCHAR(80) NOT NULL,          -- runId:callId
  run_id      VARCHAR(64) NOT NULL,
  goal_id     VARCHAR(64) DEFAULT NULL,
  owner_run_id VARCHAR(64) DEFAULT NULL,      -- 子 agent
  call_id     VARCHAR(64) NOT NULL,
  tool        VARCHAR(128) NOT NULL,
  effect_kind VARCHAR(16) NOT NULL,           -- read|write|execute|external
  status      VARCHAR(16) NOT NULL,           -- ok|error|uncertain
  target_json TEXT        DEFAULT NULL,       -- {kind,id,rev,title}
  trust       VARCHAR(16) NOT NULL DEFAULT 'tool', -- tool|user|external|memory|model
  digest      VARCHAR(64) DEFAULT NULL,       -- 结果 hash
  excerpt     VARCHAR(2048) DEFAULT NULL,
  verified_by VARCHAR(80) DEFAULT NULL,       -- 读回观测
  created_at  BIGINT       NOT NULL,
  UNIQUE KEY uk_obs (obs_id),
  KEY idx_run (run_id, created_at)
);
```

只存「对判断有用」的摘要，不存全量结果（全量在事件日志/checkpoint）。保留期跟 `agent_run_event`
一致（默认 30 天）。

### 4.3 复用而不是新建

- `agent_bg_task_watch` / `agent_bg_task_note`：目标唤醒的 outbox，已有表和租约字段；
  现在缺的是 `BgTaskStore` 的 note 方法、`/notes/pending` 消费端、`BgTaskWatchScheduler`。
- `agent_session_task`：目标的「任务清单」视图可直接复用，不新增 todo 表。
- `agent_thread`：目标会话的滚动摘要继续用。

---

## 5. 协议增量（全部向后兼容）

### 5.1 ToolSpec 增加 effect（客户端声明）

```ts
interface ToolEffect {
  kind: 'read' | 'write' | 'execute' | 'external'
  domain?: string          // document|page|file|web|command...
  targetKinds?: string[]
  highRisk?: boolean       // 写后读回 + 审批
}
```

- 客户端在 `tools[]` 里带上；老客户端不带 → `unknown`，guard **fail-open**，不误伤。
- 后端内置工具在 `ToolSpec` 上直接声明（`web_search` = external，sandbox = execute，memory = read/write）。
- 服务端只认 `kind`，不认领域词——保持 domain-blind。

### 5.2 工具结果 envelope

```ts
interface ToolExecutionResult {
  ok: boolean
  result?: unknown
  error?: string
  observation?: {
    target?: { kind: string; id: string; rev?: string }
    rev?: string
    verified?: boolean
    verifiedBy?: string
    trust?: 'tool' | 'external'
  }
}
```

服务端 `ToolOutcome` 增加同名字段。`tool.completed` 事件带 `obsId`，UI 可点开证据。

### 5.3 事件

新增（不改旧语义）：`goal.created` / `goal.started` / `goal.completed` / `goal.failed` /
`goal.blocked`、`evidence.recorded`、`team.role`。SSE 解析器对未知事件应忽略（现状已如此）。

### 5.4 成功判据（criteria_json）

```json
[
  {"type":"artifact","kind":"page","titleContains":"周报","mustExist":true},
  {"type":"tool","name":"applyEdits","minOk":1,"targetPage":"p1"},
  {"type":"text","rubric":"列出了 3 条以上本周结论，且每条有来源"},
  {"type":"command","exitCode":0}
]
```

判定顺序：确定性项先判，`text` 项才调一次便宜模型；全部通过才 `done`。判据必须**可解释**，
失败时返回哪一条没过——这是 `blocked` 消息的内容。

---

## 6. 分阶段落地

> 工作量是单人粗估，含测试，不含联调等待。

### P0 · 目标平面（B1/B3 的地基，约 6–8 人天）

**已落地**（与下方原始计划的差异以这里为准）
1. V50 迁移 + `AgentGoalEntity` / `AgentGoalRunEntity` / mapper / `GoalStore`：条件更新抢占、
   owner 作用域、`(goal_id, run_id)` 唯一键（recurring goal 的 attempt 会复用，不能按
   attempt 唯一）。
2. `GoalService`：create / pause / resume / cancel / run-now；`dispatch` / `settle`。
3. `GoalDispatcher`（`@Scheduled(fixedDelay=5s)`）：
   - 扫 `status=active && paused=0 && next_run_at<=now`；
   - `host=server` → `supervisor.create`（空客户端 catalog）；
   - `host=client` → **创建时拒绝**（`GOAL_HOST_UNSUPPORTED`），留给 P0b；
   - 派发前查会话 active run；有则延后 30s，且 goal run `cancelActive=false`；
   - **幂等**：`active→dispatching`、`running→settling` 条件更新，抢不到就跳过。
4. 终态判定用**调度器轮询 `agent_run`**，不侵入 `AgentLoop` / `onLoopExit`；run 行由
   `agent_goal_run` 绑定，按 runId 记录结果。
5. `GoalEvaluator`：`run_completed` + `text`（独立 judge 调用）；未达成 → 退避重试 / `blocked`。
6. `GoalController` + DTO：create / list / detail（含 run 历史）/ run / pause / resume / cancel；
   事件入口 `POST /goals/events` + `GET /goals/{id}/events`。
7. **事件驱动**：`agent_goal_event` 收件箱 + `schedule_kind=event` 订阅；source/type 精确匹配、
   `eventFilterJson` payload 子集匹配、per-goal `dedupeKey` 合并、目标内顺序派发
   （目标忙时事件排队）、按事件独立重试、事件失败不退订。
8. 前端面板与推送**未做**（P0b）；当前是 API-only。

**验收**
- 建一个 `host=server` 的 cron 目标：到点自动跑，重启服务后状态不丢（至少一次语义）。
- 两个实例同时调度，只产生一个 run（条件更新测试）。
- 尝试用尽 / 超 deadline / 挂起超时 → `blocked`，不无限重试。
- 暂停后不再触发；恢复后按 `next_run_at` 继续。
- run 失败 → 退避重试；cron 成功 → 重置 attempt 并排下一次。

**风险**：调度器与 reconcile 抢同一个 run → 统一用 `RunSupervisor.create`，不要绕过租约。

### P1 · 证据平面（B2，约 8–10 人天）

**做**
1. `ToolSpec.effect` 两侧贯通；老客户端 fail-open。
2. `ToolOutcome` / `ToolExecutionResult` envelope；`tool.completed` 带 `obsId`。
3. `agent_observation` 落库（每工具调用一条摘要；子 agent 带 `owner_run_id`）。
4. 每轮 volatile context 加【已观测事实】索引：id / tool / target / rev / status，
   **放在 tail，不碰 system 前缀**（否则击穿 prompt cache）。
5. `GroundingGuard`（确定性）：
   - 回答含「已创建/已修改/已删除/已运行/已完成」类声明时，必须有对应 `effect=write/execute && status=ok` 的观测；
   - 引用 id/URL/路径必须出现在观测或用户输入里；
   - 不通过 → 注入一次有界修复 nudge；仍不通过 → `grounding: unverified` + UI 标注，不改写正文。
6. 写后读回：客户端对 `highRisk` 工具读回 rev/block；后端对 sandbox/http 写读回。

**验收**
- 20 条对抗样例（空结果、工具失败、超时、目标切换、压缩后、子 agent 谎报）：
  未支撑行动声明率 < 5%，合法回答误报 < 2%。
- 压缩 3 次后，观测 id 仍可引用（测试断言）。
- 不改变现有 SSE 事件消费者（旧客户端可忽略新字段）。

**风险**：guard 误报会毁信任 → 默认只拦「行动声明」，且可配置为 `warn`。

### P2 · 世界之手（C1，约 10–15 人天）

**做**
1. `SandboxProvider` 接口 + `DockerSandboxProvider`（本地 dev）：
   `sandbox.create/exec/read/write/destroy`；每 goal 一个 workspace；默认断网、CPU/内存/时长上限；
   首次使用审批；产物（diff/日志）回传为 observation。
2. `BrowserSidecar`（Playwright，Node 进程）+ `browser.open/act/extract/screenshot`：
   每 goal 一个 profile；域名 allowlist；截图存对象存储/临时目录，不塞事件日志。
3. `McpRegistry`：服务端配置 MCP server，`mcp.call` 暴露为 backend tool，发现的工具映射成
   `ToolSpec` + effect；不给模型任意 URL 的 MCP 连接能力。
4. 配置：`agent.sandbox.*`、`agent.browser.*`、`agent.mcp.*`；全部可关。

**验收**
- 一个 `host=server` 目标：在 sandbox 里 clone 仓库、跑测试、失败后改一行、再跑通过，产出 diff。
- 浏览器目标：打开 3 个页面、抽取结构化字段、截图，引用可回溯到 URL。
- 沙箱逃逸/超时/断网时，run 以可解释错误结束，不挂死。

**风险**：安全边界最大的一块 → 默认关、按租户白名单开、独立网络与文件系统、绝不与主进程同权限。

### P3 · 团队（C2，约 8–10 人天）

**做**
1. `role`：planner / executor / verifier；由 dispatcher 或父 run 指定，不新增运行时。
2. **Verifier 是独立 run**：只读工具 + 父 run 的 observations + 交付物；输出结构化
   `{verdict, violations[]}`；verifier 不通过 → 父 run 收到具体缺口，而不是一句「不对」。
3. 黑板：`agent_goal_fact`（append-only，goal 级）+ `team_note` / `team_recall` 工具；
   子 agent 共享同一份事实，避免「各查各的」。
4. 并行：现有 `delegate` 一次可发多个子 run（executor 池已支持），补每 goal 的子 run 预算拆分；
   `max-children-per-run` 仍生效。
5. UI：子 agent 树 + 证据抽屉（复用 `SubAgentTree`，加 verdict 徽标）。

**验收**
- 研究型目标：3 个 researcher 并行 + 1 个 verifier，最终回答每条结论都有 observation 支撑；
  verifier 能指出「这条没有来源」并触发一次补查。
- 目标级预算按子 run 汇总，不超支。

**风险**：团队会放大成本 → 默认单 executor，团队模式显式开启。

### P4 · 学习与评估（C3/C4，持续）

**做**
1. 记忆巩固：run 终态后异步抽 0–3 条长期事实 + 失败教训（复用本地 `LocalThreadSummarizer`/
   `LocalProfileExtractor` 的旁路 LLM 调用模式），去重合并；`EmbeddingMemoryRetriever` 替换关键词打分（接口已留）。
2. 技能蒸馏：目标成功且用户开启时，`SavedSkillCompiler` 生成技能**草稿**（不自动启用），
   带来源与适用范围。
3. Eval：`agent_eval_case`（YAML/DB）+ 回放器（mock LLM + mock tools，断言事件序列）+
   夜间真模型跑 20–30 条；指标看板：完成率、未支撑声明率、人工干预次数、成本、步数。
4. 回归门槛：核心 5 条任务不得退化；退化则 CI 红。

**验收**
- 同一个目标第二次执行：步数/成本下降 ≥ 20%，且质量不降。
- 改 prompt / 换模型有对比数据，而不是体感。

---

## 7. 明确不做

- **不做第二个 AgentLoop**。所有执行必须走现有 run 状态机。
- **不把插件工具搬到服务端**。客户端能力继续由客户端执行，服务端只做调度与证据。
- **不让 goal 变成一段超长 prompt**。目标是数据，成功判据是数据，提示词只做渲染。
- **不让 verifier 复用执行者上下文**。独立 run、只读、只看证据，否则等于自己批自己。
- **不在本期做多租户共享记忆/跨用户学习**。隐私与合规另开专项。
- **不在 `AgentPrompts` 里写领域词**。领域知识继续走技能/工具元数据。

---

## 8. 指标（上线前就要能测）

| 指标 | 定义 | 目标（P1 后） |
|---|---|---|
| 目标完成率 | `done / (done+failed+blocked)` | ≥ 60%（先看趋势） |
| 未支撑行动声明率 | 声称完成但无 ok 写观测 | < 5% |
| 人工干预率 | 需要用户批准/补信息的 goal 比例 | 可观测，不设硬目标 |
| 单目标成本 | tokens × 单价 + 沙箱时长 | 有预算上限，超支即停 |
| 恢复成功率 | 崩溃后能续跑的比例 | ≥ 95% |
| 证据可追溯率 | 回答中行动/引用能映射到观测 | ≥ 95% |

---

## 9. 如果只做一件事

**先做 P0 的 goal + dispatch（server 侧），不要先做沙箱。**

理由：goal 是 B/C 的地基，且它不需要新执行环境就能验证「调度、幂等、预算、恢复、通知」
这五件事；沙箱是成本和风险最高的一块，应该等目标平面稳定、证据平面能兜底之后再上。

顺序建议：**P0 → P1 →（此时 B 成立）→ P2 → P3 → P4（C 成立）**。

---

## 10. 需要拍板的四个决定

1. **宿主策略**：P0 是否同时做 `host=client`（文档类目标）？只做 server 的话，第一批目标只能是
   检索/总结类。
2. **无人值守权限**：默认「只读 + 危险操作审批」，还是允许租户配置「白名单内自动写」？
3. **沙箱形态**：本地 Docker（快、依赖用户机器）还是远端沙箱 API（干净、要基础设施）？
4. **评估口径**：先用 20 条内部任务 + 人工 rubric，还是直接上 LLM-as-judge？

这四个决定会改变 P0/P2 的接口形状，建议在开工前定。