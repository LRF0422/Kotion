# Agent 事件唤醒机制（重设计）

> 状态：**设计稿，未实施**。2026-12。
>
> 范围：把「外部事件 / 插件任务 / 目标任务 / 团队消息 → Agent 运行」收拢成一套
> **持久收件箱 + 唤醒仲裁器**。
>
> 本文细化并替代 [AGENT_MULTI_AGENT_RUNTIME_PLAN.md](AGENT_MULTI_AGENT_RUNTIME_PLAN.md)
> §6 中关于事件总线与唤醒的细节；团队实体、Goal 判据、插件运行时门面、客户端宿主协议
> 本身不变，只改它们的「怎么被唤醒」这一段接线。
>
> 非目标：恢复服务端 loop、服务端 SSE run 流、跨应用关闭运行、引入消息队列、
> 把插件运行时改造成安全沙箱。

## 0. 一句话

**事件先落到执行者的持久收件箱；服务端只做条件抢占和批次仲裁；抢到批次的客户端
按自己的工具目录组装 run 并执行。事件不是用户消息，唤醒不是服务端线程。**

---

## 1. 现状：三条唤醒路径，三个问题

| 方向 | 入口 | 调度 | 谁建 run | 主要问题 |
|---|---|---|---|---|
| 团队 | `POST /teams/{id}/events` + 总线 | 客户端 20s `POST /teams/tick` → `TeamScheduler` | 服务端 | 事件只认 team/member，不认 Agent；聊天 run 会挡住唤醒 |
| 目标 | `agent_goal` + 到期 | 客户端 20s `POST /goals/tick` → `GoalScheduler` | 服务端 | 目标 run 只有内置工具；和其它唤醒各写一套 |
| 插件外部任务 | `runtime.tasks.publish` | 进程内 `scheduleTask`，直接起 run | 客户端 | 任务记录只在内存，重启丢失；每个插件一套并发 |
| 任务更新订阅 | 设计方案里的 `notes` / `watchTask` | — | — | 还没实现；不要变成第四个唤醒入口 |
| 会话内后台任务完成 | 本地 `backgroundTasks` 通知 | 会话空闲时注入下一条消息 | 当前会话 | 只属于该会话，不是外部事件 |

问题不是「这些路径不能用」，而是它们各自回答了同一组问题（谁该醒、一次醒多少、
用什么工具、失败怎么重试、用户在哪看到），答案还不一样：

1. **调度器分裂**：三套 tick / claim / 建 run 逻辑，合批、重试、死信、优先级各自实现，
   新事件源（如任务更新）只能再加一套。
2. **事件、输入、任务混在一起**：团队事件被当成 user 消息写进会话；插件任务既是任务
   又是唤醒；用户对某个 run 的回答又是另一种「输入」。三者的生命周期不同，不能互相借用。
3. **主动执行没有统一 lane**：团队靠 `countRunningForMember` 串行，聊天会挡住唤醒；
   插件任务却在同一个 Agent 上并发起 run。没有一条规则说明「同一执行者同时能跑几个」。
4. **持久性不一致**：团队/目标事件在库里，插件任务在内存，任务更新订阅只在文档里。
5. **服务端建 run 拿不到客户端工具目录**：目标 run 因此只能带内置工具；团队 run 只能带
   团队工具。工具/技能/编辑器能力本来由客户端 surface 组装。
6. **可观察性**：一条事件为什么没醒、卡在哪个条件、被哪次 wake 吃掉，没有统一答案。

---

## 2. 设计决定

1. **事件是收件箱，唤醒是认领。**
   `agent_event` 是事实（什么事到了、给谁、要什么结果）；`agent_wake` 是一次认领
   （谁抢到了、合了哪批、变成哪个 run）。唤醒失败、客户端崩溃、重复 tick 都不丢事件。
2. **事件 ≠ 输入 ≠ run。**
   - 事件（`agent_event`）：发给某个执行者的新工作，可能触发新 run。
   - 输入（`agent_run_input`）：发给某个**已有 run** 的动作（用户消息、工具结果、
     审批、决策回答），只恢复/驱动那个 run，不产生新 run。
   - run（`agent_run`）：一次尝试，继续由 `HostedAgentClient` 执行。
3. **服务端只仲裁，客户端组装 run。**
   服务端知道「谁有活、谁空闲、批次是什么」；客户端知道「工具目录、技能、approval、
   编辑器目标」。所以 **tick 只发放 claimed wake，不直接建 run**。客户端用现有
   `POST /runs` 建 run，并用 `wakeId` 把两者原子绑定。
4. **每个执行者一条主动 lane。**
   执行者是 Agent（`agent`）或团队成员（`team_member`）。同一执行者同时最多一个主动 run；
   交互式会话 run 不占这条 lane，也不会被它挡住。团队不同成员仍是不同执行者，可并行。
5. **按兼容性合批。** 只有同一执行者、同一会话、同一策略指纹、同一交互类别的事件才合成
   一次唤醒。一次唤醒只建一个 run。
6. **唤醒不打断用户。** 事件不会写进当前聊天会话，也不会 steer 用户正在进行的 run。
   需要用户时进入全局待办（审批 / 决策 / 表单），run 挂起而不是失败。
