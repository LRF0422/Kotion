# Agent 架构健壮性审计

- 日期：2026-12-23
- 范围：客户端 hosted run engine / manager / journal / event channel、宿主适配层、
  Java 端 host/session/projection/lease/reaper/event/checkpoint/scheduler、会话读取与列表。
- 方法：三路只读代码审查（后端、客户端、长运行/资源预算）+ 关键缺陷修复 + 回归测试。
- 相关文档：[AGENT_SESSION_RECORD_LOSS_AUDIT.md](AGENT_SESSION_RECORD_LOSS_AUDIT.md)
  （上一轮会话记录丢失修复）。

## 总结

当前架构的**正常单窗口路径**相对稳固：租约 + fencing token、事件序号 CAS、终态吸收、
客户端工具 90s/180s 超时、审批超时、运行锁和 session 投影的 CAS 都有保护。

主要健壮性风险集中在四个方向：

1. **run 级预算仍不完整**：已加绝对步数安全上限（默认 5000，超限以 `run_step_limit` 失败）；
   legacy `maxSteps` 仍不强制，时长/token/工具调用预算和可恢复暂停仍未实现。
2. **会话级总量仍无最终上限**：envelope/checkpoint/finalize 现在只带受限历史窗口；但完整规范
   日志仍保留在 session 列中并每轮全量重写，host 辅助表也没有保留清理。
3. **终态收尾与恢复仍有不一致窗口**：terminal 行/投影同事务、soft-skip 状态、终态事件
   flush→finalize→publish 顺序和事件 replay 已补齐；被回收的非终态 run 与终态输入竞态仍是断点。
4. **伸缩性**：goal/team 的全局扫描、reaper/补投影查询、会话列表 OFFSET 分页、单调度线程、
   LLM 代理的同步配额等待，在多用户/长会话下会放大延迟和资源占用。

## 本轮已修

