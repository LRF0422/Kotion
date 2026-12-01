# 前端 Agent SDK 职责边界盘点（客户端跑 loop 的可行性）

> 只读研究笔记。仓库：`/Users/leong/Desktop/knowledge/Kotion`。
> 结论先行：**前端 SDK 已经拥有 loop 的「下半身」（事件→UI 状态、工具执行、审批、账本、租约、持久化），
> 但完全不拥有「上半身」（prompt、模型调用、seq 分配、turn 推进、goal/team 调度）**。
> 搬 loop = 保留全部下半身 + 新写上半身；风险不在代码量，在 6 个「事件流不是唯一真相」的隐含假设。

## 0. 路径校正

任务里给的 `packages/core/src/ai/kernel/*`、`packages/core/src/ai/plugin-agent/*` 实际在 **`packages/common`**：

- `packages/common/src/ai/kernel/`（use-workspace-agent.ts / use-workspace-document.ts / agent-pane.tsx …）
- `packages/common/src/ai/plugin-agent/`（types.ts / adapter.ts / registry.ts / live-editor.ts …）
- `packages/core/src/ai/` 只有 `agent/`（runtime.ts + browser-persistence.ts，共 408 行）和工具实现（`tools/*`）。
- `packages/core/src/ai/tools/register.ts` 存在（90 行），是「工具装配成 catalog」的入口之一。

## 1. 现状调用链（一条消息的完整生命周期）

```
用户输入 → surface hook → AgentClient.createRun → SSE → reducer → 前端工具执行 → resume → 终态
```

1. **输入**：`KernelConversation.tsx:480-495`（`/ai`）或 `ChatConversation.tsx`（dock）收键盘 → 本地 push 一条 user 气泡 →
   `send(text, {model, images, contextNote})`。`contextNote` 来自 `describeAgentTarget(session.targetArtifact)`（KernelConversation.tsx:151），
   自定义 agent 指引由 `buildCustomAgentNote()` 拼进来（use-workspace-agent.ts:285-287）。
2. **steer 优先**：`useWorkspaceAgent.send` 先 `agent.steer(messages)`（`use-editor-agent.ts:782-797`）→
   `client.sendRunMessage`（`POST /runs/{id}/messages`）。返回 `false`（run 已过安全边界/别的节点在跑）才新建 run。
3. **抢锁 + 建 run**：`useEditorAgent.start`（`use-editor-agent.ts:407-556`）：
   `lock.acquire(conversationId)`（Web Locks，失败即 "该会话正在另一个窗口…运行"）→ `generation++` → abort 旧流 →
   `resetPending()` / `resetReconnect()` / `executor.clearCache()` → `dispatch('creating')` →
   `client.getThread(conversationId, true)` 取旧 `activeRunId`（用于 create 半途失败时判定「是否已落库」）。
4. **createRun 载荷**（`use-editor-agent.ts:489-502` → `client.ts:279-290`）：`conversationId`、`messages`（只发本轮，历史在服务端）、
   `tools`（`AgentToolSpec[]`，含 schema）、`skills`（片段 + required/optionalTools）、`deferredTools`、
   `contextNote`、`spaceId`、`pageId`、`model`、`mode`、`temperature`、`maxTokens`。**没有任何 prompt 文本**。
   返回 `RunView`（`lastSeq/replayThroughSeq/token 计数` 由 `normalizeRunView` 从字符串转数字，client.ts:159-171）。
5. **落句柄 + 开流**：`store.save({conversationId, runId, lastSeq:0})` → `dispatch('run-created')` →
   `startStream(runId, 0)`（`use-agent-stream.ts:58-109`）→ `client.streamEvents`（`GET /runs/{id}/events?afterSeq=`），
   先 `acquireAgentStreamSlot('root')`（预算 4 条流，1 条留 root）。
6. **事件回来谁处理**：`readSseDataLines`（events.ts:134-183）→ `normalizeAgentEvent`（seq/usage 字符串→数字）→
   `acceptAgentEvent`（seq 去重；**缺口直接抛 `AgentSequenceGapError`**；`control.error` 抛 `AgentControlError`）→
   `useAgentStream` `dispatch({type:'event', event})` → `editor-agent-state.ts` 的 `applyEvent` 纯 reducer 生成
   `EditorAgentState`（steps/text/reasoning/toolCalls/subRuns/plan/todos/phase/pendingToolIds）。UI 只是这个 state 的投影。
7. **前端工具谁执行**：服务端发 `tool.requested` + `run.suspended{reason:'waiting_tools', pendingCallIds}` →
   state.phase=`waiting-tools` → `usePendingToolExecution` 的 effect（`use-pending-tools.ts:405-433`）→
   `executePendingTools`（:148-335）：候选 = `pendingToolIds ∪ tape 里 running 的调用`（`tool-batch.pendingCallIdCandidates`）→
   `client.getToolCall` 读服务端账本 → `decideToolExecution`（tool-ledger.ts:32-86）→ `store.saveToolStarted`（先写意图）→
   `client.startToolCall`（`.../started`）→ `executor.execute`（tool-executor.ts:245-398）→
   `client.completeToolCall`（`.../completed`）→ `store.saveToolResult` → `dispatch('tool-result')`。