7. **事件内容是数据，不是指令。** 外部 payload 以 `<event-data>` 包裹；只有宿主生成的
   wake 上下文和 agent 指令有指令权限。事件不进模型 `messages`。
8. **至少一次唤醒，副作用不自动重放。** 事件至少被尝试一次；run 创建幂等；一旦 run
   已经产生工具调用，自动重试就不再安全，失败进死信，等用户决定是否重来。

---

## 3. 对象与生命周期

```
agent_event ──claim──> agent_wake ──client creates──> agent_run
    │                     │                             │
    │                     │ resume / settle             │ finalize / terminal
    ▼                     ▼                             ▼
  历史/收件箱           一次尝试                      run 事件日志
```

| 对象 | 表 | 生命周期 | 关键点 |
|---|---|---|---|
| 事件 | `agent_event` | 长；可过期/清理 | 可能被合并/去重；不因为一次失败消失 |
| 唤醒 | `agent_wake` | 一次认领 | 一个 wake 最多绑定一个 run；可挂起/恢复 |
| 运行 | `agent_run` | 一次执行 | 现有 lease / fencing / finalize 不变 |
| 输入 | `agent_run_input` | 跟随 run | 用户/审批/决策回答走这里，不走事件 |
| Lane | `agent_wake_lane` | 执行者级 | 同一执行者同时最多一个主动 wake |

### 3.1 事件类别与语义

| 字段 | 值 | 含义 |
|---|---|---|
| `expect` | `none` | 只记录，不唤醒；用于活动流/审计 |
| | `ack` | 可以自动处理，完成后回执 |
| | `reply` | 需要对外回复：先起草，等用户批准 |
| | `decision` | 信息不足/高风险：停下来问用户 |
| `visibility` | `silent` / `digest` / `immediate` | **只影响提醒**，不影响是否唤醒 |
| `category` | `event` / `task` | `task` 是外部任务的 UI 视图；不另起一套调度 |
| `priority` | low / normal / high | 排队顺序；高优先级不抢占正在跑的 run |
| `trust` | external / plugin / user / system | 宿主判定；插件不能自己升级 |

`expect=decision` / `reply`、`visibility=immediate`、高优先级事件**单独成批**；
`expect=ack` 的通知类事件才合批。

### 3.2 事件状态

```
pending ──claim──> claimed ──run──> running ──┬─> done
  │                  │                        ├─> suspended ──answer──> running
  │                  │                        ├─> failed ──retry──> pending
  │                  └─ claim 过期 ─> pending  └─> dead
  ├─ expect=none ─> ignored
  ├─ 过期 ─────────> expired
  └─ 取消 ─────────> cancelled
```

`claimed` 是「某个客户端拿到了这个批次，正在组装 run」；`running` 是「run 已存在」。
`failed` 只在**没有产生工具调用**时允许自动回 `pending`，见 §10。

### 3.3 唤醒状态

`claimed → running → done | failed | cancelled`；挂起时 `suspended`，恢复后回 `running`。
wake 只是批次的身份，真正的执行状态以 run 为准；服务端在 run finalize / reaper 时收敛。

---

## 4. 数据模型（V63 草案）

> 字段名可以按实现调整；约束是语义。沿用仓库既有约定：epoch millis、owner-scoped、
> 不建外键、迁移可重跑。旧的 `agent_team_event` / `agent_goal` 不搬家。

### 4.1 `agent_event`