| 项目 | 修复 |
|---|---|
| 缺少事件读取端点 | 客户端一直调用 `GET /runs/{id}/events` 回放，但服务端只有 POST。已补服务端只读端点（归属校验、`afterSeq`/`limit`），并在客户端把可能由平台序列化成字符串的 `seq`/usage 统一转回 number |
| checkpoint 体积判断错误 | 客户端原先用 JS `.length`（UTF-16）对比服务端 8MB UTF-8 字节上限；中文/emoji 长会话会先发超限包、压缩后又超限。已改用 UTF-8 字节计算，并在首次超限后直接走压缩副本，避免每一步重复上传超大 payload |
| 压缩副本损坏恢复语义 | 保留工作记忆（仅 20k）；tool_calls 参数不再截断成非法 JSON，改为合法的截断标记对象；原 live state 和 finalize 投影保持完整 |
| 后台 tick 互相阻塞 | `runHostTick` 的 goal / team / orphan recovery 改为各自 try/catch；即使某个接口持续 500 也不会永远跳过孤儿恢复；在没有聊天界面挂载时也能懒创建 hosted client |
| 子 run 等待计时器泄漏 | `waitForSubAgents` 的 `setTimeout` 在 Promise.race 结束后清理 |
| 终态收尾原子性 | `RunTerminalStore.finalizeRun` 改为 `@Transactional(isolation=READ_COMMITTED)`，terminal 幂等行与 session 投影同事务提交/回滚；进程在两者之间崩溃不再留下“已终结但未投影”的行 |
| reaper 批内头阻塞 | `selectStaleClientActive` SQL 直接排除仍持有有效租约的 run，避免长时间挂起但心跳正常的 run 占满每批 50 条、饿死真正的死 run |
| 本地事件缓冲缺口 | manager 订阅时先补齐 durable 前缀（空缓冲也会用 `committedSeq` 补），只读取服务端已确认的 seq；channel 领先 durable 时等待提交而不是误报 gap；逐 seq 连续性校验；`resume` 走同一路径 |
| 长会话进入 envelope 的体积 | 新增客户端历史窗口（最多 400 条 / 约 2MB UTF-8，字节上限对任意消息数量生效），旧轮次折叠为诉求摘要；`historyInsertIndex` 同时写到 `agent_run.history_insert_index`（V60），finalize/repair 不再依赖 envelope 是否可读。完整规范日志和 UI 投影不变 |
| 超大事件打死整条 run | `fitOversizedEvent` 现在也截断 `content`/`plan`、把超大 `args` 换成合法截断标记，并对其它字段做最后一级通用压缩；最终 transcript 仍从完整 state 投影 |
| 终态 run 内存无界 | manager 默认只保留最近 100 个终态 run（可配 `maxRetainedTerminalRuns`，0 关闭）；只在 engine 任务（含 finalize）结束后淘汰、按完成顺序，并保护仍在活跃父 run 的 delegations 中的子 run |
| delegate 扇出无限制 | 服务端创建子 run 时对父 run 行加 `FOR UPDATE` 锁，校验存在、同用户/租户、非空 parentId、非终态，沿父链计算真实嵌套深度，并限制活跃直接子 run 数（默认深度 2、每父 16 个活跃；depth=0 表示禁止 delegate） |
| 调度线程互相阻塞 | `spring.task.scheduling.pool.size=4`，reaper、补投影、后台任务租约清扫和事件留存清扫不再共享唯一线程 |
| 补投影失败风暴 | V59 给 `agent_run` 加 `projection_attempts`/`projection_next_attempt_at`/`projection_last_error`；repair 只处理超过 120s 且无活租约的 run，失败按 1m→2m→…→6h 指数退避，成功后清零 |
| run 无限循环兜底 | 新增独立于 legacy `maxSteps` 的 `safetyMaxSteps`（默认 5000，服务端配置、envelope 下发）；客户端超限以 `run_step_limit` 失败并明确报错，避免 goal/team/plugin 等无交互 run 永久循环 |
| 当前 run 的重复读误报 | `consumeLoopNudge` 只扫描 `inputMessageCount` 之后的当前 run 消息，旧会话里的相同调用不再让新 run 首轮就消耗 nudge 预算 |
| parked 状态的 ack 抖动 | `consumeInbox` 应用输入后，若 run 即将因 pending tool/plan 返回 parked 且有未 ack 输入，先写一次 checkpoint；写失败则保持 pending 安全重放 |
| 投影 soft-skip 无重试 | V61 给 `agent_run_terminal` 加 `projected`（新行 0、完成/无目标置 1）；finalize 对已有 0 行加锁接管，reaper 按 `projectionSettled` 记录失败/退避，soft-skip 不再被当成已投影 |
| 终态事件时序 | 终态事件改为 `flush → finalize → publish`；manager 在本地任务未 settle 时忽略 heartbeat.terminal，事件 drain 也不提前吐出未发布的 durable 终态 |
| delegate 并发竞态 | 父 run 行 `SELECT … FOR UPDATE` 锁住后再计数/插入；父 run 已终态或状态非法时拒绝创建子 run |
| 终态 run 被淘汰后不可用 | 淘汰前保存轻量 `RunView` + 最后文本快照；`getView`/`streamEvents`/`waitForSubAgents` 可从快照或 durable 日志恢复 |
| 用户动作级 create 幂等 | `CreateRunInput` 支持 `clientRequestId`；manager 原样传递，编辑器按用户动作生成稳定 key，成功创建/恢复后清理，重试复用同一个 key |
| history index 越界 | projector 对显式 `historyInsertIndex` 不再静默 clamp；索引超出当前 canonical log 直接失败，交给 finalize 重试/backoff |
| finalize 载荷上限 | 服务端按 checkpoint 字节上限校验客户端 finalize projection；超限时丢弃该 projection、回退到已存 checkpoint，避免超大 LONGTEXT 写入 |
| 创建事务的 CAS 可见性 | `DefaultRunSupervisor.create/createChild` 改为 `READ_COMMITTED`，并发创建时 `prepareHistory` 的 CAS 重试能看到其他事务已提交的日志 |
| history index 漂移 | V62 给 `agent_run` 加 `history_anchor`（创建时历史尾部消息的 SHA-256）；finalize 先验证原索引，再按锚点定位真实插入点，会话头被裁剪或别的 run 插入后也不会错位，找不到/多解则失败重试 |