8. **结果怎么回传（resume）**：`resumeWith(runId, {action:'tool_results', toolResults}, generation)`（`use-agent-stream.ts:113-255`）：
   先 abort 旧流（保证单消费者）→ `client.resume`（`POST /runs/{id}/resume`，body 带 `afterSeq`）——
   **这个 POST 的响应体就是后续 SSE 流**（client.ts:510-585）。等第一帧（30s 超时）→ dispatch → 后台继续消费到终态，
   流断则回落到 `streamEvents` 从游标续。
9. **终态**：`run.completed|failed|cancelled` → reducer 落 phase/usage → surface 在 phase 变化那次 render 里把 live turn
   快照进 `messages`，然后 `agent.reset()`（KernelConversation.tsx:355-399）；`store.clear()`。
10. **控制面**：`approvePlan` / `continueRun` → `resumeControl`（单飞，`use-editor-agent.ts:757-780`）→ 同样走 resume；
    `cancel`（:817-849）→ `client.cancelRun` + 本地伪 `run.cancelled`；`detach`（:860-887）只在安全边界交棒给另一个 surface。
11. **子 agent**：`sub.spawned` → `useSubRuns`（use-sub-runs.ts:100-127）→ `SubRunWorker.attach(subRunId)`（sub-run-worker.ts:172-191）
    → **客户端直接驱动子 run**：订阅子 run 自己的事件流（priority `child`）、用自己的 editor 绑执行子工具（`owner=childRunId`）、
    自己 `POST /runs/{child}/resume`（:293-341）。嵌套 `sub.spawned` 递归 attach（:359-364）。
12. **卡住兜底**：`use-pending-tools` 的 ack 看门狗（:460-573，3s→20s 退避，第 3 次强制执行 + 重发）+
    `use-editor-agent` 的 240s 无进展看门狗（:584-611）→ phase `suspended` + "重试"。

## 2. 模块职责表

行数为 `wc -l`。耦合列 = 依赖哪些**服务端**事件/字段/接口。

### 2.1 `packages/common/src/ai/agent/`

| 文件 | 行 | 一句话职责 | 与服务端 loop 的耦合 |
|---|---|---|---|
| client.ts | 874 | 唯一 HTTP/SSE 入口：create/attach/resume/cancel + 会话/记忆/表单/账本/团队 REST | **强**：`/runs` 全家族、`POST /resume` 响应即流、`RunView.lastSeq/assistantText/replayThroughSeq`、`pendingTools` |
| events.ts | 183 | SSE 帧解析 + seq 规整 + 连续性校验 + 60s 读空闲 | **强**：seq 单调连续（缺口致命）、Java long 字符串化、15s keepalive |
| types.ts | 454 | 线协议类型（RunView/AgentEvent/CreateRunInput/ResumePayload/会话/记忆） | **强**：`RunStatus` 含 `WAITING_TOOLS/SUSPENDED`，`suspendReason` 是服务端概念 |
| use-agent-stream.ts | 273 | 流的重连 + resume 往返 + 首次事件超时判定 | **强**：resume 是「命令 + 订阅」二合一；静默 resume 靠服务端事件日志兜底 |
| tool-executor.ts | 426 | 前端工具执行：按 owner 解析、写租约、callId 幂等、审批、死线 | 弱（仅 `conversationId` 用于 `load_skill` 记忆） |
| tool-ledger.ts | 86 | 纯决策表：execute / resume / uncertain | **中**：以服务端 `agent_tool_call` 为真相，本地 journal 只是缓存 |
| tool-batch.ts | 119 | 批次身份、ack 决策、退避、候选集合、editor 无关判定 | **中**：`decidePendingAck` 读 `view.status/pendingTools` |
| tool-approval.ts | 277 | 审批注册表：callId 幂等、5min 自动拒、按 scope 取消、fail-closed | 弱（决策会 `POST` 回服务端，但注册表本身纯内存） |
| tool-name-recovery.ts | 327 | 模型编造工具名时给出最近邻建议 | 无 |
| form-requests.ts | 1242 | 动态表单注册表 + 校验 + wait 预算 + 待投递队列 | **中**：服务端有 `agent_form_request` 收件箱但**未接线**（仍以内存为准，见 AGENT_STATE_PERSISTENCE §13） |
| resume-timeout.ts | 50 | 「静默 resume = 已应用 or 被丢弃」判定 | **强**：读 `WAITING_TOOLS/SUSPENDED` |
| retry-policy.ts | 21 | 不可重试错误判定（4xx / 非 RUN_BUSY 的 control error） | 弱（`RUN_BUSY` 是服务端错误码） |
| stream-budget.ts | 316 | 长连接名额（4/1，root 优先，FIFO，可超时放行） | **强**：存在理由是浏览器对同源 HTTP 连接数的限制 + 服务端可 `afterSeq` 重放 |
| sub-run-worker.ts | 560 | 子 run 驱动器：流 + 执行 + resume + park 看门狗 | **强**：子 run 在服务端、`view.lastSeq >= suspendSeq` 的新鲜度假设、budget 自动 continue |
| use-sub-runs.ts | 139 | 子 run 的挂载/释放 + 私有文档 merge 上报 | 中（子 run 生命周期在服务端） |
| use-pending-tools.ts | 616 | 前端工具批执行 + journal + 重投 + 看门狗 | **强**：`WAITING_TOOLS/SUSPENDED`、服务端账本、resume 幂等 |
| background-tasks.ts | 793 | 长任务注册表：start/wait/cancel/待投递/产物 | **中**：`background:true` 立刻返回句柄，服务端在 WAITING_TOOLS 里等 600s |
| use-background-tasks.ts | 39 | 任务板订阅 hook | 无 |
| use-background-task-notifications.ts | 94 | 空闲时把完成通知变成新一轮 | 弱（依赖「run 空闲」= 服务端 run 终态） |
| use-form-requests.ts | 52 | 表单订阅 hook | 无 |
| use-form-request-notifications.ts | 96 | 同上，表单版 | 弱 |
| document-merge.ts | 191 | 私有文档块级三方合并（纯函数） | 无 |
| document-write-lock.ts | 127 | 按 pageId 的 FIFO 写租约（120s 获取超时） | 无 |
| editor-agent-state.ts | 798 | **纯 reducer**：AgentEvent → UI state | **强**：`step-${seq}` 用服务端 seq 做 step 身份；assume 服务端不会补发 `tool.completed` |
| use-editor-agent.ts | 1011 | run 生命周期编排（start/attach/steer/cancel/detach/reset）+ 审批通道 + 看门狗 | **强**：`getThread/listActiveRuns/getRun`、`RunView.status/lastSeq`、`POST /sessions` 语义 |
| custom-agents.ts | 628 | 自定义 Agent 配置 + 能力白名单过滤（`filterCatalogForCustomAgent`） | 无（纯配置/纯函数 + 本地插件配置） |
| team.ts | 104 | 常驻团队线协议类型 | **强**：纯服务端领域（team/connector/timeline） |
| runtime-state.ts | 109 | 服务端运行时状态镜像（tool-call/active-run/form view） | **强**：全是服务端表/接口的投影 |
| persistence.ts | 130 | 崩溃恢复契约（RunStore/TabLock）+ 内存兜底 | 弱（内容为「run 句柄 + 工具结果」） |
| transport.ts | 41 | fetch 注入缝（鉴权由宿主提供） | 无 |
| index.ts | 255 | 公共导出面 | — |