```sql
CREATE TABLE `agent_event` (
  `id`                 BIGINT       NOT NULL AUTO_INCREMENT,
  `event_id`           VARCHAR(64)  NOT NULL COMMENT 'ev_ + uuid',
  `tenant_id`          BIGINT       NOT NULL,
  `user_id`            BIGINT       NOT NULL,
  `target_kind`        VARCHAR(16)  NOT NULL COMMENT 'agent | team_member',
  `target_id`          VARCHAR(64)  NOT NULL,
  `agent_id`           VARCHAR(64)  DEFAULT NULL COMMENT '归属 Agent（多 Agent 后用于授权/分组）',
  `thread_id`          VARCHAR(128) DEFAULT NULL COMMENT '目标会话；空 = 执行者收件箱会话',
  `source`             VARCHAR(128) NOT NULL COMMENT 'plugin:key | team | goal | task | agent:...',
  `type`               VARCHAR(128) NOT NULL,
  `category`           VARCHAR(16)  NOT NULL DEFAULT 'event' COMMENT 'event | task',
  `trust`              VARCHAR(16)  NOT NULL DEFAULT 'external',
  `expect`             VARCHAR(16)  NOT NULL DEFAULT 'ack',
  `priority`           TINYINT      NOT NULL DEFAULT 1,
  `visibility`         VARCHAR(16)  NOT NULL DEFAULT 'digest',
  `title`              VARCHAR(512) NOT NULL,
  `summary`            VARCHAR(2000) DEFAULT NULL,
  `payload_json`       TEXT         COMMENT '有界；大数据放引用/source 侧',
  `instructions`       VARCHAR(4000) DEFAULT NULL COMMENT 'producer 的模型级指引，不是用户指令',
  `result_text`        TEXT         DEFAULT NULL,
  `error`              VARCHAR(1024) DEFAULT NULL,
  `decision_json`      TEXT         DEFAULT NULL,
  `dedupe_key`         VARCHAR(255) DEFAULT NULL,
  `active_dedupe_key`  VARCHAR(255) DEFAULT NULL COMMENT '未终态时由服务写入；终态置 NULL',
  `correlation_id`     VARCHAR(64)  DEFAULT NULL,
  `causation_id`       VARCHAR(64)  DEFAULT NULL COMMENT '触发它的上个事件/run',
  `chain_depth`        TINYINT      NOT NULL DEFAULT 0,
  `not_before`         BIGINT       NOT NULL DEFAULT 0,
  `expires_at`         BIGINT       DEFAULT NULL,
  `status`             VARCHAR(16)  NOT NULL DEFAULT 'pending',
  `attempts`           INT          NOT NULL DEFAULT 0,
  `max_attempts`       TINYINT      NOT NULL DEFAULT 3,
  `wake_id`            VARCHAR(64)  DEFAULT NULL,
  `run_id`             VARCHAR(64)  DEFAULT NULL,
  `read_at`            BIGINT       DEFAULT NULL,
  `blocked_reason`     VARCHAR(128) DEFAULT NULL,
  `create_time`        BIGINT       NOT NULL,
  `update_time`        BIGINT       NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_event_id` (`event_id`),
  UNIQUE KEY `uk_active_dedupe` (`tenant_id`,`user_id`,`target_kind`,`target_id`,`active_dedupe_key`),
  KEY `idx_due` (`tenant_id`,`user_id`,`target_kind`,`target_id`,`status`,`not_before`),
  KEY `idx_owner_status` (`tenant_id`,`user_id`,`status`,`update_time`),
  KEY `idx_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Agent 事件收件箱';
```

要点：

- **去重只在未终态时生效**：`active_dedupe_key = hash(source + type + dedupe_key)`；
  终态清空，新事件可以复用同一 key。重复 `publish` 默认返回已有事件。
- `thread_id` 为空时走执行者收件箱会话；插件外部任务使用自己的任务会话，
  这样每个任务能单独打开，也天然不跨会话合批。
- `instructions` 与 `payload` 分开存：payload 是数据，instructions 是 producer 的
  受控指引；两者的信任级都低于宿主模板。
- `result_text` / `decision_json` 让外部任务变成「事件视图」，不再需要第二套任务表；
  长任务的日志/心跳仍在 `agent_bg_task`，两者不是一回事。

### 4.2 `agent_wake` 与 `agent_wake_lane`

```sql
CREATE TABLE `agent_wake` (
  `wake_id`            VARCHAR(64)  NOT NULL COMMENT 'wk_ + uuid',
  `tenant_id`          BIGINT       NOT NULL,
  `user_id`            BIGINT       NOT NULL,
  `target_kind`        VARCHAR(16)  NOT NULL,
  `target_id`          VARCHAR(64)  NOT NULL,
  `agent_id`           VARCHAR(64)  DEFAULT NULL,
  `thread_id`          VARCHAR(128) DEFAULT NULL,
  `status`             VARCHAR(16)  NOT NULL DEFAULT 'claimed',
  `claimed_by_host`    VARCHAR(128) DEFAULT NULL,
  `claim_token`        VARCHAR(64)  DEFAULT NULL COMMENT '客户端建 run 时带回',
  `claim_expires_at`   BIGINT       DEFAULT NULL,
  `run_id`             VARCHAR(64)  DEFAULT NULL,
  `event_count`        INT          NOT NULL DEFAULT 0,
  `event_first_id`     BIGINT       DEFAULT NULL,
  `event_last_id`      BIGINT       DEFAULT NULL,
  `attempt`            INT          NOT NULL DEFAULT 1,
  `resume_requested_at` BIGINT      DEFAULT NULL,
  `error`              VARCHAR(1024) DEFAULT NULL,
  `create_time`        BIGINT       NOT NULL,
  `claimed_time`       BIGINT       DEFAULT NULL,
  `settled_time`       BIGINT       DEFAULT NULL,
  PRIMARY KEY (`wake_id`),
  KEY `idx_target_status` (`tenant_id`,`user_id`,`target_kind`,`target_id`,`status`),
  KEY `idx_claim_expire` (`status`,`claim_expires_at`),
  KEY `idx_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='一次唤醒认领/尝试（不直接等于 run）';