上面各项是这一次健壮性检查中落地的代码修复。其它项是已确认、尚未在本轮处理的风险。

### 第二轮复审补充

复审再次独立检查了本次全部改动（后端与客户端各一路），并修掉了其中会直接造成错误插入、
重复执行或错误 ack 的回归：

- 父 run 可伪造/跨用户挂接（只校验了 depth/count，没有 owner 校验）→ 现在必须存在且同用户/租户；
  child session 的 `parentSessionId` 改由已校验父 run 的 conversationId 派生。
- envelope 字节上限在消息数 <=400 时会提前 return → 现在字节上限对所有消息数生效，并用测试覆盖。
- 窗口运行只把 `historyInsertIndex` 放在 envelope JSON → 新增 V60 服务端列；envelope 不可读时
  finalize 仍使用列值，且 envelope 读/解析异常不再被静默吞掉。
- repair 扫描可能抢在客户端自己的 finalize 之前 → 现在只选修超过 120s 且没有活租约的 run。
- 终态 run 淘汰发生在 finalize 之前（可能触发同 host 重认领）→ 现在只在 engine task 结束、
  且按完成顺序淘汰；活跃父 run 的子 run 受保护。
- 事件 gap bridge 在空缓冲/durable 未追平时误判或跳过、`resume` 绕过 bridge → 现在记录
  `committedSeq`，空缓冲用 durable 读；channel 领先 durable 时等待；增加连续性检查；`resume`
  与 `streamEvents` 共用 drain。
- 旧会话中的重复读读取被算进当前 run 的 loop nudge；parked 返回前应用了输入却不写 checkpoint
  → 分别收窄扫描范围和补 checkpoint。

## 仍未解决（继续修复后）

以下按剩余风险排序（前几项仍是高优先级）：

1. **终态输入竞态**
   - `sendMessage` 在 append 成功而 run 随即终态时仍会返回 false 并留下 pending input；服务端目前
     有意保留迟到输入（只供 UI 查询）。终态 flush/finalize 期间到达的插话也可能不在 checkpoint
     中，成功终态前没有最后一次输入排空。
2. **客户端 finalize 仍只重试 3 次**；补投影没有 dead-letter/尝试上限（服务端已对超大 finalize
   projection 做回退，但仍非完整的增量协议）。
3. **完整规范日志仍无会话级容量上限/归档与 host 表 TTL**；每轮仍全量读写两个 LONGTEXT。
4. **其他仍待办**：`prepareHistory` 的 CAS/事务边界、同一 `clientRequestId` 并发创建、
   旧 engine halt / closed 非终态 run 恢复、远端 pending input 窗口、远端 LLM 同步等待/SSE
   超时、goal/team 全局扫描、会话列表 keyset 分页、UI 加载竞态/step 级虚拟化等。

### 发布注意

- 本批需要先执行 V59、V60、V61、V62 四个迁移再部署服务端；V60 的 `history_insert_index`
  是窗口运行的创建时索引，V62 `history_anchor` 负责在会话头移动后重新定位插入点。
- 旧版服务端不认识 windowed envelope 的 `historyInsertIndex`，回滚服务端会让窗口运行在
  finalize 时按约 400 条窗口边界插入；必须按“服务端先升级、客户端后升级”的顺序发布，回滚时
  同时回滚客户端/清理 windowed 在途 run。

## 未处理的重点发现

### P0-1 run 预算（已加安全上限，完整预算仍需产品决策）

- `AgentRunEngine.drive()` 是 `for(;;)`，只有取消/终态/park 出口；`maxSteps` 不再强制，
  `budget_decision` 也只把 budget 加回去，没有检查。
- 已增加 `safetyMaxSteps` 绝对步数上限（默认 5000）。它是独立于交互式 `maxSteps` 的安全兜底，
  超限时 run 以 `run_step_limit` 失败；不会把 plugin task 默认 16 步这种小型 legacy budget
  重新变成失败点。