### 2.2 `packages/core` + `packages/common/ai/kernel` + `plugin-agent` + UI

| 文件 | 行 | 一句话职责 | 与服务端 loop 的耦合 |
|---|---|---|---|
| core/ai/agent/runtime.ts | 46 | 注册 transport（网关 base + authorizedFetch）、持久化实现、流预算 | 弱（`AGENT_API_BASE`） |
| core/ai/agent/browser-persistence.ts | 362 | localStorage RunStore（7d TTL、quota 降级）+ RunLock（Web Locks / heartbeat） | 弱（假设「run 在服务端存活」所以本地只是缓存） |
| kernel/use-workspace-agent.ts | 299 | 工作台 surface：catalog→tools/skills/deferred，`send()`，成长式能力 | **中**：`buildAgentRunInputs` 产出的东西全部**发给服务端**，prompt 由服务端组装 |
| kernel/use-workspace-document.ts | 383 | 按需获取页面隐藏编辑器，绑定 `SessionPageBinding` | 无（但是「工具能在客户端跑」的前提） |
| kernel/agent-pane.tsx | 214 | 工作目标（artifact/pane）状态与 opener 注册 | 无 |
| kernel/filter-catalog.ts | 117 | 按 scope/文档可用性过滤 catalog | 无 |
| kernel/surface-skills.ts | 63 | surface 自己的 framing skill | 无 |
| kernel/agent-artifacts.ts | 64 | 产物架推导（transcript ⊕ 后台任务） | 无 |
| plugin-agent/types.ts | 320 | 插件贡献契约（tool/skill/context/renderer/artifact） | 无 |
| plugin-agent/adapter.ts | 118 | 旧 editorExtension 工具提升（deprecated 桥） | 无 |
| plugin-agent/registry.ts | 58 | core 实现表（插件只声明 `include`） | 无 |
| plugin-agent/live-editor.ts | 121 | 调用时解析「当前活着的编辑器」 | 无 |
| capabilities/catalog-to-run-input.ts | 498 | catalog → `tools/skills/deferredTools`（渐进发现 + 工具上限） | **中**：产物直接进 `CreateRunInput`，等于把「prompt 的一半」交给服务端 |
| plugin-ai/ai/home/KernelConversation.tsx | 696 | `/ai` 单会话 UI（不调 createRun，只调 `useWorkspaceAgent`） | **中**：transcript 从服务端拉（`useSessionTranscript`），run 状态来自 SDK state |
| plugin-ai/ai/menu/ChatConversation.tsx | 1703 | dock 单会话 UI（直接 `useEditorAgent`） | 同上 |
| plugin-ai/ai/menu/use-session-transcript.ts | 144 | transcript 加载（引擎权威 + 本地一次性导入） | **强**：`agent_chat_session.messages_json` 是真相 |
| core/ai/system-agent/AIAssistantPanel.tsx | 769 | 编辑器浮动助手（第三个 surface） | 同上 |

