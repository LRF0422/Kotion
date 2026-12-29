# AI 会话持久化：引擎拥有的会话日志

> **2026-12 本地优先更新**：桌面端会话索引、分组和 transcript 已由
> `LocalAgentSessions`（`app.agent`）承载，客户端 localStorage 索引/迁移 transcript
> 已移除（localStorage 只留 active/open-tab/折叠等视图偏好）。本文的 `agent_chat_session`、
> `SessionTranscriptProjector`、`/sessions/{id}/import` 等描述保留为服务端 legacy
> （旧客户端/旧数据）记录。

## 一句话

客户端不再回传历史、不再写库。引擎维护**规范消息日志（model log）**作为模型上下文的唯一来源，
UI transcript 只是它的**纯投影**（可重建缓存）。这是对 DSH 分层（session log → projection → query，客户端只读）的落地。

| 层 | 载体 | 谁写 | 作用 |
|----|------|------|------|
| 事实来源 | `agent_run_checkpoint`（每 run 模型可见对话）+ `agent_run_event`（append-only 事件） | AgentLoop | 可重放、可恢复的 run 日志 |
| 规范会话日志 | `agent_chat_session.model_messages_json`（`{m: ChatMessage, t: 时间}` 数组） | `SessionTranscriptProjector` | 模型上下文唯一来源 |
| UI 投影 | `agent_chat_session.messages_json`（UI `Message[]`） | `SessionTranscriptProjector`（由 model log 纯推导） | 展示读模型 |
| 客户端 | 内存 messages（由 `LocalAgentSessions` 投影） | 前端 | 本地优先桌面只读本地会话 |

## 关键改动（打破原设计）

1. **客户端只发本轮用户消息**。`Chat.tsx` / `AIAssistantPanel` 不再调用 `getHistoryForAI`
   （该模块已删除），`agent.start([{role:'user', content}])`。历史由引擎提供。
2. **引擎重建上下文**。`DefaultRunSupervisor.create` 调 `SessionTranscriptProjector.prepareHistory`
   拿回完整会话，经 `CommandRunInput.messages()` 交给 `AgentLoop.initFreshCheckpoint`；
   子 run（delegate）仍用调用方任务消息、不投影。
3. **跨 run 累积**。`prepareHistory` 追加新用户消息；`onRunTerminal` 把本轮 checkpoint 产出的
   assistant/tool 消息插入会话日志（`inputMessageCount - 1` 位置，见下）。
4. **UI 投影由规范日志纯推导**。`toUi(modelLog)` 每次写库时重算，二者不可能分叉；
   不再单独 append UI。
5. **自动压缩在客户端每次模型请求前执行**（`packages/common/src/ai/host/context-compaction.ts`；
   可用 `AgentRunEngineOptions.compactContext = false` 关闭，此时完整历史原样发送，超窗口由
   provider 直接拒绝）。
   原服务端 `ContextManager.assemble` 随服务端 loop 一起移除。规范日志保留完整历史，
   服务端不再把模型日志折叠成摘要后写回——那会连同 `messages_json` 的 UI 投影一起丢掉旧轮次。
   压缩是确定性的：**工具结果（`tool` 消息）及产生它们的 assistant `tool_calls` 永不折叠、
   永不改写**——无论预算多紧都原样保留，它们是本轮和历史的观测证据。请求在预算内时全部消息
   原样发送；超预算时只把**最旧的非工具对话**（旧的用户/助手正文）折叠成要点摘要，保留当前
   run 的输入/产出与助手正文结论、最新的稳定/每轮上下文块、工作记忆以及技能/工具发现载荷。
   折叠摘要的总长与单行上限是 3200/320 字符。折叠完仍超预算时，只兜底截断超大的**非工具
   消息**（例如超长粘贴）；工具结果不参与，超出模型窗口时由 provider 拒绝而不是静默丢证据。
   同一段历史总是生成同一份请求字节，且
   不写回 `model_messages_json`——压缩只影响模型上下文，UI transcript 与用户可见的历史不丢。
   checkpoint 超限时的降级同样不改写工具结果与 `tool_calls` 参数，只压缩叙述性消息。