- 但仍没有累计 token/cost 阈值、运行时长上限或最大工具调用数；模型只要持续返回工具调用，
  run 仍可以在 5000 步内消耗大量资源。现有 loop nudge 只有最多 2 次软提醒。
- 服务端创建 run 时校验过配额，但 `/llm/stream` 执行期间没有按 run 的累计 token 硬拒绝。
- 建议：增加可配置的 run 预算（steps / wall-clock / tokens / tool calls），超限进入**可恢复的
  suspended 状态并给明确原因**，而不是静默失败或无限继续；delegate 子 run 继承预算。

### P0-2 会话日志仍无最终总量上限，长会话写入成本持续增长

- 移除 400 条折叠后，`model_messages_json` 保留全部历史；`prepareHistory` 每次读写整列，
  同时在 `messages_json` 重算完整 UI 投影。本轮已把 envelope 改成受限窗口（checkpoint/finalize
  随之带上窗口而不是全会话），但完整日志本身仍没有 bytes/messages 上限，旧历史不会归档或分段；
  每轮仍全量读写两个 LONGTEXT。host 辅助表也没有保留清理；用户删除会话不清理 run 相关表。
- 单条 1M 对话/4M 图片的上限只是单条保护，不是会话保护；server 侧 `SELECT *` 读 transcript 时
  还会读出不需要的 model log。客户端每个 step 仍 checkpoint 当前窗口+本轮产出。
- 建议：增加会话级容量模型（归档/分段/blob）与 host 辅助表 TTL；避免每轮全量重写完整日志。

### P1 finalize 与终态收尾

本轮已修复：`terminal` 幂等行与投影同事务（`RunTerminalStore` 加 `@Transactional`）、
读取 checkpoint 失败改为可重试；补投影已记录 attempts/next_attempt_at 并指数退避（上限 6h，
成功清零）；soft-skip 现在通过 `projected` 标志留给 repair 重试，终态事件在 flush 与
finalize 之后才发布给 UI。但仍**没有 dead-letter/尝试上限**，永久失败会持续低频重试到 7 天窗口结束。
以下为仍未处理的部分。

1. **客户端 finalize 只重试 3 次**：之后仅告警；虽已有服务端补投影扫描和退避，但扫描仍没有
   dead-letter/告警。
2. **finalize 请求仍携带窗口 + 本轮产出，服务端无消息数/字节校验**；大窗口或超长本轮产出可能
   超出请求体或 30s 超时。建议增加大小校验，并进一步只传增量或引用 checkpoint。

### P1 恢复、并发与生命周期

本轮已修复：终态 run 内存保留设上限；delegate 服务端校验深度与活跃子 run 数。以下为仍未处理的部分。

1. **非终态 closed run 不被恢复**：`recoverOrphanedRuns` 遇到 `this.runs.has(runId)` 就跳过；
   lease lost/engine crash 后的 closed 非终态 run 没有 UI attach 机会，可能永久停在半途。
   另外 close/shutdown 目前不 halt 仍在 drive 的旧 engine，重开时可能与旧 engine 并行。
2. **输入幂等键从内容哈希改为每次随机**：append 请求响应丢失后，调用方可能重试并产生重复 turn；
   需要由用户动作生成一次 message/action id 并沿重试复用（同 run 相同文本仍是两条合法消息）。
3. **远端 pending input 的窗口**：`complete()` 只看本地 inbox；另一个设备在最后一次 heartbeat
   之后追加的 user_message 不在 inbox，本地正常写终态后该输入不会再被消费。
4. **prepareHistory 在 @Transactional 内做 CAS 自旋**：并发创建时其他事务提交在当前 RR 快照里
   看不到，5 次后抛错；同时 `cancelActiveByConversation`/Redis 配额/热状态在事务外，失败后
   不会回滚，会出现「新请求失败，但把旧的运行取消了」。
5. **同一 clientRequestId 并发创建**：两个请求都查不到后在唯一键上冲突，第二个返回失败而不是
   返回已存在的 run。

### P1/P2 资源与伸缩