## 3. 事件消费契约

`AgentEvent` 全集（types.ts:412-439），以及客户端在每个事件上做的**本地状态**：

| type | payload | 客户端落点（file:line） |
|---|---|---|
| `run.created` | runId, conversationId, model?, mode? | state.runId, phase=streaming（editor-agent-state.ts:577-578） |
| `step.started` | step | steps[] 新增 `step-${seq}`、activeStepId、step（:579-592） |
| `text.delta` | content | state.text 累加 + 当前 step.text，answerStepId=当前 step（:593-604） |
| `reasoning.delta` | content | state.reasoning + step.reasoning（:605-615） |
| `tool.requested` | callId, tool, args(JSON string), subRunId? | toolCalls[] running（args 由 `parseToolArgs` 解析），挂到当前 stepId（:616-636） |
| `tool.completed` | callId, tool, ok, result?, error?, durationMs?, subRunId? | toolCalls 状态/结果 + **pendingToolIds 移除该 callId**（:637-674）→ 这是「服务端确认已收到工具结果」的唯一信号 |
| `sub.spawned` | callId, subRunId, task?, agentName?, description? | subRuns[] 新增（:675-693）+ `SubRunWorker.attach` |
| `sub.completed` | callId, subRunId, ok, result? | subRuns 状态/usage/answerStepId（:694-711） |
| `sub.failed` | callId, subRunId, error? | subRuns failed + 该子 run 的 running 调用收尾（:712-724） |
| `plan.proposed` | callId, plan(string/JSON) | plan{callId,text}、phase=waiting-approval、suspendReason=plan_approval（:725-731） |
| `todo.updated` | items[]（整表快照） | todos（:732-735）；UI 另由服务端 `agent_session_task` 做跨会话索引 |
| `user.message` | content, pending? | **没有被 reducer 消费**（`applyEvent` 无此 case）→ UI 用自己的气泡；客户端 loop 需要自己定语义 |
| `run.suspended` | reason: waiting_tools\|plan_approval\|budget\|children, pendingCallIds? | waiting_tools → phase=waiting-tools + pendingToolIds；budget → phase=suspended；**children/plan_approval 不改 phase**（:736-750） |
| `run.completed` | finishReason?, usage? | phase=completed、finishReason、usage（含 cachedPromptTokens → `cacheHitRate`）（:751-758） |
| `run.failed` | code?, error? | phase=failed + **所有 running 调用/子 run 收尾**（:759-771） |
| `run.cancelled` | — | phase=cancelled + 全部收尾（:772-783） |
| `control.error` | code, error?（seq=0） | 不进 reducer：`acceptAgentEvent` 抛 `AgentControlError`（events.ts:81-83）；`seq:0 + run.failed` 也按控制错误处理（:86-88） |

**本地状态归属小结**

| 本地状态 | 来源 | 谁维护 |
|---|---|---|
| tool ledger（UI tape） | `tool.requested` + `tool.completed` | `editor-agent-state.ts` |
| pending tools | `run.suspended.pendingCallIds` **∪** tape 里 `running` 的本 run 调用 | `tool-batch.pendingCallIdCandidates` + use-pending-tools |
| form | 工具 `requestUserForm` 直接写 `formRequests` 单例 | `form-requests.ts`（**不走事件流**） |
| approval | 工具执行时 `requestApproval` → `toolApprovals` 单例 + `dispatch('tool-approval-requested')` | `tool-approval.ts` + use-editor-agent:336-373（**不走事件流**） |
| todos | `todo.updated` | reducer + 服务端 `agent_session_task` |
| transcript | 服务端 `agent_chat_session`（本地只是缓存/迁移源） | `use-session-transcript.ts` |

> ⚠️ 关键：**事件流不是事实全集**。审批（`POST .../approval-request|approval-decision`）、
> 表单（`POST /forms`）、后台任务（进程内注册表）、会话任务（`GET /session-tasks`）、
> 记忆/画像都走独立 REST 或纯内存。客户端 loop 若要有单一账本，必须把这些并进同一序列。

## 4. 客户端工具执行链（tool-executor）

**签名**：`execute(callId, toolName, args, owner?) → Promise<{ok, result?, error?}>`
（`tool-executor.ts:245-263`；`owner` = 子 run id）。

**选项即能力面**（:108-207）：`resolveTools(owner,{mutating,requiresEditor,toolName})`、`needsEditor`、
`isReadOnlyTool`、`canMutate`（只读 surface 一票否决）、`executionTimeoutMs`、`resolveDocumentId`、
`onExecution`（UI 回调）、`getSessionBinding`、`isToolAvailable`、`getAllowedSkills`、`isToolAllowed`、
`conversationId`、`requestApproval`。

