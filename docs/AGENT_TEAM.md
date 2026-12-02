# 常驻 Agent 团队（Resident Agent Team）

> 实现：`knowledge-service/knowledge-agent-skills` 的 `com.knowledge.agent.core.team`
> 迁移：`script/migration/V51__agent_team.sql`
> UI：沿用现有聊天（`/ai` + dock）；每个新会话在创建 run 时绑定主 Agent
> 相关：[SUPER_AGENT_ROADMAP.md](SUPER_AGENT_ROADMAP.md)、[AGENT_GOALS.md](AGENT_GOALS.md)

## 一句话

**常驻的是团队身份和收件箱，不是线程。** 每个用户有一个主 Agent（coordinator）；外部事件进入团队总线后，
调度器唤醒空闲的主 Agent，主 Agent 用 `team_spawn` 拉起成员、用 `team_publish` 收结果；
成员完成或提问都会变成总线事件，再次唤醒主 Agent。所有过程都落在现有聊天 UI 里
（主 Agent 的会话 + 工具卡片 / 子 agent 树），没有独立的团队面板。

## 为什么不是「一个永不结束的 run」

现有 run 是有限执行单元：一个 loop 线程、租约、checkpoint、预算、终态。把主 Agent 做成永不结束的
run 会占线程、无法升级、崩溃恢复复杂、成本不可控。

```
agent_team（常驻实体）
  │  外部事件 / 成员完成事件
  ▼
客户端 tick（每 20s POST /teams/tick）
  │  TeamScheduler 单次有界结算/唤醒；主 Agent 空闲？→ 建一个有限 coordinator run（host=client）
  ▼
coordinator run（跑完即退）
  │  team_spawn / team_publish
  ▼
member runs（有限 run）→ 结果以事件回到总线
```

用户感知「它一直在」；系统里「有事才醒来，醒来就把活干完」。

## 概念模型

| 概念 | 表 | 说明 |
|---|---|---|
| 团队 | `agent_team` | 每用户一个；主 Agent 身份 + 输出会话 + ingest token |
| 成员 | `agent_team_member` | role（coordinator/researcher/coder/reviewer/custom）+ 指令 |
| 总线 | `agent_team_event` | append-only：inbound.* / agent.* / system.*；有 from/to、状态、去重 |
| 运行 | `agent_team_run` | runId → team/member；终态后把结果写回总线 |
| 连接器 | `agent_team_connector` | **插件注册的配置**；宿主只存非敏感配置，不实现事件源 |

`run` 本身不需要新字段：工具用 `ToolContext.runId` 反查 `agent_team_run` 就知道团队/成员。

## 事件流

```
外部事件（插件投递）
  → agent_team_event(pending, to=coordinator)
  → 主 Agent 空闲 → startWake → 事件标记 processing
  → coordinator run：team_spawn(researcher)
  → member run：team_publish(agent.result) → 事件(to=coordinator)
  → 主 Agent 再次被唤醒 → 汇总 → 会话里给用户最终答复
```

- **一次只跑一个主 Agent**：主 Agent 运行中，事件留在队列；它结束后下一轮再唤醒。
- **成员可以并行**：同一团队的不同成员各自 run；同一成员默认也是「一次一个」（调度器检查 running）。
- **去重**：`(team_id, dedupe_key)` 唯一；webhook 重试不会重复投递。
- **失败重试**：派发前失败按 `max-event-attempts` 线性退避；超过上限标记 `failed`，时间线可见。
- **事件保留**：总线是 append-only，UI 可以回放；`status` 只表示投递状态。

## 团队工具（backend，随 run 自动可用）

| 工具 | 谁用 | 作用 |
|---|---|---|
| `team_spawn(role, task, name?, maxSteps?)` | 主 Agent / 成员 | 创建成员 run，立即返回；成员完成后发事件 |
| `team_publish(to, type, payload, key?)` | 所有团队 run | 给成员/主 Agent/广播发消息；结果、提问、补充信息 |
| `team_inbox(sinceId?, limit?)` | 所有团队 run | 读总线发给自己的消息（不改投递状态） |

`team_spawn` 创建的 run 与主 Agent 有 `parent_run_id`，但**不阻塞**父 run；结果通过总线回来。
成员 run 不投影进聊天会话，只出现在团队时间线；主 Agent 的最终答复投影进团队会话。

## API

`/api/agent/v1/teams`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 取/创建我的团队（首次返回 ingest token 一次） |
| GET | `/{teamId}` | 团队详情 |
| GET | `/{teamId}/timeline?sinceId=&limit=` | 事件 + 成员 + 最近运行 |
| POST | `/{teamId}/pause` / `resume` | 暂停/恢复派发（事件继续入队） |
| POST | `/{teamId}/token/rotate` | 轮换 ingest token（只返回一次） |
| POST | `/{teamId}/events` | 投递标准化事件（JWT 或 `X-Team-Token`） |
| GET | `/{teamId}/connectors` | 插件注册的事件源 |
| POST | `/{teamId}/connectors` | 插件注册/更新事件源配置（非敏感） |
| POST | `/{teamId}/connectors/{key}/enable` / `disable` | 启停事件源 |

事件体：

```json
{
  "source": "email",
  "type": "inbound.email",
  "key": "message-id-123",
  "payload": { "from": "...", "subject": "...", "body": "..." },
  "dedupeKey": "message-id-123",
  "connectorKey": "imap-work"
}
```