6. **注入上下文分「稳定 / 每轮」两段持久化**（不再「本轮插入、下轮丢弃」）：
   - 稳定段拆成两块，各自带标记、各自只在内容变化时追加一次：
     - `__context_stable__`（**技能片段 + 技能索引**）由 `ContextManager.buildSkillsContext` 生成。
       片段只常驻「框架型」技能（`source=builtin`，或打了 `essential` 标签：页面编辑策略、能力发现机制、
       场景框架），其余插件/市场技能的**完整说明按需加载**：run 里每条只带一行
       `【技能名】name：用途（工具：…）`，`load_skill` 的 tool 结果里带回完整片段和工具 schema。
       这样提示词随技能**条数**线性涨（约 100 字符/条），而不是随说明总字数涨；
     - `__context_tools__`（**deferred 工具目录**）由 `ContextManager.buildDeferredToolsContext` 生成。
       目录默认只给「名称 + 参数签名」（`context.deferred-tool-desc-limit: 0`，描述交给技能片段），
       且**不隐藏任何工具**（name/signature 齐全，想调就能调）。
       它单独成块的原因：`load_skill` 每加载一个技能都会改变目录，如果和技能片段共用一块，
       每次 load 都会把整段（数万字符的）技能目录重贴一遍。
   - 每轮段（记忆 / 画像 / 摘要 / 绑定页面提示，`name=__context__`）小且逐轮变化，每轮追加。
   三块都位于历史之后、本轮用户消息之前，下一轮请求是上一轮的**字节前缀扩展**，跨轮缓存不再在注入点断裂；
   UI 投影与画像/技能/会话摘要消费方按标记跳过。`forLog` 对注入上下文使用独立的大上限
   （`MAX_INJECTED_CONTEXT_CHARS`）——通用的 2 万字符截断曾把目录整段切掉，导致所有 deferred 工具不可调用；
   技能说明按需加载后，注入段不再随已安装技能数线性膨胀到该上限。
   绑定页面提示走 `CreateRunRequest.contextNote`，**不再拼进 `systemPrompt`（index 0）**。
7. **压缩不写回 model log**。客户端每次构造模型请求时按确定性规则裁剪/折叠，结果只存在于请求里；
   `model_messages_json` 与 UI transcript 保持不变。之所以不把压缩后的会话写回，是因为该列同时是
   UI transcript 的来源，覆盖它会让已被压缩的历史回合从用户回滚里消失。没有引入需要持久化的模型摘要：
   同一段历史在任何实例、任何一次重启后都会生成相同的压缩前缀。
8. **deferred 工具首次调用即并入 `tools`（不冻结）**。技能自带工具（如插件开发台的 20 个）在首次
   调用后会被提升为已声明工具：provider 在历史里出现该 `tool_calls` 时必须能在 `tools` 中找到对应
   函数，否则拒绝请求——把它从工具列表挪走会让插件开发等技能工具流程直接不可用。
   代价是每个新用到的 deferred 工具会作废一次前缀缓存（工具列表改用插入顺序，只追加不改写），
   这个取舍必须接受：不能为缓存牺牲可调用性。
9. **已发现的技能按会话记忆（客户端）**。`load_skill` 的投递只对**当次 run** 生效：路由池随 run
   结束消失，下一轮只认客户端重新发来的工具。所以客户端按 `conversationId` 记住加载过的技能名
   （`packages/common/src/ai/skills/loaded-skill-cache.ts`），并在后续每一轮的
   `buildAgentRunInputs(catalog, { loadedSkills })` 里把它们的工具放进 **`deferredTools`**：
   首步即可调用（后端 deferred 池 + 稳定段目录列出），**不进 `tools` 数组**——数组在消息之前渲染，
   往里加 schema 会让整段历史的前缀缓存作废一次。参数结构本就在上一轮 `load_skill` 的 tool 结果里
   （规范日志会带上），技能自己的**完整说明**也随同一个结果返回（更早的说明见规范日志），
   所以模型不需要、也不该再加载一次。技能被卸载、或当前场景跑不了它的工具时，
   这些名字匹配不到活目录里的内容，自然不再下发（活目录始终是唯一事实来源）。
10. **信封只带限定窗口，规范日志仍保留完整历史**。客户端执行一个 run 需要的 `messages` 视图由
    `SessionTranscriptProjector.envelopeHistory` 生成：最多 400 条且约 2MB UTF-8，更早轮次折叠为
    一条用户诉求摘要；envelope 同时写 `historyInsertIndex`（完整规范日志中的插入位置）。
    finalize 仍把本轮产出写到该位置，UI transcript 仍由完整规范日志投影。这样 envelope、checkpoint、
    finalize 请求不会随整段会话无限复制，同时不会像早期 400 条折叠那样删掉用户可见历史。
    索引权威地落在 `agent_run.history_insert_index`（V60），envelope 只作兼容/诊断副本。

## 顺序与并发

客户端可能在收到 `run.completed` 后立刻发起下一轮，而上一轮的 `onRunTerminal` 还没跑完。
因此每次投影写入都在**按 conversation 的进程内锁**下进行，并把本轮的产出插入到
`checkpoint.inputMessageCount - 1`（= 该 run 建 checkpoint 时的会话日志长度），而不是盲目追加到尾部。
这样即使下一轮的用户消息已先落库，助手回复仍排在它前面。测试 `terminalRunInsertsBeforeANewerTurnsUser` 固定该行为。

## 写入失败与补偿

- `prepareHistory` 在用户 turn 落库失败（异常或 CAS 耗尽）时**抛错**，创建 run 的事务一起回滚，
  不再带着未落库的用户消息启动运行（否则答案会按错位的边界插入）。