| 维度 | 行为 |
|---|---|
| 权限 | ①`canMutate()` false → 直接拒（只读页面/只读协作邀请，:301-309）；②`isToolAllowed` 拒绝自定义 agent 白名单外的工具（:324-331）；③名字归一（`resolveToolName`）+ 未知工具给最近邻建议（:322,336）；④审批 `requestApproval` **fail-closed**：无通道/抛异常 → denied（:405-420）；`level:'block'` 立刻拒、不弹卡（tool-approval.ts:106-113） |
| 审批 | `ToolApprovalRegistry`：callId 幂等（同一 promise）、5min 自动拒、`cancelScope(conversationId)`、决议缓存 256 条、`onDecision` 回写服务端 |
| 超时 | 读工具 90s / 写工具 180s（`raceToolDeadline`，不可取消；超时文案明确「不要用相同参数反复重试」，:87-106）；8s 慢告警、≥2s 慢日志 |
| 并发 | ①callId 幂等：`cache` + `inFlight` 两个 Map，重放不重复副作用（:251-262）；②**按文档 FIFO 写租约** `withDocumentWrite(pageId)`（120s 获取超时，document-write-lock.ts:26,102-117）；③子 agent 并行度 4（sub-run-worker.ts:51,508-549） |
| 失败恢复 | 不抛异常，返回 `{ok:false,error}`；结果强制 JSON 化（`ensureSerializableToolResult`，循环引用→工具错误）；图片 base64 对 UI 打码（`redactAgentImagesForDisplay`） |
| ledger 语义 | 服务端 `agent_tool_call`（started/completed/uncertain/awaiting_approval/…）+ 本地 `SavedToolResult{status:'started'\|'completed'}`。`decideToolExecution`：completed→重投结果；started/uncertain→只有 readOnly 才自动重试，否则 `TOOL_EXECUTION_UNCERTAIN`；`resultTruncated`→uncertain（tool-ledger.ts:32-86）。**副作用前先 `saveToolStarted`**（use-pending-tools.ts:241-246） |

**可直接给客户端 loop 复用**：`execute` 全链路（含租约/幂等/审批/死线/序列化）。
需要替换的只有三处外部依赖：`getToolCall`（服务端账本 → 本地 journal）、`startToolCall/completeToolCall`（→ 本地事件）、
`markToolCallUncertain`（→ 本地状态机）。

## 5. 本地持久化 / 租约 / 预算 / 超时

| 能力 | 实现 | 关键数字 / 边界 |
|---|---|---|
| `AgentRunStore` | 契约 persistence.ts:31-41；实现 core/browser-persistence.ts（localStorage） | key `agentcore:run:<conv>` / `agentcore:tool-results:<run>`；**TTL 7 天**（:73）；quota 失败 → 丢别的 run + 写 `resultOmitted` 紧凑标记（:126-180） |
| `AgentTabLock` | persistence.ts:44-48；实现 RunLock | Web Locks `ifAvailable` 优先；fallback localStorage heartbeat **2s / stale 6s**（:231-232）；`claimEpoch` **仅进程内**，跨 tab 只比 `tabId+timestamp` → **不是 fencing token** |
| stream budget | stream-budget.ts | `maxConcurrentStreams=4`、`reservedForRootStreams=1`（:54-57）；root 优先 FIFO；resume 用 `acquireAgentStreamSlotWithTimeout` 5s，超时**无预算也发**（:244-298） |
| resume-timeout | resume-timeout.ts:40-50 | 服务端仍 parked 且仍列出这些 callId → 视为「未应用」→ 重试；否则「已应用」→ 跟随事件流 |
| 客户端超时栈 | — | 读空闲 60s（events.ts:107）、resume 30s 首帧（use-agent-stream.ts:21）、resume 头 30s（client.ts:74）、请求 15s（client.ts:75）、重连 5 次/8s 上限（client.ts:71-73）、attach 重试 5 次/10s（use-editor-agent.ts:55,617-632）、无进展 240s（:584）、工具死线 90s/180s、写租约 120s、审批 5min、表单 wait 300s(max 600s)、后台 wait 60s(max 80s) |
| 服务端超时（**客户端在替它收拾**） | 注释 | 工具结果 600s（tool-batch.ts:25、background-tasks.ts:8）；客户端 detach 180s → `SUSPENDED/client_detached`（client.ts:83） |

**browser-persistence 的边界**：它只负责「run 句柄 + 每次调用的工具结果」，**不存** transcript、partial text、plan、todos、
审批、表单、后台任务。而服务端存了 run/checkpoint/事件/会话任务/账本/表单（AGENT_STATE_PERSISTENCE §1.1）。
loop 搬走后，这个存储层必须从「缓存」升级成「唯一真相」。

## 6. 复用 / 改接口 / 新写

### A. 可直接复用（12 个文件，无需改）