## 事件源：由插件提供，宿主不实现

这是硬边界：

- **宿主只做三件事**：存连接器配置（`agent_team_connector`）、接收标准化事件、调度团队。
- **第三方插件负责**：连接/认证/轮询/解析/验签。邮件用桌面 `net.socket*` 跑 IMAP，GitHub 用插件自己的
  token/API 或 webhook 服务；**凭证只进插件本地存储（safeStorage），不进服务端**。
- 插件注册：`POST /teams/{id}/connectors`（`connectorKey`/`pluginKey`/`name`/`config`），
  然后调用 `POST /teams/{id}/events` 投递事件（`X-Team-Token`）。
- 前端 SDK 已提供：`AgentClient.registerTeamConnector(...)` / `getTeamConnectors(...)` /
  `setTeamConnectorEnabled(...)` / `ingestTeamEvent(...)`；插件也可以直接走 HTTP。
- 插件存凭证：用桌面 `storage.secret*`（safeStorage）；`configJson` 里只放非敏感项
  （host/port/username/仓库名…），不要把 token/password 写进去。
- 宿主**没有** `mail.*`、没有内置 GitHub 解析、没有 OAuth 连接器。加事件源 = 装一个插件，不改内核。

> 通用 webhook 也走同一个入口：外部系统（或插件的转发服务）把 payload 归一化后 POST 到
> `/teams/{id}/events`。需要原始 webhook 接收+验签的，由插件/外部网关完成。

## UI：沿用原来的聊天，不另做团队页

- 新建/打开一个会话时，`EditorAgentController.create` 调用 `TeamService.prepareRootRun`：
  把该 run 标成 `teamRun=true`、绑定到团队 coordinator，并把会话设为团队输出会话。
  所以用户看到的就是**和主 Agent 的普通聊天**，只是它多了 `team_spawn` / `team_publish` /
  `team_inbox` 三个工具。
- 子 agent 的展示沿用现有 UI：`delegate` 的子 run 走原来的子 agent 树/卡片；
  `team_spawn` 成员的结果通过团队事件回到主 Agent，工具卡片显示在发起它的那一轮里。
- 外部事件唤醒的主 Agent run 会写到 `agent_team.conversation_id`；每次新会话会把它更新为
  当前会话，因此事件驱动的后续回复也出现在聊天列表里，而不是独立的团队面板。
- **团队输出会话跟随最近一次新会话**：`prepareRootRun` 会把 `agent_team.conversation_id`
  更新为当前会话，所以事件驱动的后续回复落在你最近用的聊天里；并发多个会话时是「最后活跃者赢」，
  需要按事件精确回投时再加 `event.conversation_id`。
- **没有独立 Team 页**；连接器配置由插件自己的设置页/安装流程完成
  （`AgentClient.registerTeamConnector(...)`），宿主不提供「添加 GitHub/邮箱」的页面。

## 安全与边界（P0）

- **团队归属**：每用户一个；JWT 只能访问自己的团队；外部投递用 team token。
- **外部内容信任级**：事件 payload 在提示里用 `<event-data>` 包裹，声明是数据不是指令；截断。
- **不实现事件源**：没有内置邮件/GitHub/IMAP；连接器由插件注册与实现。
- **成员 run 不投影到会话**：成员 run（`createChild`）不写聊天记录，避免多个 agent 交错；
  主 Agent 的 run 和工具卡片才是聊天内容。
- **团队工具只对团队 run 可见**：`Checkpoint.teamRun` 由团队调度器设置，
  `ToolGateway.buildToolsJson(..., teamRun)` 会过滤 `ToolSpec.teamOnly` 的工具；
  普通对话的工具目录里没有 `team_spawn`/`team_publish`/`team_inbox`。
- **无无限线程**：主 Agent 一次一个 run；事件排队。
- **主 Agent 的唤醒输入会出现在会话里**：主 Agent 的根 run 走正常会话投影，所以外部事件
  唤醒时，事件内容会作为 user 消息出现在该会话；最终答复也在。若只想保留最终答复，
  后续可改成 child run（不投影）或用 nudge 标记。
- **未做**：团队级 token 预算、跨团队协作、成员间直接点对点（当前经总线/主 Agent）、
  连接器凭证托管、团队时间线的实时 SSE（当前 3s 轮询）。

## 测试

```bash
cd backend/knowledgecloud
mvn -pl knowledge-service/knowledge-agent-skills -am test \
  -Dtest='Team*Test' -Dsurefire.failIfNoSpecifiedTests=false
```

覆盖：token 哈希/校验、团队创建、事件入队/去重/背压、成员发布路由、终态事件回写、
调度器唤醒/暂停/失败退避。

前端：`pnpm --filter @kn/common build && pnpm --filter @kn/plugin-main build`。

## 下一步

1. **连接器插件契约**：插件声明 `teamConnectors`（id/name/config schema/UI），Team 页直接渲染；
   当前是「插件自行调用注册 API + 自行做配置 UI」。
2. 团队时间线 SSE/长轮询（当前 3s）。
3. 团队级预算与并发上限；主 Agent 的失败恢复策略。
4. 成员之间的事件订阅（`to=member` 已在数据模型里，调度器已支持唤醒）。
5. 团队记忆：把总线摘要沉淀为团队级长期记忆。