- 终态投影失败（异常或 CAS 耗尽）会向上抛，`agent_run_terminal` 幂等行被删除，客户端 finalize
  可重试；`ClientRunReaper` 另有周期补投影扫描，覆盖客户端 3 次重试后放弃或页面已关闭的终态 run。
- 输入的 ack 延迟到**包含它的 checkpoint 写成功**之后；更早的 ack 在刷新/接管时会看到输入已消费
  但 state 里没有它，表现为用户插话消失。
- 会话列表按页读取（`limit`/`offset`），客户端加载全部页；200 条不再成为不可见的历史上限。

## 迁移

- 旧的 `messages_json` UI 投影（V26/V27 时代）：当规范日志为空时，`fromUi` 从 UI 投影重建规范日志（一次性）。
- 升级前的 localStorage 全量历史：本地优先桌面已移除 localStorage 索引/迁移 transcript
  的读取与写入；服务端 legacy `/sessions/{id}/import` 仍保留给旧客户端。旧 pre-engine
  localStorage 聊天不再自动导入，需要时从旧版本导出。
- 清空对话走 `DELETE /sessions/{id}/transcript`，同时清本地迁移副本；下一次只带新消息，不会把旧历史种子带回来。

## REST API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/agent/v1/sessions` | 会话索引（元数据；`limit` + `offset` 分页） |
| GET | `/api/agent/v1/sessions/{id}` | 含引擎投影 transcript |
| PUT | `/api/agent/v1/sessions/{id}` | 仅 UI 元数据（title / @-page）；messages 被忽略 |
| POST | `/api/agent/v1/sessions/{id}/import` | 一次性迁移（仅接受更长） |
| DELETE | `/api/agent/v1/sessions/{id}/transcript` | 清空对话 |
| DELETE | `/api/agent/v1/sessions/{id}` | 删除（幂等） |

会话的**归档**（`archivedAt`）是 UI 元数据，走同一个 `PUT /sessions/{id}`：时间戳归档、`null` 恢复，
不删除 transcript、不推进 `update_time`。详见 **[docs/AGENT_SESSION_ARCHIVE.md](AGENT_SESSION_ARCHIVE.md)**。

## 会话任务清单（todos）单独持久化

任务清单（`update_todos`）在 transcript 里只是"某轮回复的附属数据"，且只有 run 到终态才落投影——
用户中途离开会话就找不回未完成任务。现在它另存一份：引擎在 `update_todos` 执行成功时写入
`agent_session_task`，并通过 `GET /api/agent/v1/session-tasks` 暴露跨会话的未完成任务。
详见 **[docs/AGENT_SESSION_TASKS.md](AGENT_SESSION_TASKS.md)**。

## 与 DSH 的剩余差距

- **无 live follow / 全局 seq**：读仍是快照式 `GET`，没有 `dsh-api-session-controller` 那种
  follow + 分页 + 断线重连。当前 SSE 只在单 run 内流式。
- **UI 投影不携带工具时长/成败/用量**：它是 model log 的纯推导，工具步骤的 `status` 统一为 success、
  无 duration、无 per-turn usage（model log 本身不含这些）。live 轮次仍有完整信息。
- **无格式版本迁移链**：DSH 用 `dsh-session-format-*` 不可变代际；这里靠 DB 列 + `schema_version`。

## 验证

```bash
# 前端
npx tsc -p packages/common/tsconfig.json --noEmit
npx tsc -p packages/plugin-ai/tsconfig.json --noEmit
npx tsc -p packages/core/tsconfig.json --noEmit
pnpm --filter @kn/common check:agent-context
pnpm --filter @kn/common check:agent-runtime

# 后端
cd backend/knowledgecloud
JAVA_HOME=../../.toolchain/jdk-17.0.20+8/Contents/Home mvn -o \
  -pl knowledge-service/knowledge-agent-skills -am test
```

## 涉及文件

后端：
- `script/migration/V26__agent_chat_session.sql`、`V27__agent_chat_session_projection.sql`、
  `V28__agent_session_model_log.sql`
- `core/session/SessionTranscriptProjector.java`（规范日志 + 投影 + 锁/插入）
- `core/session/ChatSessionStore.java`、`core/entity/AgentChatSessionEntity.java`、
  `core/mapper/AgentChatSessionMapper.java`
- `core/checkpoint/Checkpoint.java`（`inputMessageCount`）、
  `core/loop/AgentLoop.java`（`initFreshCheckpoint` 记录边界）、
  `core/supervisor/DefaultRunSupervisor.java`（`prepareHistory` / `onRunTerminal`）
- `core/web/ChatSessionController.java`、`core/web/dto/*`

前端：
- `packages/plugin-ai/src/ai/menu/Chat.tsx`、`AIAssistantPanel.tsx`（只发新消息）
- `packages/plugin-ai/src/ai/menu/useChatSessions.ts`、`chat-session-api.ts`
- `packages/common/src/ai/agent/types.ts`、`client.ts`
- 删除 `packages/plugin-ai/src/ai/menu/chat-persistence.ts`（`getHistoryForAI` 已无意义）