`editor-agent-state.ts`、`tool-executor.ts`、`tool-ledger.ts`、`document-write-lock.ts`、`document-merge.ts`、
`tool-name-recovery.ts`、`tool-approval.ts`、`form-requests.ts`、`background-tasks.ts`、`custom-agents.ts`、
`persistence.ts`（契约 + 内存实现）、`transport.ts`（改成「模型网关 transport」也可用）。
外加纯 UI/装配层：`kernel/*`（7 个）、`plugin-agent/*`（5 个）、`capabilities/catalog-to-run-input.ts`、
`use-background-tasks.ts`、`use-form-requests.ts`、两个 notification hook。

### B. 必须改接口（9 个）

| 文件 | 改什么 |
|---|---|
| `client.ts` | 保留类形状（hook 依赖它），把 `/runs` 家族换成 LocalRunManager：`createRun` 本地建 run 并**自己跑第一步**；`streamEvents` 变本地事件订阅；`resume` 变 `submitToolResults`；`getRun` 返回本地 `RunView` |
| `types.ts` | `RunStatus` 去掉 `WAITING_TOOLS/SUSPENDED`（或改成本地 `AWAITING_MODEL/AWAITING_USER/PAUSED_*`）；`suspendReason` 扩为本地暂停原因；`CreateRunInput` 增加 `messages 全量 / system / tools 已含 schema` |
| `use-agent-stream.ts` | 不再有 SSE 重连；`resumeWith` → 把结果注入 loop；`RESUME_*` 常量语义重定义（模型调用的首 token 超时） |
| `use-pending-tools.ts` | 去掉服务端 ack 看门狗（没有 WAITING_TOOLS），保留 journal + 幂等 + 重投；`attachReplayThroughRef` 水位删除 |
| `use-editor-agent.ts` | `attach` 从「getThread/listActiveRuns 找 run」变成「读本地 run 快照」；`detach` 交棒语义变为「本地领导权交棒」；240s 看门狗拆成「模型调用超时」+「工具超时」 |
| `sub-run-worker.ts`(+`use-sub-runs.ts`) | 子 run 不再是远端 run：子 loop 在同进程，`drive/consumeOnce/servePending/parkWait` 大半删除，只保留并发限流 + 私有文档 merge |
| `stream-budget.ts` | 语义从「HTTP 长连接名额」变成「并发模型调用名额」（数值可保留） |
| `persistence.ts` + `browser-persistence.ts` | 存的东西从「句柄」变成「整份 loop 状态」：messages、partial text、step/seq、plan、todos、pending calls、模型参数、暂停原因；TTL 语义改为「服务端 run 状态决定」 |
| `runtime-state.ts` | `AgentToolCallView` 变成纯本地（或保留为可选镜像） |

### C. 必须新写（8 个，另 2 个可选）

1. **AgentLoop**：`turn = buildContext → callModel → (tool_calls? → execute → append → 继续 : 终态)`，含 maxSteps、终止判定、取消。
2. **LLM 客户端**：provider 适配、流式 delta 聚合、`tool_calls` 分片拼装、usage/缓存计账、429/5xx 退避、首 token 超时、token 预算。
3. **Prompt 组装器**：system 前缀（身份 + 技能片段 + 能力索引 + 【已观测事实】）、`contextNote` 追加在可缓存前缀之后、压缩（compaction）与 id 保留。
4. **本地事件日志**：自己的单调 `seq` 分配、fanout、回放（`afterSeq`）、持久化（替代 `agent_run_event`，2000 条上限）。
5. **本地 run 视图/快照**：`RunView` + partial `assistantText` + step 表 + 暂停原因（替代 `agent_run_checkpoint`）。
6. **工具结果注入**：resume 的本地等价——把 `tool_results` 塞回 loop 的下一 turn（原来由服务端 `POST /resume` 完成）。
7. **goal / team 调度**：`GoalDispatcher`/`TeamDispatcher`/cron/event 触发（现在纯服务端；P0 明确「不支持客户端工具」，反向搬要走另一套设计）。
8. **多标签页 run 领导权**：带 fencing token 的租约（现有 RunLock 不够，见 §7-5）+ 崩溃后孤儿 run 收敛。
9.（可选）**Grounding 平面**：Observation / 【已观测事实】/ GroundingGuard —— 现在全在服务端（AGENT_GROUNDING），客户端 loop 会丢掉。
10.（可选）**transcript 所有权**：若不再依赖 `agent_chat_session`，需要本地消息存储 + 同步/导入导出。

## 7. 隐含假设清单（「假设服务端会…」）

按危害从高到低。file:line 均为可核对位置。

**7.1 事件流是权威且可重放**
1. `events.ts:89-96` — 每个事件有**全局单调、连续**的 `seq`；缺口直接抛错（正确性依赖服务端不留洞）。
2. `events.ts:51` — `seq`/usage 以 JSON **字符串**到达（Java long 序列化），只在 parse 边界归一化。
3. `events.ts:86-88` — `seq:0 + run.failed` = 旧版控制错误（服务端历史形状兼容）。
4. `events.ts:100-107` — 服务端每 ~15s 发 keepalive；客户端 60s 读空闲即认定链路死。
5. `client.ts:471-485` — 「没有终态事件的断流 ≠ run 结束」，一律重连（因为服务端能 `afterSeq` 重放）。
6. `client.ts:496-507` — 只有**真正前进**才重置重连计数；gap-close 必须继续算失败（服务端「durable gap close」语义）。
7. `use-agent-stream.ts:164-187` — 静默 resume 是良性的：run 自己的事件日志会把没收到的东西补回来。
8. `client.ts:510-585` — **`POST /resume` 的响应体就是续流**；resume 既是命令又是订阅。
9. `client.ts:74,541` — 服务端 30s 内必定吐出响应头。
10. `sub-run-worker.ts:432-445` — 只在 `view.lastSeq >= suspendSeq` 时信任 run view（因为服务端**先发 suspend，后发布 state**）。