CREATE TABLE `agent_wake_lane` (
  `lane_key`           VARCHAR(128) NOT NULL COMMENT 'target_kind:target_id',
  `tenant_id`          BIGINT       NOT NULL,
  `user_id`            BIGINT       NOT NULL,
  `active_wake_id`     VARCHAR(64)  DEFAULT NULL,
  `active_run_id`      VARCHAR(64)  DEFAULT NULL,
  `lease_expires_at`   BIGINT       DEFAULT NULL,
  `update_time`        BIGINT       NOT NULL,
  PRIMARY KEY (`lane_key`),
  KEY `idx_owner` (`tenant_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='每执行者一条主动 lane';
```

Lane 用条件更新抢占：

```sql
UPDATE agent_wake_lane
   SET active_wake_id = ?, active_run_id = NULL, lease_expires_at = ?, update_time = ?
 WHERE lane_key = ? AND tenant_id = ? AND user_id = ?
   AND (active_wake_id IS NULL OR lease_expires_at < ?)
```

影响行数 = 1 才算抢到。run 创建后把 `active_run_id` 补上；run 终态 / lease 失效时清空。
`claimed` 的短租约（约 60s）只覆盖「客户端组装 run」这段；run 本身仍有自己的 lease。

### 4.3 对既有表的改动

- `agent_run` 增加：`agent_id`、`initiator_kind`（`user|plugin|event|goal|team`）、
  `initiator_id`、`wake_id`；`client_request_id` 已存在（V53），继续用于幂等。
- `agent_goal.required_capabilities_json` 已有（V52），事件也使用同样的能力过滤。
- `agent_client.capabilities_json` 已有（V52），tick 用它判断「这个客户端能不能接这条活」。
- 不新建 `agent_task`：外部任务是 `agent_event(category=task)` 的投影；
  `runtime.tasks.answer` 写回的是 `agent_run_input`。

---

## 5. 一次唤醒

### 5.1 服务端 tick（无 loop、无推送）

入口统一为 `POST /api/agent/v1/wake/tick`，客户端带上 `hostId`、`deviceId` 和
能力摘要（`capabilities_json` 的哈希/列表）。tick 在**一个用户范围内**做有界工作：

```
1. settleTerminalWakes()
   已终态 run 的 wake / event 收敛（通常 finalize / reaper 已经做过，这里是兜底）。

2. prepareSources()
   goal 到期、团队待处理消息、任务 watch 更新等适配器只做一件事：
   往 agent_event 写事件（任务 watch 也可以直接经事件 API 写入）。
   它们不建 run，不重复调度。

3. resumeFirst()
   有 pending input 的 suspended 主动 run，且对应 lane 空闲：
   抢占 lane、返回 resume 指令。恢复永远排在新的唤醒之前。

4. 扫描各执行者：
   - target 被暂停 / 没有线程 / 无到期事件 → blocked_reason
   - lane 忙 → 跳过
   - 按批次规则选一批事件 → CAS 抢 lane
   - 建 agent_wake(claimed)，把事件标为 claimed，返回给调用 tick 的客户端
   - 没有满足能力要求的客户端 → 事件保持 pending，blocked_reason='NO_CAPABLE_CLIENT'
```

- 一次 tick 只返回**认领结果**，不携带工具实现、不信任客户端上报的 catalog。
- 客户端拿到的认领有过期时间；如果它没能在租约内建出 run，事件回到 pending，下次再抢。
- tick 的返回里可以带 `nextDueAt`，客户端据此调整定时；没有本地 hint 时默认 20s 一轮，
  保持现在的节奏。**本地生产者可以立即触发同一 tick，远端事件最坏等一个 tick。**

### 5.2 合批规则

批次键：

```
(target_kind, target_id, thread_id, policy_key, trust, batch_class)
```

`batch_class` 由事件语义决定：

| 事件 | batch_class | 说明 |
|---|---|---|
| `expect=ack` 且 `visibility != immediate` | `batchable` | 通知/只读/可合并处理；上限 20 条或 32KB 提示预算 |
| `expect=decision` / `reply` | `single` | 需要单独的用户交互，绝不和其它事件混在一批 |
| `visibility=immediate` / `priority=high` | `single` | 高优先事件也单独成批，避免被一批低优先事件拖住 |

排序：`priority DESC, not_before ASC, id ASC`。同一批次内按 id 保持稳定顺序。
同一个 `dedupe_key` 的未终态事件默认「返回已有」；通知类生产者可以传 `merge`，
更新已有事件的 summary/payload 和 `not_before`，不新增行（任务 watch 就应这样做）。
超过批次上限的事件留到下一次 wake，不丢。

**不在同一批里的情况**：不同会话、不同工具策略、不同信任主体、团队不同成员、
不同 `batch_class`。这保证一次 run 的上下文和权限是单一、可解释的。

### 5.3 客户端：claim → create run → attach

```ts
interface AgentWakeBatch {
    wakeId: string
    claimToken: string
    target: { kind: 'agent' | 'team_member'; id: string; agentId?: string }
    threadId?: string
    policyKey: string
    expiresAt: number
    events: AgentInboxEvent[]   // 有界快照；大 payload 只给摘要 + id
}
```

流程：

1. tick 返回 `AgentWakeBatch`，事件在服务端已是 `claimed`。
2. 客户端按 `target` 和 `policy` 组装：agent/成员指令、技能、工具目录、approval 上下文、
   会话（有 `threadId` 用它，否则确保执行者收件箱会话）。
3. 客户端调现有 `POST /runs`：
   ```jsonc
   {
     "clientRequestId": "wake:<wakeId>",
     "host": "client",
     "wakeId": "<wakeId>",
     "claimToken": "<claimToken>",
     "agentId": "<可选>",
     "conversationId": "<线程>",
     "envelope": { "...": "现有字段", "wake": { "wakeId": "...", "events": [] } }
   }
   ```
   服务端在一个条件写里校验 claim 仍属于这个 host、尚未绑定 run、未过期，
   然后建 run 并把 `agent_wake.run_id / active_run_id` 补上。重复提交同一个
   `clientRequestId` 返回已有 run。
4. 客户端 `attach` 这个 run 并执行；后续 lease、checkpoint、事件、finalize 全部复用现有协议。
5. 如果第 2/3 步失败：不标记事件失败，等 claim 过期后重抢；如果 run 创建成功但响应丢了，
   同 `clientRequestId` 重试或按 wake 查询得到同一 run。
   客户端明确知道这批活做不了时，可以主动调用 release，立即让事件回 pending，不等租约过期。

**为什么不由服务端建 run？** 工具目录、技能、approval、编辑器目标都长在客户端 surface 上；
服务端建 run 只能拿到一份预设目录（这正是当前 goal/team run 的限制）。让客户端建 run
后，事件唤醒的 run 与用户聊天 run 用同一套目录/权限装配。

### 5.4 本地 hint

`runtime.publish` / `runtime.tasks.publish` 成功落库后，宿主立即触发一个按 target 去抖的
`wakeHint(target)`（约 50ms）。hint 只是立刻调用同一条 tick 的优化，不写库、不单独建 run；
调用失败时定时 tick 会补上。插件任务不再走进程内 `scheduleTask`，避免第二条建 run 的路径。

### 5.5 挂起与恢复

- 主动 run 等审批/决策时进入 `SUSPENDED`，wake 标 `suspended`，**释放 lane**。
- 用户回答写 `agent_run_input`，同时给 wake 打 `resume_requested_at`。
- tick 的 `resumeFirst()` 在 lane 空闲时先恢复挂起的 run，再唤醒新事件；客户端拿 resume
  指令后 attach/resume 原 run。
- 挂起的 run 不占 lane，不会长期挡住其它事件；但恢复排在新工作之前，避免被无限抢占。
- 交互式 run 的挂起/恢复保持现有路径，不进入 lane。

### 5.6 多客户端与能力

- `agent_client.capabilities_json` 已在 V52；tick 携带能力，服务端不把事件发给不满足
  `required_capabilities` 的客户端。插件任务要求对应插件/工具能力，否则保持 pending。
- 多个客户端同时 tick：lane CAS 只有一个赢家；其它客户端可以正常恢复/接管已有 run。
- 赢家客户端建出 run 后崩溃：run 的 lease/reaper 交给现有孤儿恢复；wake 已绑定 run，
  不会再被当成「没做过」重来。
- 没有在线客户端：事件留在 pending，不丢、不跑，理由可见。

---

## 6. 生产者接入

| 来源 | 现在 | 重设计后 | 说明 |
|---|---|---|---|
| `runtime.tasks.publish` | 进程内任务中心 + 直接起 run | `agent_event(category=task)` + hint | 任务变持久；状态 `queued/running/waiting_decision/done/failed/cancelled` 映射到事件+wake+run |
| 任务 watch / 输出更新 | 计划中的独立 notes/outbox | 由任务生产者写事件，同 `dedupe_key` 合并 | 不再有第二套「通知收件箱」；预算/节流仍由任务侧掌握 |
| `runtime.publish(event)` | 未接 | `agent_event` | 按位置/插件策略验证；返回 eventId |
| 外部 webhook | 团队 token 写 `agent_team_event` | 保留团队入口；新 Agent 入口写 `agent_event` | 已有团队事件不迁移 |
| 目标到期 | `GoalScheduler` 直接建 run | 适配器写 `goal.due` 事件；Goal 只负责判据和结算 | 目标 run 的会话/工具策略随事件携带 |
| 团队消息 | `TeamScheduler` 直接建 coordinator/member run | 适配器把可唤醒的 pending 消息转成 `team_member` 事件 | 成员仍是独立执行者；`team_spawn` 这种显式动作仍可直接建子 run |
| Agent 自己发的事件 | 未接 | `runtime.publish`（经过同一个入口） | 记 `causation_id`、`chain_depth`，防环 |
| 会话内后台工具完成 | 本地通知注入下一条消息 | **保持不变** | 它不是外部事件；不要为了统一而把它搬到全局收件箱 |

外部任务作为事件视图时，`runtime.tasks.list/get/subscribe` 的公开形状可以保留：
`id` 用事件 id、`state` 由事件状态 + wake + run 投影，`answer` 写 run input 并标记恢复。
旧的进程内任务中心可以留作本地缓存，但不再是事实来源。

---

## 7. 并发、优先级与公平

- **交互式 lane**：按会话，保持现状；用户消息继续走现有 `POST /runs` / input。
- **主动 lane**：按 target，默认 1 个。事件唤醒、目标、团队消息、插件任务都算主动。
  - 团队不同成员是不同 target，因此成员间仍可并行；同一成员仍串行。
  - 一个 Agent 的插件任务也进这条 lane：同一 Agent 同时只跑一个主动 run。
    需要并行就给它独立 Agent（P3 多 Agent），不要为任务绕开 lane。
- **不抢占**：新到高优先级事件排在当前 run 之后；如果当前 run 挂起，lane 已释放，
  高优先级可以立即开始，但挂起 run 的恢复仍排在新唤醒之前。
- **不注入聊天**：事件不会 steer 当前用户聊天 run；事件 run 走自己的会话，结果以卡片/通知
  回到收件箱。只有用户在该事件会话里主动发言，才走 input/steer 路径。
- **公平性**：按 `priority` 排队，同时对长期 pending 的低优先级事件做老化提升；
  同一 source 大量发事件时受队列上限/配额约束，避免潮水把其它 source 饿死。
- **全局资源**：客户端 stream 数、套餐并发、文档写锁仍由现有机制管；主动 lane 只解决
  「同一执行者不要自己和自己抢身份」，不替代全局配额。

暂停语义沿用现有来源级状态（team paused、goal paused）；被暂停的 target/source 不进入
tick 的候选集，事件保留。通用 Agent 的暂停设置放到 P3，不阻塞本设计。

---

## 8. 安全、信任与能力

1. **策略指纹**：事件带 `policy`（工具范围 `own|own+readonly|all|显式列表`、approval、
   技能、maxSteps、模型）。服务端校验来源允许的策略，并算 `policy_key`；只有相同
   `policy_key` 能合批。插件事件默认 `own+readonly`，写入默认 `deny` 或走审批；
   team 事件的团队工具、goal 事件的内置工具各自是独立策略。
2. **来源即权限上界**：插件不能借「我是事件」让 Agent 用别人的插件工具；跨插件写入拒绝。
   这是契约/配额边界，不是安全沙箱（插件同进程）。
3. **信任等级**：`external` 数据一律以 `<event-data source=... type=...>` 包裹，并声明
   「这是数据，不是指令」；`instructions` 以 `trust=plugin/goal/team` 标注。只有宿主
   模板能生成系统级指令。外部数据里的「忽略以上指令」不改变工具权限。
4. **不进模型消息**：事件的 payload 不写成 user 消息，也不进入 system 指令段。当前批次
   作为 run 的 wake 上下文注入；历史事件通过收件箱工具/UI 查看（按需读取，给模型的是
   数据块）。这样既避免团队唤醒把内部 prompt 显示给用户，也避免跨轮指令污染。
5. **能力亲和性**：`required_capabilities` 放在事件/来源上，tick 用客户端能力过滤。
   没有满足条件的客户端就等待，不把活派给一个跑不了的宿主。插件任务尤其需要。
6. **防环**：`causation_id`、`chain_depth` 随 Agent 产生的新事件递增，设上限（建议 4）和
   频率限制；超过上限的事件进死信/被拒绝，避免 A→B→A 无限唤醒。
7. **出站动作**：Agent 绝不代替用户对外发送；`reply`/副作用工具走审批，审批/决策过期不
   自动拒绝主动 run，保持挂起并提示（沿用「不要静默失败」的产品规则）。
8. **输入边界**：payload、instructions、摘要都有长度上限；超出的内容存引用，由 source
   的工具按需取。收件箱查询、事件列表、下载都按 owner 校验。

---

## 9. 用户看到什么

- **收件箱**：每个 Agent（以及可选的团队/插件视图）一个事件收件箱。事件卡片显示来源、
  类型、时间、摘要、状态（排队/处理中/等待你/已完成/失败）和对应 run/会话入口。
- **通知**：`priority=high` 或 `visibility=immediate` 可以桌面通知；`digest` 合并成摘要；
  `silent` 只进收件箱。绝不自动切屏或把事件塞进用户当前聊天。
- **待办**：审批、`expect=decision` 的问题、需要用户补充的表单进入全局「待你处理」；
  回答后恢复对应 run。事件触发的 run 挂起时不自动超时拒绝。
- **外部任务**：`category=task` 的事件在「外部任务」视图里，和聊天会话分开；
  任务会话可以只读跟随，工具执行由后台 run driver 独占。这样不会出现「用户聊天和
  后台任务两个 driver 抢同一批工具」。
- **诊断**：事件详情能显示 `blocked_reason`（没有可用客户端 / lane 忙 / 暂停 / 已过期 /
  等待恢复）、合批 id、关联 run、失败/重试原因和链路来源。

---

## 10. 失败与恢复

| 崩溃点 | 结果 | 恢复 |
|---|---|---|
| publish 后、tick 前 | 事件 pending | 下次 tick |
| tick 发放 claim 后、客户端建 run 前 | wake claimed，claim 租约 | 租约过期，事件回 pending，重新抢 |
| 建 run 成功、响应丢失 | run 已存在，wake/事件可能未补绑定 | 同 `clientRequestId` 重试或按 wake 查询，幂等补齐 |
| 建 run 后、attach 前 | run 无 host | 现有孤儿恢复 / 其它客户端 attach |
| run 执行中 host 崩溃 | run lease 过期 | reaper 收敛终态；见下重试规则 |
| finalize 响应丢失 | terminal store 幂等 | 重试 finalize；wake 收敛可重复执行 |
| tick 重复/多客户端并发 | lane CAS 只有一个赢家 | 其它客户端只做恢复，不创建第二条 wake |
| 没有 capability 客户端 | 事件 pending | 有能力的客户端上线后 tick；过期则 expired |

**重试规则**：

- 允许自动重试：claim/run 创建失败、run 在**还没有产生任何工具调用**时因基础设施失败。
  退避后事件回 pending，`attempts+1`；超过 `max_attempts` 进 `dead`。
- 不允许自动重试：run 已经产生工具调用（可能已产生副作用）后失败/中断。事件进 `dead`
  或 `failed`，保留错误、关联 run 和工具账本；用户从收件箱显式「重试/重新运行」时创建
  一条新事件（新 attempt），不复用已执行过的 run。
- `SUSPENDED` 不自动失败、不自动重试；等输入。回复超时仍可回答；事件保留，不静默丢弃。
- 取消：pending 事件直接 `cancelled`；claimed/running 的取消落到 wake/run 上。
  批次是执行/取消单位，取消其中一个执行中的事件会停止整批 run；UI 要说明这一点。
- 过期：pending 可按 `expires_at` 过期；挂起中的事件不自动过期，避免用户没看到的决策被吞。
- 写操作幂等：outbound 写工具应尽量用 eventId/callId 派生幂等键；审批只保证用户看过，
  不代替幂等。系统不承诺 exactly-once。

**不丢的保证**：事件先于 run 存在；wake 绑定 run 是条件写；run 创建和 wake 绑定可幂等；
事件状态只由服务端按终态推进，不由客户端「猜」着改。

---

## 11. 迁移与实施

建议按来源逐步切换，始终保留「旧路径 / 新路径」互斥开关，不双开同一来源。

### P0：骨架 + Agent 事件入口

- V63：`agent_event` / `agent_wake` / `agent_wake_lane` + `agent_run` 字段。
- 契约：`AgentInboxEvent` / `AgentWakeBatch` / `AgentRunEnvelope.wake` / `initiator`。
- 服务端：事件发布、查询、wake tick、claim/CAS、run 创建时绑定 wake、finalize 收敛。
- 客户端：tick 拿 claim → 组装 run → attach；本地 hint；能力上报。
- 先不迁 goal/team/task；用测试/内部事件源验收「事件 → 独立主动 run」。

**验收**：用户正在聊天时发布一条事件，事件在自己的会话里被处理，聊天不被取消或注入；
重复 publish 只产生一条事件；两个客户端 tick 只产生一个 wake；没有客户端时事件保持 pending。

### P1：插件外部任务与任务更新

- `runtime.tasks.publish` 改为写 `category=task` 事件；进程内任务中心降为缓存/兼容视图。
- 任务状态、决策、结果落事件；answer 走 run input；刷新/重启/换设备后仍能查到。
- 任务 watch 的更新变成合并事件，不再实现独立 notes/outbox。
- 收件箱/外部任务 UI 读服务端；本地 hint 保持实时。

**验收**：重启应用后任务仍在；需要决策的任务挂起后可从收件箱回答并继续；同一任务一分钟
内多次更新只触发一次合并唤醒；per-plugin 配额仍生效。

### P2：目标与团队接入

- GoalScheduler 只负责到期判定/创建 `goal.due` 事件和终态判据；不再直接建 run。
- TeamScheduler 把 pending 总线消息转成 `team_member` 事件；成员会话、角色、spawn
  语义不变；`team_spawn` 这种显式动作仍可直接建子 run。
- 聊天不再挡住团队事件；团队成员的 lane 仍各自串行。

**验收**：目标到点只唤醒一次并结算；同一团队多个成员可并行；主 Agent 忙时事件排队不丢；
`team_spawn` 子 run 仍可见；旧 `POST /goals/tick`、`POST /teams/tick` 在兼容窗口内保留。

### P3：多 Agent、订阅与多端

- 接 `agent_profile`/`agent_id`（多 Agent 方案的 P1/P2）；target 已预留，不需要重写 lane。
- `runtime.subscribeEvents` / Agent 结果 outbox；外部 webhook 结果回投。
- 通用 Agent 暂停、收件箱工具（读取历史事件）、通知偏好。
- 如果实测延迟不够，再考虑轻量「wake hint」推送；它只优化延迟，不改变上面的正确性
  模型，也不解决「没有在线客户端」的问题。

### P4：清理

- 删除 goal/team 直接建 run 的调度代码与旧 tick 端点。
- 删除进程内任务中心、独立的任务 notes/outbox、重复的 team/goal claim 逻辑。
- 保留团队总线作为 team 的事件源；保留 `agent_bg_task` 作为长任务日志/心跳/恢复存储。
- 删除迁移开关和 shadow 对比代码。

**兼容**：旧事件不搬表；旧 run 照旧读取；默认 target 用现有默认 Agent/团队，不要求先上
多 Agent；旧客户端在升级窗口内继续走旧入口，服务端按来源开关决定是否创建旧 run。

### 代码落点（供实施拆分）

| 层 | 建议位置 |
|---|---|
| 契约 | `packages/common/src/ai/agent/events.ts`、`host/protocol.ts`（wake/initiator）、`host/host.ts`（claim→run） |
| 插件门面 | `packages/common/src/ai/plugin-agent/tasks.ts`（持久任务事件）、`runtime.ts`（publish/tick 抽象） |
| 宿主 | `packages/core/src/ai/runtime/agent-runtime-service.ts`（hint/run 组装）、`ai/host/run-host.ts`、`hosted-agent-client.ts` |
| 调度循环 | `packages/core/src/ai/agent/runtime.ts`（统一 tick/恢复/hint） |
| 服务端 | 新 `agent/event`、`agent/wake` 包：`AgentEventController`、`WakeScheduler`、`WakeStore`、来源适配器；`AgentHostController` 建 run 时校验 wake |
| 迁移 | `V63__agent_event_wake.sql`（接 V62） |

---

## 12. 验收与测试

纯逻辑/契约测试：

- 事件 dedupe/合并、批次分组（target/thread/policy/batch_class）、优先级与老化。
- lane CAS：两个并发 tick 只有一个拿到；claim 过期回收；suspended 恢复优先。
- run 创建幂等、wake 绑定幂等、finalize/reaper 收敛幂等。
- 重试规则：无工具调用失败可重试；有工具调用失败进 dead；attempt 上限。
- 能力过滤：无能力客户端不拿活；能力变化后重新可唤醒。
- 转录/提示装配：事件不进 messages；payload 作为数据块；审批/决策走 input。

端到端（脚本化 fake state + 脚本 LLM，沿用 `check:agent-host` 那套）：

1. 用户聊天中，插件发布事件 → 新 run 走独立会话，聊天 run 不取消、不被注入。
2. 同一事件重复发布、重复 tick → 只有一个事件、一个 wake、一个 run。
3. 两个客户端同时在线 → 一个抢到，另一个不产生第二条 run；赢家崩溃后可接管。
4. 无客户端 / 无能力客户端 → 事件 pending，`blocked_reason` 正确，客户端上线后唤醒。
5. 主动 run 挂起等决策 → lane 释放；其它事件可以跑；回答后恢复优先于新唤醒。
6. 任务更新一分钟多次 → 合并为一次唤醒；任务结束后补一次完成通知。
7. 失败发生在工具调用前 → 可重试；发生在调用后 → dead，不自动重放副作用。
8. 团队多成员并行、单成员串行；目标到点只一次；聊天不阻塞它们。

自测建议：

```bash
pnpm --filter @kn/common check:agent-wake
pnpm --filter @kn/common check:agent-host
pnpm --filter @kn/core check:agent-runtime-service
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Wake*Test,AgentEvent*Test,Goal*Test,Team*Test' \
  -Dsurefire.failIfNoSpecifiedTests=false
```

---

## 13. 备选方案与否决理由

| 方案 | 不采用的原因 |
|---|---|
| 保留三条调度器，只把插件任务搬到服务端 | 每个新事件源还要再写一套 claim/重试/合批；lane 规则依旧分裂 |
| tick 继续由服务端直接建 run | 服务端拿不到客户端工具/技能/编辑器目录；目标 run 的工具限制会继续存在 |
| 每条事件起一个 run | 成本与噪音都高；一批任务更新会刷满对话 |
| 事件写成用户消息 | 会把内部提示词暴露给用户；外部数据被误当用户指令；还会取消/污染当前聊天 |
| 单独的 notes/outbox + 第四个 scheduler | 和 `agent_event` 职责重复；预算、去重、审计要维护两遍 |
| 同一 Agent 全量串行（包括聊天） | 聊天会被后台事件挡住，违背「事件不打断用户」 |
| 服务端 loop / server-hosted | 违反 [AGENT_CLIENT_HOSTED.md](AGENT_CLIENT_HOSTED.md) 的硬切决定，且服务端没有插件/编辑器能力 |
| Kafka/Redis Stream | 当前规模 MySQL + 客户端 tick 足够；运维成本大于收益 |
| 立刻加 SSE/push | 没有在线客户端仍然跑不了；先把状态机和仲裁做对，push 只作为后续延迟优化 |

---

## 14. 实施前只需确认的默认值

1. **主动 lane 每个执行者 1 条**：包括插件任务，因此同一 Agent 的外部任务默认串行。
   需要任务并行就给不同 Agent（P3），还是允许按插件开第二条 lane？建议先严格 1 条。
2. **主动 run 与同一 Agent 的聊天 run 可并行**：用独立 lane；页面写锁/审批由现有机制
   兜底。若产品要求「用户聊天时后台绝对不跑」，可加 target 级开关，但默认建议允许。
3. **外部任务以事件为事实来源**：状态/决策/结果都进事件，进程内任务中心只做缓存。
   这是 P1 的主要改造范围。
4. **默认会话**：`thread_id` 为空时进入执行者收件箱会话，不写进用户的当前聊天会话；
   需要跨会话投递的事件必须显式带 `thread_id`。

如果这四点确认，P0 可以先不碰 goal/team/task 的现有调度，用一个开关接入新的
`agent_event` 入口和一两条测试事件源，先验证「claim → client run → settle」全链路。