- **LLM 代理**：`/llm/stream` 在 servlet 请求线程上等待最多 180s 的 provider slot；`SseEmitter(0L)`
  无超时。慢客户端/半开连接可能占住线程和席位。
- **调度**：本服务已把 `@Scheduled` 线程池提高到 4；但 goal/team tick 仍含全局扫描，所有用户
  每 20s 各跑一次，批次可能被其他用户占满，且单个 tick 内仍同步等待 LLM。
- **会话列表**：OFFSET 深分页 + `archived_at IS NOT NULL` 表达式排序无覆盖索引；客户端每次会话
  事件都全量重扫最多 50 页，任一页失败会丢弃已取部分；page 期间会话排序变化会跳过/重复。
- **transcript 读取**：`GET /sessions/{id}` 返回完整 messages，前端按 message 行虚拟化，
  但一个 run 的几百个 steps 是单条 assistant 消息内部数组，一次性全渲染。

### P2 其它健壮性点

- 工具超时/取消只 reject 外层 Promise，底层 mutating 工具可能继续执行并提交；
  用户停止不能中止已开始的工具。
- checkpoint 副本仍会丢弃图片 contentParts，且 ack 在压缩 checkpoint 成功后发送；
  崩溃恢复时可能出现“输入已 consumed 但内容/图片不在持久副本中”。ack 持续失败且
  `appliedInputIds` 超过 200 条后，心跳可能重放旧输入。
- `applyUserMessage`/steer 已完成 contentParts 修复；但事件中 `user.message` 仍只有 content，
  replay 后的 UI 需要从 checkpoint/其他来源恢复图片。
- `waitForSubAgents` 不响应插话（只能等子 run 结束/超时或 cancel），长等待期间用户 steer 不生效。
- `readState`/`writeState` 解析或序列化失败会回退到空状态/`"[]"`，极端损坏下可能导致下一次写入
  覆盖旧记录；建议解析失败上抛、禁止空状态覆盖非空旧值。
- 读/写 transcript 的异常分支、导入接口的非 CAS 覆盖、陈旧设备 metadata PUT、会话删除与 run
  级联清理等仍需专项处理。

## 建议的修复顺序

1. **run 预算**：已加绝对步数安全上限；仍未补时长/token/tool-call 预算与可恢复暂停；delegate 继承
   预算也没做。
2. **收敛持久化体积**：envelope/checkpoint/finalize 已改受限窗口；完整会话日志还没有上限/归档/
   host 辅助表 TTL，每轮仍全量读写两个 LONGTEXT。
3. **终态与恢复语义**：terminal 行与投影已原子化、补投影已退避、事件读取已补；终态事件
   flush→finalize→publish 顺序与 soft-skip 状态已修；dead-letter/告警仍未做。
4. **客户端生命周期**：终态 run 淘汰/快照、事件 gap 补齐、用户动作级 create 幂等已做；
   halt 旧 engine、恢复 closed 非终态 run、终态输入竞态、远端 pending input 窗口仍未做。
5. **伸缩与调度**：reaper SQL 过滤活租约、调度线程池已做；goal/team SQL 按 owner 过滤并去同步 LLM、
   会话列表 keyset 分页 + 索引、`/llm/stream` 异步配额/快速 429 + SSE 超时仍未做。
6. **UI 与边界**：transcript 分页/step 级虚拟化；加载竞态、乐观消息本地 journal、错误分类；
   单事件降级与 tool 取消边界。

## 验证

本轮改动后的测试：

- Java：`knowledge-agent-skills` 模块全量 **621 tests, 0 failures, 0 errors**（含新增
  `HostRunEventStoreTest.readEvents...`、事件读端点映射、投影失败/CAS、分页/补投影、
  envelope 窗口与 `historyInsertIndex` 用例）。
- TS：`pnpm --filter @kn/common check` 全量通过（agent-runtime 139、agent-manager 37、
  agent-context 21）；`@kn/common`、`@kn/core` 构建通过。
- `pnpm check:agent-host-only` 通过；`git diff --check` 干净。