**7.2 run 一定在服务端活着**
11. `client.ts:82-83` — 客户端不投结果时，服务端会在 180s 后把 run 打成 `SUSPENDED/client_detached`，下次 attach 可续。
12. `client.ts:303-309` + `use-editor-agent.ts:644-656` — 唯一找孤儿 run 的办法是 `thread.activeRunId` 或 `GET /runs?conversationId=`。
13. `use-editor-agent.ts:684-703` — 终态 run 靠「从 0 重放整条事件日志」重建 UI（事件日志就是 UI 的持久化）。
14. `use-editor-agent.ts:722-742` — `RUNNING + lastSeq>0` 时直接用 `view.assistantText` 补文本、从 `lastSeq` 续（**partial text 存在服务端**）。
15. `use-editor-agent.ts:701,844-846,906-908` — 「终态才清本地句柄/工具结果」；detach 的前提是「backend run keeps going」（:207）。
16. `use-editor-agent.ts:55,617-632` — attach 失败重试 5 次，因为 run 还在服务端等它。
17. `persistence.ts:12-19` + `browser-persistence.ts:49-57` — 本地句柄只是**缓存**（注释明写「Server state is authoritative now」）。

**7.3 「在等工具」是服务端状态**
18. `use-pending-tools.ts:484` — `parked = status ∈ {WAITING_TOOLS, SUSPENDED}`。
19. `tool-batch.ts:88-101` — `decidePendingAck` 完全建立在 `view.status` + `view.pendingTools` 上。
20. `resume-timeout.ts:26,40-50` — 「静默 resume」的解释依赖 `WAITING_TOOLS/SUSPENDED`。
21. `sub-run-worker.ts:449-456` — 「WAITING_TOOLS 但列表为空」被视为矛盾状态，持续重查。
22. `use-pending-tools.ts:443-458,559-566` — 服务端**可能 200 接受却丢弃 payload**（pause/state 竞争）→ 需要重投 + 看门狗。
23. `editor-agent-state.ts:431-444` — 服务端**不会**为它停止等待的调用补发 `tool.completed`（所以客户端要自己收尾）。
24. `tool-batch.ts:21-30` — 客户端退避窗口（≈21s）是相对**服务端 600s 工具超时**设计的。

**7.4 语义/身份由服务端赋予**
25. `editor-agent-state.ts:580,543` — step 身份 = `step-${event.seq}`；seq 一变，step 表/answer 选择全失效。
26. `use-editor-agent.ts:472-478` — 「system prompt 是后端的，这里一行 prompt 都不提供」。
27. `catalog-to-run-input.ts:1-40` — tools/skills/片段**发给服务端**由它拼 prompt、注入技能索引、执行压缩。
28. `client.ts:104-136` — 消息原样转发给 provider（`role` 为空会 400），客户端不组装 provider 协议。
29. `tool-ledger.ts:5-11` — 「durable `agent_tool_call` 行是服务端真相，本地 journal 只是快 cache」。
30. `use-pending-tools.ts:203-210,249-258` — 服务端账本读写失败只降级为 warn（可离线），但语义仍以它为准。
31. `runtime-state.ts:1-6` — 这一整个文件的类型都是服务端表（V48）的镜像。

**7.5 不该由客户端承担的职责（会丢）**
32. `form-requests.ts:1185-1215` — 表单只在「有 surface 挂载并注册 host」时才工作；`AGENT_STATE_PERSISTENCE.md:465` 明确服务端收件箱**尚未接线**。
33. `background-tasks.ts:1-20` + `AGENT_BACKGROUND_TASKS.md:111-113` — 注册表在内存，刷新即空；长任务靠服务端 park 住 run 600s。
34. `use-editor-agent.ts:757-780` — 审批/预算的 resume 单飞且**不自动重试**（服务端可能已排队）。
35. `use-editor-agent.ts:336-372` — 审批请求/决议要 `POST` 回服务端（`decideToolApproval`），即审批的持久真相在服务端。
36. `sub-run-worker.ts:379-382` — 子 run 的 `budget` 挂起由客户端自动 `{action:'continue'}`（预算策略在服务端）。
37. `team.ts` 全文件 + `client.ts:195-275` — team/goal 完全是服务端领域（dispatcher、cron、event ingest、token）。
38. `use-session-transcript.ts:48-50` + `types.ts:232-235` — 「引擎拥有 transcript；客户端副本只是迁移源/缓存」。
39. `use-editor-agent.ts:466-468,658` — 用药错误**消息文本**匹配（`includes('会话不存在')`）来判定业务状态。
40. `stream-budget.ts:1-17` — 名额存在的理由是「服务端事件可重放，所以排队不丢东西」；loop 搬走后这条前提消失。

**7.6 租约与并发**
41. `browser-persistence.ts:230-307` — RunLock 是 `ifAvailable` 协作锁 + 2s 心跳 / 6s 过期；**没有 fencing token**，被冻结的 tab 恢复后会认为自己仍持有；`claimEpoch` 只在本进程内有效。
42. `document-write-lock.ts:19-23` — 明确写「锁只在一个 JS 上下文内；跨 tab 需要 Web Locks，out of scope」。
43. `use-editor-agent.ts:443-452` — 抢不到锁就直接失败（"另一个窗口/标签页/面板"），依赖「服务端 run 是唯一执行者」。

## 8. UI 影响

**聊天 UI 现在依赖的 `RunView` 字段**（create/attach 路径）：

| 字段 | 用在哪 |
|---|---|
| `status` | attach 分流（终态直接重放 / RUNNING 用水位 / 其余从 0）、能否 steer（use-editor-agent.ts:684-742）、`decidePendingAck`、`resumeTimeoutMeansApplied` |
| `lastSeq` | attach 水位、`attachReplayThroughRef`、pending 工具的「先回放再执行」门（use-pending-tools.ts:426） |
| `replayThroughSeq` | 挂起 run 的重放上界（use-editor-agent.ts:733） |
| `assistantText` | RUNNING 重连时直接补全已生成文本（:728） |
| `pendingTools[].{callId,tool,argsJson,subRunId}` | 恢复丢失的 `tool.requested` / 漏记的 suspend（use-pending-tools.ts:175-184,490-510；sub-run-worker.ts:488-493） |
| `runId/conversationId/model/mode` | 气泡归属、模型标签 |
| `promptTokens/completionTokens/cachedPromptTokens` | `TurnUsageMeta` / AIAssistantPanel 的用量与缓存命中率 |
| `suspendReason` | budget 卡片 / plan 卡片（KernelConversation.tsx:546-566） |
| `errorCode/errorMessage` | 失败提示 |

**SDK state（UI 真正的输入）**：`phase / text / reasoning / steps / activeStepId / answerStepId / toolCalls
（含 approval）/ subRuns（含 steps/merge）/ plan / todos / pendingToolIds / suspendReason / error / finishReason / usage`。
`KernelConversation` 另有：`ACTIVE_PHASES`（:50-52）、tab 状态（running/attention/failed/done）、产物架（从 transcript 派生）。

**run 在本地创建后，UI 需要的新状态**

1. **本地 run 身份**：`runId` 由本地生成 → 需要 `host: 'client' | 'server'` 标记（气泡/会话列表上区分「本机跑的」），以及「同步到服务端」状态。
2. **loop 阶段扩维**：`calling-model` / `awaiting-user`（本地 park 在审批/表单，而不是服务端 WAITING_TOOLS）/ `paused`（下列原因）。
3. **结构化暂停原因**（现在只有 `plan_approval|budget|children|transport`）：
   `auth_required`（没 key/过期）、`rate_limited`（带 retryAfter 倒计时）、`network_offline`、`context_overflow`（需要压缩/新会话）、
   `token_budget`、`tool_uncertain`（unsafe+started，需要「是否重试」出口）、`tab_handoff`（另一个标签页在跑）。
4. **重试/重连按钮语义拆分**：现在只有 `retryConnection`（重连 SSE）。本地需要：重试**模型调用**（带退避倒计时）、
   重新**选模型/降级**、重试**工具**（区分 readOnly 自动 / unsafe 需确认）。
5. **本地持久化可见性**：草稿/待发队列（outbox）、"上次运行中断"恢复卡、transcript 是本地还是服务端（离线只读）。
6. **领导权 UI**：`surface owner` 之外再加「哪个标签页持有 run 租约」→ 否则两个 tab 会同时显示"运行中"。
7. **成本可见性**：本地 loop 自己算 token，需要每轮成本/累计预算条（服务端现在代算）。
8. **错误归因**：provider 错误（4xx/429/超时）vs 工具错误 vs loop 错误，要分开呈现（现在统一 `state.error` + 「不可用」文案）。
9. 可删的 UI：`waiting-tools` 阶段（本地工具没有"等服务端"这一拍）、`runningInDock` 的「等待工具/审批」措辞（改为「本机占用」）。

## 9. 一句话结论

**能搬的是「执行面」，不能搬的是「事实面」。** 现有 SDK 把「事件 → UI 状态 → 工具执行 → 审批/账本/租约」
做得很完整，几乎可以整段复用；但 run 的**真相**（prompt、seq、checkpoint、partial text、审批/表单/后台任务/团队）
分散在服务端 6 个不同的 REST/表里，而客户端只用一条 SSE 把它们串起来。客户端跑 loop 的工作量不在循环本身，
而在于**把这 6 条通道合并成一条本地事件序列**，并给出一个能 fenced 的单写者租约。