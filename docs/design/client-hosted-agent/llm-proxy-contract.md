# 无状态后端 LLM 流式代理 —— 契约挖掘笔记

> **已废弃（2026-12，本地优先改造）**：桌面端模型调用已改为客户端直连厂商
> （`packages/core/src/ai/host/local-llm-transport.ts`），`/llm/stream` HTTP 端点及
> 其桥接已删除。服务端 `ThreadSummarizer`、`ProfileExtractor` 已删除；桌面端会话摘要与
> 画像抽取改由本地 LLM 完成。本文仅作为历史设计记录保留。

> 只读研究笔记（未修改任何源码）。仓库：`/Users/leong/Desktop/knowledge/Kotion`。
> 目标：agent loop 搬到浏览器/桌面客户端后，后端只保留**无状态 LLM 流式代理**（不跑循环、不存 run 状态）。
> 本文所有结论附 `file:line`；「未确认」= 代码里没有直接证据。

路径简写：

- `A` = `backend/knowledgecloud/knowledge-service/knowledge-agent-skills/src/main/java/com/knowledge/agent`
- `L` = `A/core/loop/AgentLoop.java`
- `G` = `A/core/llm/LlmGateway.java`
- `CM` = `A/core/context/ContextManager.java`
- `P` = `A/core/config/AgentCoreProperties.java`
- `C` = `A/llm/OpenAiCompatibleClient.java`
- `F` = `A/llm/LlmClientFactory.java`
- `EC` = `A/core/web/EditorAgentController.java`
- 客户端：`packages/common/src/ai/agent/`、`packages/common/src/ai/host/protocol.ts`

---

## 0. 结论先行（12 条）

1. **现在只有一条 LLM 出口**：`LlmGateway`（`G:28-51` 类注释自述「唯一调用入口」）。它已经是**同步阻塞 + 内部重试 + 内部续写 + 内部并发闸门**的门面，把「一次推理」包装成 `LlmResult`。搬到客户端时，它必须被**拆成两半**：跨请求语义（续写/步进）归客户端，单请求语义（鉴权/闸门/计量/超时）归代理。
2. **provider 侧是纯 OpenAI 兼容 chat-completions**（`C:181-380`），请求体只有 `model / stream / temperature / max_tokens / messages / tools / tool_choice` + 每模型 `extra` 白名单。没有任何厂商专有字段（`reasoning_content` 走的是 DeepSeek 扩展，但只在**响应**和**历史回传**里）。
3. **provider 流是 SSE**，每帧 `data: {choices:[{delta}]}`，结尾 `[DONE]`（`C:139`）。内部被归一成 5 种 `StreamChunk`：`content / reasoning_content / tool_call / done / usage`（`StreamChunk.java:19`）。
4. **对客户端的流是另一种东西**：`{seq,type,...}` 的 run 事件 SSE（`RunStreamer`），不是 provider 格式。**不要把两者混为一种契约**——代理层复用的是 provider 格式，不是 run 事件格式。
5. **续写（continuation nudge）今天是代理层的职责，且它依赖"客户端已渲染"这一事实**（`G:62-73` 的 prompt 文案明写「已流式给客户端」）。这是最能说明「为什么续写必须搬到客户端」的一条证据：无状态代理**没有** transcript，也不知道自己上次流到哪。
6. **半截 tool_call 不可续写**（`G:150-155`：`canResume` 要求 `!anyToolCall`）。客户端 loop 必须显式得到「这次断在工具调用里」的信号，否则会拼出半个 JSON。
7. **并发闸门是进程级 `Semaphore`**（`LlmConcurrencyGate`：全局 12 + 可选的每 provider 上限，公平信号量，200ms 分片轮询取消）。多实例部署时实际上限是 `实例数 × 12`——代理层需要 Redis 级闸门，或者明确接受这个倍数。
8. **计费是"读时聚合"而不是"写时扣减"**：`agent_run.prompt_tokens/completion_tokens/cached_prompt_tokens` 累计值 → 月度 `Σ × agent_model_price / 1000` 向上取整（`CreditUsageService.java:32-58`）。没有流水表、没有预扣、没有幂等键。两个隐藏口径：**按请求的 model id（alias）分组**计价，且 **`parent_run_id IS NULL` → 子 agent 的 token 不计积分**（`AgentRunMapper.java:62-70`）。
9. **失败那一步的 token 不计费**：usage 累加发生在 `streamInfer` **成功返回之后**（`L:722-733`）；抛异常/取消时该 step 的 token 不进 checkpoint，重试的多次尝试也不计。这是现状事实，也是搬到客户端后**必须显式决定**的口径。
10. **模型目录字段严重不足**：`/api/v1/models` 只发 `{id, object, owned_by, provider, supportsVision}`（`ModelController.java:40-49`），没有 `contextLength`、没有 tool 能力、没有价格、没有默认模型的**真实 id**（前端的 `DEFAULT_MODEL='deepseek-chat'` 与部署的 `default-model: deepseek-v4-flash` 已经不一致）。代理契约必须补齐。
11. **没有多租户 provider 路由，也没有 BYOK**：provider 是部署级配置（Nacos/env），`tenantId/userId` 只进配额与归属（`RunQuota.java`）。BYOK 是新增能力，不是迁移。
12. **P0 契约已经落地，不用重新设计**：`packages/common/src/ai/host/llm.ts`（`LlmStreamRequest` / `LlmStreamEvent` / `LlmProxyError` / `AgentLlmClient`）+ `host/protocol.ts:302` 的路径 `POST /llm/stream`（相对 agent base = `/api/knowledge-agent/api/agent/v1/llm/stream`）+ `host/tool-call-accumulator.ts`（Java 类的逐行为移植）。决策来源是 `docs/AGENT_CLIENT_HOSTED.md` §4.7。
    **但这份契约只到 TS 类型层，Java 侧实现所需的关键细节缺 10 条（G0–G9，见 §7.2/§7.3）**，其中 5 条会直接导致 400 / 计费归零 / 连接泄漏。本文 §7 的定位是：**把已定契约落到服务端实现的缺口清单**，而不是另提一套 schema。

---

## 1. 现有模型调用链

### 1.1 一条消息的路径

```
模型选择器（ModelSelector，目录来自 /api/v1/models）
   ↓ publish/持久化 model id（'' = 后端默认）
[客户端] POST {base}/runs            base = /api/knowledge-agent/api/agent/v1
   ↓                                   (packages/core/src/ai/agent/runtime.ts:24)
[网关] 去掉 /api/knowledge-agent 前缀 → 转发 knowledge-agent-skills
   ↓
EC:102-211  create(CreateRunRequest)  → CreateRunCommand（补 userId/tenantId/token）
   ↓
DefaultRunSupervisor.create()          → 抢租约、配额、落 agent_run、起 loop 线程
   ↓
L:677-708  每步：assemble(messages) → buildToolsJson → LlmInferRequest
   ↓
G:111      streamInfer(request, sink, cancelled)
   ↓
F:135      getClientForModel(model)   → OpenAiCompatibleClient（按 provider 缓存）
   ↓
C:132-148  POST {base-url}{chat-path}  (Authorization: Bearer <provider key>)
   ↓        text/event-stream
C:462-535  parseStreamChunk → Flux<StreamChunk>
   ↓
G:252-301  阻塞迭代 → sink.onText/onReasoning → L 发 text.delta / reasoning.delta
              → ToolCallAccumulator 攒 tool_calls → LlmResult
```

**没有第二条路径**：除 `LlmGateway.infer()`（非流式，见 §1.4）外，所有模型调用都经过 `streamInfer`。

### 1.2 请求体形状（三层，别混）

| 层 | 类型 | 谁填 | 关键字段 |
|---|---|---|---|
| HTTP API | `CreateRunRequest`（`core/web/dto/CreateRunRequest.java`） | 客户端 | `conversationId, model, mode, messages, tools, deferredTools, skills, temperature, maxTokens, instruction, contextNote, noTools, spaceId, pageId` |
| 引擎 | `Checkpoint`（`core/checkpoint/Checkpoint.java`） | 服务端 | 快照化的 messages/model/temperature/maxTokens/noTools/usage/pendingCalls |
| 单次推理 | `LlmInferRequest`（`core/llm/LlmInferRequest.java`） | `L:690-708` | `model, messages, toolsJson(String!), toolChoice, temperature, maxTokens` |
| 传输 | `LlmRequest`（`llm/LlmRequest.java`） | `G:517-527` | 同上 + `stream` |
| **provider JSON** | `C:181-380` | `buildRequestBody` | `{model, stream, temperature?, max_tokens?, messages[], tools?[], tool_choice?} ∪ model.extra` |

**逐字段（provider 层，`C:181-380`）**

| 字段 | 条件 | 说明 |
|---|---|---|
| `model` | 总是 | 经 `resolveModel`：去 `provider/` 前缀 → 查 alias → 未声明且该 provider 只有 1 个模型时**静默替换**为该模型（`C:402-410`，只 warn） |
| `stream` | 总是 | 流式固定 `true` |
| `temperature` | `>= 0` 才发 | `0` 是合法值（`C:187-190`） |
| `max_tokens` | `> 0` 才发 | 三层默认：`LlmInferRequest=4096`、loop 缺省 **8192**（`L:705`）、`ModelConfig.maxTokens=4096` |
| `model.extra.*` | 配置了才发 | 在标准字段**之后** `root.set(...)`，因此**可以覆盖**标准字段（`C:198-207`）。`stream_options` 只在流式发送 |
| `messages[]` | 总是 | 见下方规范化 |
| `tools[]` | `toolsJson` 非空数组 | OpenAI 形状：`{type:"function", function:{name, description, parameters}}`（`ToolGateway.java:136-147`） |
| `tool_choice` | **仅当 tools 非空** | `auto/none/required` 直传；其它值当作具体函数名 → `{type:"function", function:{name}}`（`C:366-377`）。DeepSeek 在无 tools 时收到 `tool_choice` 会 400 |
| `stream_options.include_usage` | **不自动加** | 只有模型 `extra` 配了才发（`doc/LLM_PROVIDERS.md:112-113` 是本机唯一出现处）。**这是计费的最大隐患**，见 §6.4 |

**messages 规范化（`C:209-352`）——代理必须原样保留，否则会掉 400**

1. 丢弃 `null` 条目、丢弃 `role` 为空白的条目（否则序列化成 `"role": null` → 400）。
2. 丢弃「孤立 tool 消息」（前面不是 `assistant + tool_calls` 的 `tool`）。
3. 为 `assistant.tool_calls` 里**每个** `tool_call_id` 补齐缺失的 `tool` 结果（空 content 占位），否则 DeepSeek 400。
4. `content` 序列化规则：有 `contentParts` → 发数组（多模态）；`assistant + tool_calls` 且无 content → `"content": null`；`tool` 无 content → `""`。
5. `assistant.reasoning_content` **必须回传**（当有 tool_calls 时 DeepSeek 强制要求）（`C:322-328`）。
6. `tool` 消息带 `tool_call_id` + 可选 `name`。

> 这套规则是"客户端拼历史"时必须复刻的**唯一正确实现**。建议抽成 `@kn/common` 的 `buildProviderMessages()` 并加单测，代理侧不要重复实现（否则两边行为会分叉）。

### 1.3 模型选择与 vision

- 客户端 `model === ''` = 「后端默认」（`ModelSelector.tsx:24` `DEFAULT_VALUE='__backend_default__'`），服务端用 `agent.default-model`。
- `supportsVision`（`F:174-206`）：先看该模型声明的 `vision: true`，否则按模型名启发式（`-vl`、`vision`、`gpt-4o`、`claude-3`、`gemini`… `F:209-222`）。
- 非 vision 模型时，loop 把图片降级成文字提示（`L:1012`、`L:2792`、`L:2797-2820`），**不报错**。所以 `supportsVision` 是"客户端可否上传图片"的唯一信号，必须进代理的目录契约。

### 1.4 非流式 `infer()` —— 服务端"后台 LLM 调用"

`G:489-506`。**没有重试、没有 TTFT/idle 超时**（只有 Reactor 的 connect 10s / responseTimeout 5min，`C:60-63`）。

6 个调用点：

| 调用点 | 用途 | 期望搬迁位置 |
|---|---|---|
| `CM:1298` | L2 上下文压缩摘要 | 客户端（见 §8），走代理 `purpose='compact'` |
| `ThreadSummarizer.java:156` | 会话（跨 run）摘要 | 服务端（run 终态后台任务） |
| `ProfileExtractor.java:81` | 用户画像抽取（opt-in） | 服务端 |
| `SavedSkillCompiler.java:107,155` | 会话→技能编译 | 服务端 |
| `GoalEvaluator.java:125` | goal 判据判定 | 服务端 |

结论：**客户端的压缩摘要调用走流式即可**（收完再拼，P0 契约的 `purpose:'compaction'` 就是这个用途），**不必新增非流式代理端点**。服务端剩下 4 个 `infer()` 调用点（`ThreadSummarizer` / `ProfileExtractor` / `SavedSkillCompiler` / `GoalEvaluator`）仍在 Java 内部直连 provider，**不过代理**——但它们缺的重试/超时要单独补（见 §9 表格第 12 条）。

---

## 2. 流式输出格式

### 2.1 provider → 服务端（SSE，OpenAI 兼容）

- `Content-Type: text/event-stream`；客户端 `Accept: text/event-stream`（`C:135`）。
- 每帧 `data: {json}`，`data: [DONE]` 被过滤（`C:139`）。
- **解析的是 JSON 而不是 SSE 语义**：`bodyToFlux(String.class)` 拿到的已经是解包后的 data 内容（`C:138`），再 `parseStreamChunk` 处理可选的 `data: ` 前缀（`C:464-471`）。
- 一个 data 帧可以产出**多个** `StreamChunk`（`C:474-530`）：reasoning 先、content 后、tool_calls 再、finish_reason 最后、usage 最后（可能来自 `choices` 为空的心跳帧）。
- 解析失败只 warn 并**丢弃该帧**（`C:531-534`）——不会中断流。

### 2.2 服务端内部 chunk（`StreamChunk`）

| type | 载荷 | 备注 |
|---|---|---|
| `content` | `content` | 可见文本增量 |
| `reasoning_content` | `reasoningContent` | 思维链增量 |
| `tool_call` | `toolCallId?` `toolCallName?` `toolCallArgumentsDelta?` `toolCallIndex?` | 三者都可能为 null |
| `done` | `finishReason` (+ 可选 `usage`) | 兼容老客户端把 usage 挂在 done 上（`G:291-297`） |
| `usage` | `usage{promptTokens, completionTokens, totalTokens, promptCacheHitTokens, promptCacheMissTokens}` | 独立帧 |

`usage` 的解析（`C:537-571`）：

| 内部字段 | 来源 | 兜底 |
|---|---|---|
| `promptTokens` | `usage.prompt_tokens` | 0 |
| `completionTokens` | `usage.completion_tokens` | 0 |
| `promptCacheHitTokens` | `usage.prompt_cache_hit_tokens` **或** `usage.prompt_tokens_details.cached_tokens` | 0 |
| `promptCacheMissTokens` | `usage.prompt_cache_miss_tokens` | `max(0, prompt - hit)` |

### 2.3 工具调用增量的拼接规则（`ToolCallAccumulator.java`）

规则逐条（**这是客户端必须精确复刻的算法，也是代理"便利事件"的依据**）：

1. 两张索引：`byIndex: Map<Integer, Call>`、`byId: Map<String, Call>`；`LinkedHashMap` 保序。
2. 每个 fragment 先按 `id` 命中，再按 `index` 命中（`id` 优先）。
3. 都没命中 → 新建调用：
   - `callId = id != null ? id : "gen-" + (index != null ? index : byIndex.size())`（`ToolCallAccumulator.java:28`）
   - `id` 非空才写 `byId`；`index` 非空写 `byIndex`；**两者都为空**时用 `byIndex.size()` 当 index 写 `byIndex`（顺序补齐）
4. `name` **只取第一个非空值**（`if (target.getName() == null && name != null && !name.isEmpty())`）——即名字不会被后续片段覆盖，也不会拼接。
5. `arguments` 是**字符串直接相加**（不解析、不校验 JSON）。
6. `hasFragments()` = 任一索引非空——注意它表示「见过片段」，**不代表调用完整**；`LlmGateway` 用它判断"半截调用"。
7. `results()` 去重顺序：先 `byIndex.values()`，再 `byId.values()`，用 `putIfAbsent(call.getId(), call)`——因此同一个调用既在 index 又在 id 下时只出一次，顺序按 index 首次出现。

**未确认/坑**：`gen-N` 生成 id 后，若后续片段只带 `id` 不带 `index`，会出现"同一个调用被登记两次"的窗口（`byId` 没有该 id → 新建一条）。真实 DeepSeek 三段式（首片带 id+name+index，续片只带 index+arguments）下行为正确。

**TS 移植已经落地**：`packages/common/src/ai/host/tool-call-accumulator.ts`（P0 交付物，行为对齐 Java）。移植版比 Java 多一个 `nextSyntheticIndex`：Java 在 `id`/`index` 都缺时用 `byIndex.size()` 当 key，若已有 `{0,2}` 会**覆盖** index=2 的调用；TS 用单调计数器避开了这个边界。**建议反过来修 Java**（否则双栈对拍会在这条边界上不一致）。

**代理侧的对应义务（G6）**：`tool_call.delta.index` 必须与客户端算出的 index 一致。有 index 原样透；无 index 时按"该调用首次出现顺序"合成并**保持不变**（不能每帧重算，也不能补 0）。

### 2.4 服务端 → 客户端（run 事件 SSE，**另一种协议**）

- `{seq, type, ...payload}`，`seq` 从 1 连续；`control.error` 是 `seq:0` 的带外信号（`packages/common/src/ai/agent/events.ts:76-97`）。
- 类型全集（`A/core/event/RunEvents.java:15-43` + `types.ts:415-439`）：`run.created / step.started / text.delta / reasoning.delta / tool.requested / tool.completed / sub.spawned / sub.completed / sub.failed / plan.proposed / todo.updated / run.suspended / run.completed / run.failed / run.cancelled / user.message / control.error`。
- keepalive：15s 一条注释帧（`RunStreamer.java:38`）；客户端读空闲上限 60s（`events.ts:107`）。
- **wire caveat**：平台 Jackson 把 Java `long` 序列化成字符串，`seq` 与 token 计数是 `"44"`；`normalizeAgentEvent` 在唯一解析边界上转数字（`events.ts:44-61`）。代理如果复用平台的 `R`/Jackson 配置，**usage 数字也会变成字符串**——要么统一转数字，要么在契约里写死"数字"并在序列化层覆盖。

---

## 3. 重试 / 续写 / 并发闸门 / 超时 / PrematureClose

### 3.1 现状分层

| 能力 | 代码位置 | 语义 |
|---|---|---|
| 首包超时（TTFT） | `G:112`、`G:321-326` | `agent.llm.timeout-seconds`（默认 **120s**）——配置注释写的是"一次推理超时"，实际用作**首包预算**（命名有歧义） |
| 空闲超时 | `G:113`、`G:321-326` | 任意两个 chunk 之间最大静默 `idle-timeout-seconds`（默认 **30s**）；防 30s 思维链静默误杀 |
| 连接/响应超时 | `C:60-63` | Netty connect 10s、`responseTimeout` 5min（仅非流式有意义） |
| 重试 | `G:123-181`、`G:350-367` | 可重试：`429`、`5xx`、`TimeoutException`、`SocketTimeoutException`、`ConnectException`、`UnknownHostException`、`PrematureCloseException`。4xx（除 429）**永不重试** |
| 退避 | `G:370-381` | `retry-base-delay-ms`(500) × 2^(n-1) + 20% 抖动，上限 `retry-max-delay-ms`(10000)；有 `Retry-After` 时取 min(header, cap) |
| 续写（continuation nudge） | `G:62-73`、`G:189-207` | 已产出文本：把 partial 作为 `assistant` 消息 + 一条 `user` nudge 追加；只产出 reasoning：用 `NO_TEXT` nudge；**从不重放已发出的文本** |
| 续写条件 | `G:150-157` | `canResume = anyChunk && !anyToolCall && !completed && resumePartialStream`；`canRetry = attempt < maxAttempts(3) && isRetriable`；**有输出但不能续写 → 直接抛错**（不重试） |
| 并发闸门 | `LlmConcurrencyGate` + `G:403-413` | 公平信号量；先 provider 后 global（固定顺序防死锁）；`acquire-timeout-seconds`(180s) 超时 → `LlmBusyException`；200ms 分片轮询取消；`max-concurrent-calls`(12) + `provider-max-concurrent`(map) |
| 取消 | `G:111`、`G:252-256` | `BooleanSupplier cancelled` 在 chunk 之间检查；阻塞迭代器抛 `RuntimeException` 时若线程中断/标志为真 → 记为 `finishReason="cancelled"` 而非失败 |
| 截断续写（length） | `L:752-775` | `finish_reason=length` 时最多 `MAX_TRUNCATION_CONTINUES=3` 次自动续写，nudge 文案见 `L:164-166` |
| 空转续写（todo 未完成） | `L:173` `MAX_TODO_CONTINUES=2` | 回答写完但清单还有未完成项 → 再推一轮 |

### 3.2 搬到客户端后：谁负责

核心判断：**"单次请求"和"跨请求"要分开**。

| 能力 | 建议归属 | 理由 |
|---|---|---|
| 首包/idle 超时 | **代理 + 客户端双层** | 代理必须自己超时，否则下游断开后上游连接会一直占着（连接泄漏直接打满闸门）；客户端也要有读空闲上限（已有 60s 语义），用于识别"代理挂了"。代理侧预算应略宽（如 TTFT 120s / idle 30s 保持不变）。 |
| 首包前重试（429/5xx/connect） | **代理** | 幂等、无副作用；客户端重试会把"排队"放大成惊群。代理内部重试的**失败尝试不计费**（与现状一致）。 |
| 已出字后的续写 | **客户端** | 只有客户端知道"用户已经看到多少字"。代理是无状态的，它若自己加 nudge，客户端会收到**第二份开头**（因为它已经把第一份渲染了）；而且 usage 会变成"两个请求的和"，归集口径变复杂。 |
| length 截断续写（`L:752`） | **客户端** | 同上，且它需要看 `finish_reason`（代理原样返回即可）。 |
| 半截 tool_call | **客户端必须整轮丢弃并重发** | `arguments` 是字符串拼接，断了就是坏 JSON。**代理必须提供明确信号**（`finishReason='premature_close'` + 可选 `toolCallIncomplete:true`），不要让客户端靠"JSON.parse 失败"去猜。重发会产生**重复 token**（平台承担或用户承担——见 §6.5）。 |
| 并发闸门 | **代理（必须）** | provider key 与供应商连接是**服务端共享资源**；客户端是敌对环境（可开 100 个并发）。客户端只能通过 `429/503 + Retry-After` 感知。 |
| 取消 | **客户端 → 代理** | 客户端 `AbortController` 断开 fetch；代理必须在 `Disposable`/`onCancel`/`doOnCancel` 上取消上游请求。**未确认**：现有 `OpenAiCompatibleClient` 没有显式 `doOnCancel`，靠 Reactor 的订阅取消传播——代理实现时要显式验证（否则断流后 provider 仍会计费到自然结束）。 |
| 请求级幂等 | **代理** | 见 §7.6：`Idempotency-Key` + usage 缓存，防止"客户端超时重发"变成双倍计费。 |
| 熔断/降级（连续失败切模型） | **客户端可选** | 代理只报错，不静默换模型（换模型 = 换价格 = 计费口径变化）。 |

### 3.3 PrematureClose 的现状与建议

现状（`G:350-367` + `G:142-181`）：

- 归类为**可重试**传输错误。
- 若 `anyChunk == false` → 重发原请求（用户看不到任何重复）。
- 若 `anyChunk == true && !anyToolCall && !completed && resumePartialStream` → **续写**。
- 其它（有 tool 片段 / 已完成 / 开关关闭）→ 抛 `RuntimeException`，run 直接 `fail`（`L:955` 归类 `loop_error`）。

建议（代理视角）：代理**不做**续写，把决策所需的事实完整交给客户端：

```
error 事件: { type:'error', code:'PROVIDER_STREAM_CLOSED', retryable:true,
              stage:'after_first_token'|'before_first_token',
              receivedTextChars, receivedReasoningChars, toolCallIncomplete }
```

客户端据此：`before_first_token` → 重试（同 `Idempotency-Key`，代理侧去重）；`after_first_token && !toolCallIncomplete` → 自己拼 nudge 续写；`toolCallIncomplete` → 丢弃本步 tool_calls，重开一步（可选：先在 UI 标注"工具调用中断"）。

---

## 4. 模型目录接口

### 4.1 三个端点（`ModelController.java`）

| 方法 | 路径（服务内） | 网关路径 | 返回 |
|---|---|---|---|
| GET | `/api/v1/models` | `/api/knowledge-agent/api/v1/models` | `{object:"list", data:[{id, object:"model", owned_by:<provider>, provider:<provider>, supportsVision:boolean}]}` |
| GET | `/api/v1/providers` | 同上 + `/api/v1/providers` | `{object:"list", data:[ "<providerName>", ... ]}` |
| GET | `/api/v1/chat/config` | 同上 + `/api/v1/chat/config` | `{features:{streaming:true, toolStreaming:true, multiStep:true, multiAgent:true}, defaultModel:"<agent.default-model>"}` |

**注意 `features` 是硬编码常量**（`ModelController.java:71-75`），不反映真实部署能力。代理契约不应沿用这个字段的语义。

### 4.2 逐字段真相

| 字段 | 前端 interface（`packages/common/src/ai/models.ts:9-26`） | 后端实际 |
|---|---|---|
| `id` | ✅ | ✅ 模型名（`ModelConfig.name`） |
| `name` | 可选 | ❌ **从不发送** → 选择器回退显示 id |
| `provider` | 可选 | ✅ |
| `supportsToolCalling` | 可选 | ❌ **从不发送** |
| `supportsStreaming` | 可选 | ❌ **从不发送**（实际全支持） |
| `supportsVision` | 可选 | ✅（**唯一真实能力位**） |
| `contextLength` | 可选 | ❌ **从不发送**（`agent.context.max-context-tokens` 是全局 60000，不是每模型） |

**结论：目录契约是目前最大的缺口。** 客户端 loop 需要而当前拿不到的：

- 每模型 `maxContextTokens` / `maxOutputTokens`（压缩预算与 `max_tokens` 默认值必须按模型来，而不是全局 60000/8192）
- 每模型 `price`（客户端要显示"这条消息大概花多少"就必须知道）
- `supportsToolCalling`（决定是否发 `tools`；有些部署会挂纯文本模型）
- `defaultModel`（**真实 id**，且必须可用于"默认"选项的显示）

### 4.3 默认模型的不一致（已存在的 bug）

- 前端常量：`DEFAULT_MODEL = 'deepseek-chat'`（`packages/common/src/ai/constants.ts:17`），"默认模型"选项显示 `默认模型（deepseek-chat）`。
- 部署配置：`agent.default-model: deepseek-v4-flash`（`application.yml:7`），`/chat/config` 也返回它。
- 结果：用户看到 `deepseek-chat`，实际用的是 `deepseek-v4-flash`；若某个 provider 同时声明了两者，选择器的"默认"项与实际模型不是同一个价格档。

**代理/目录契约要求：** `defaultModel` 必须来自服务端，前端不得硬编码；`''` 表示默认的语义可以保留，但展示文案必须用目录返回的 id。

### 4.4 provider 分组

- 前端按 `item.provider || 'other'` 分组（`ModelSelector.tsx:67-75`），provider 名就是分组标题（不做本地化，直接显示 `deepseek`）。
- 目录**不返回 provider 的显示名/logo**；`ProviderLogo`/`providerBrand` 是前端本地映射（`ProviderLogo.tsx`）。新增 provider 时前端会退化成 `Sparkles` 图标——可接受。

### 4.5 客户端缓存策略（现状）

`model-catalog.ts`：模块级单例缓存，一页一次请求；`ModelSelector` 打开时 `force` 刷新；失败保留旧目录（`model-catalog.ts:37-49`）。代理化之后可以保留这个策略，但**必须**把 `defaultModel` 与能力位一起放进缓存（现在只有 model 列表）。

---

## 5. 密钥与 provider 配置

### 5.1 配置形状（`F:20-24`、`F:268-345`）

```yaml
agent:
  default-provider: deepseek
  default-model: deepseek-v4-flash
  providers:
    deepseek:
      base-url: https://aigw-gzgy2.cucloud.cn:8443/v1
      api-key: ${DEEPSEEK_API_KEY:}
      chat-path: /v1/chat/completions      # 默认；可写 /chat/completions 或完整 URL
      headers: { X-App-Id: "...", Authorization: "..." }
      models:
        - name: deepseek-v3
          aliases: [deepseek-chat, deepseek-v3.1]
          max-tokens: 8192
          temperature: 0.7
          vision: false
          system-prompt: ""                 # 存在但当前无人读取（未确认用途）
          extra: { stream_options: { include_usage: true }, thinking: {...} }
```

- 绑定：`@ConfigurationProperties(prefix = "agent")` 在 **`LlmClientFactory`** 上（`F:17-18`），与 `AgentCoreProperties` **共用 `agent` 前缀**（`P:72`）。两个类各管一段，互不覆盖。
- 来源优先级：`application.yml` 注释明说「providers map usually supplied via Nacos / environment config」（`application.yml:3-5`），本地文件只留注释模板。api-key 用 `${DEEPSEEK_API_KEY:}` 占位。
- 启动日志：`LLM provider 'x' ready: POST <url> (models: [...], api-key: set|MISSING)`（`F:53-55`）——**打印 URL，不打印 key**。缺 key 只 warn（内网网关可能免鉴权）。
- 启动即校验：`resolveChatUrl()` 失败 → 抛 `IllegalStateException`，整个服务起不来（`F:44-50`）；`default-provider` 不存在只 error 日志（`F:76-82`）。

### 5.2 鉴权头拼装（`C:42-59`）

1. 先写配置的 `headers`（原样）。
2. 若 `api-key` 非空 **且** 没有 `Authorization` → 加 `Authorization: Bearer <key>`。
3. 即：**配置的 Authorization 优先**；非 Bearer 厂家（智谱 `api-key`、火山 `X-App-Id`）靠 `headers`。

### 5.3 模型解析顺序（`F:122-165`）

1. 任意 provider 声明的 `name` 或 `alias` 精确匹配 → 用该 provider。
2. `provider/model` 形式，且前缀是**已配置的 provider** → 用该 provider。
3. 兜底默认 provider + **warn**（不失败）。

> 第 3 条是"静默降级"：客户端传了一个不存在的模型，会悄悄用默认 provider 的默认模型。
> ⚠️ 更糟的是**计费并不跟着实际模型走**：`agent_run.model` 记的是**请求的 id**（可能是 alias），积分按它分组（`AgentRunMapper.selectTokenRowsByUser` `GROUP BY model`）。所以「请求 `deepseek-chat` → 实际打 `deepseek-v4-flash` → 价格表只配了后者」的结果是 **0 积分**（未配价按 0 计）。代理必须回显 `usedModel`，客户端才能提示，运营才能发现价格表配错。

`OpenAiCompatibleClient.resolveModel` 还有第二层降级：该 provider 只声明了 1 个模型时，任何未知 id 都被替换成它（`C:402-410`）。

### 5.4 多租户 / BYOK

- **没有多租户 provider 路由**：`tenantId`/`userId` 只出现在 `RunQuota`（按租户每分钟创建数、并发数）与 `agent_run` 归属字段。provider 选择完全由部署配置决定。
- **没有 BYOK 痕迹**：全仓 grep `apiKey|byok` 的结果只有（a）`skillsmp` 市场客户端、（b）插件配置密文存储（`packages/common/src/services/plugin-secrets.ts`、`storage.secret*` safeStorage 能力）、（c）web_search 的 `TAVILY_API_KEY`（`application.yml:221`）。**没有任何"用户自带 LLM key"的字段、设置页或请求参数**。
- 所以：BYOK 若要支持，是**新功能**，需要新增存储（`storage.secret*`，桌面 safeStorage / Web 无安全存储 → 只能内存）、新增代理分支（用户 key 直连，平台不计费但要限流）、以及合规评审。**建议本轮不做。**

### 5.5 代理的安全红线（从现状反推）

现状 `LlmApiException` 的消息里带**完整 chatUrl + provider 响应体**（`C:106-108`、`C:145-147`）。这些内容在服务端日志里可接受，**绝不能进客户端响应**：内部网关地址（`aigw-gzgy2.cucloud.cn:8443`）会暴露内网拓扑，provider 响应体可能回显 key 片段。

**代理必须做**：错误码化（`PROVIDER_ERROR` + `retryable` + 脱敏后的 `upstreamStatus`），日志留全量、响应只留白名单字段。

---

## 6. 计费与配额

### 6.1 token 用量记在哪

**不是流水，是 run 行上的累计列。**

| 位置 | 字段 | 写入时机 |
|---|---|---|
| `Checkpoint`（`core/checkpoint/Checkpoint.java:136-141`） | `promptTokens, completionTokens, cachedPromptTokens` | 每步成功返回后累加（`L:728-730`） |
| `AgentRun`（`core/run/AgentRun.java:60-68`） | 同上 | 从 checkpoint 同步（`L:731-733`） |
| `agent_run` 表（`AgentRunEntity.java:62-67`） | `prompt_tokens, completion_tokens, cached_prompt_tokens` | 终态落库（`DefaultRunStore.java:119-121`） |
| `agent_goal_run` | `prompt_tokens, completion_tokens` | goal 调度器单独记（`AgentGoalRunMapper.java:24,35`） |

非流式调用（摘要/画像/技能编译）**额外**加到自己所属 run 上（`ThreadSummarizer.java:129-131`、`SavedSkillCompiler.java:72-74`、`ProfileExtractionService.java:298`）。

### 6.2 价格表与积分公式（`CreditUsageService.java:32-58`）

- 表：`agent_model_price`（`AgentModelPriceEntity.java`）= `model_name`（唯一）/`prompt_price` /`cache_prompt_price` /`completion_price` /`currency`(CNY) /`remark`。
- **单价是「每 1K token」**（`AgentModelPriceEntity.java:27-33` 注释；公式除 1000）。
- 公式：

```
credits = ceil( Σ_runs [ (prompt - cached) * promptPrice
                       + cached        * (cachePrice ?? promptPrice)
                       + completion    * completionPrice ] / 1000 )
```

- **未配置单价的模型按 0 计**（不惩罚用户）；`cache_prompt_price` 缺失时回落 `prompt_price`（`CreditUsageService.java:51-53`）。
- 聚合口径：**自然月**（`firstDayOfMonthMillis`），**按 user**（不按 tenant）。
- **按模型分组用的是 `agent_run.model`——即客户端请求的 id，可能是 alias，不是厂家 id**（`AgentRunMapper.java:62-70` `GROUP BY model`）。价格表必须按请求 id 配，否则该模型积分恒为 0（未配价按 0 计）。
- **`parent_run_id IS NULL` 过滤 → 子 agent 的 token 不计入积分**（`AgentRunMapper.java:67`）。即 delegate 出来的子 run 消耗平台额度但不扣用户积分。这是现状口径，搬迁后要显式决定是否保留。
- 当日次数：`todayRootRuns` = 当天**根 run** 数，子 agent 不计（`AgentRunMapper` `countDailyRootRunsByUser`）。

### 6.3 扣费时点：读时计算

`monthlyCreditsUsed()` 每次调用都：拉全部价格表 → `selectTokenRowsByUser(userId, monthStart)` → 现算。**没有预扣、没有流水、没有幂等键、没有事务**。

这意味着：

- "扣费"实际发生在**每次读取时**（自服务页、管理员页、以及**每个 run 创建前**的配额校验、**每步之后**的熔断校验）。
- 所以"欠费"是可能的：一次 run 期间把积分烧穿 → 下一步的 `creditGuard`（`L:737-739`）才熔断，该 run 以 `quota_exceeded` 失败（`L:955`）。
- 价格表改动会**追溯影响**历史月份的积分展示（因为没有价格快照）。

### 6.4 现状的三个计费漏洞（重要）

1. **`stream_options.include_usage` 不是默认注入的。** provider 流式默认**不返回 usage**（OpenAI 语义：需显式 `stream_options:{include_usage:true}`）。代码只在模型 `extra` 配了才发（`C:198-207`）。**若部署没配，`promptTokens=0/completionTokens=0` → 全部积分=0**，而日志只会显示 `prompt=0`。← 代理必须**强制注入**，不能依赖配置。
2. **失败/重试的 token 全丢。** usage 累加在 `streamInfer` 成功返回之后；抛异常那次（含首包前的 2 次重试）不计费。重试越多，平台白付越多。
3. **命中 provider 缓存的部分只按 `cached` 计价，但 `cached` 依赖 provider 上报。** 未上报时 `cached=0` → 按全价计（对用户不利）。可以接受（保守），但要写进文档。

### 6.5 失败与中止如何处理（现状）

| 场景 | token 记账 | run 状态 |
|---|---|---|
| 正常完成 | 全部步骤累加 | `COMPLETED` |
| LLM 抛错（不可重试/重试用尽） | **该 step 不计**；之前步骤保留 | `FAILED` (`loop_error` / `llm_timeout`) |
| 用户取消 | 中断所在 step 不计；之前步骤保留 | `CANCELLED` |
| 积分熔断 | 触发熔断的那一步**已计入**（`L:722-739` 顺序：先累加，再 check） | `FAILED` (`quota_exceeded`) |
| `length` 截断续写 | 每次续写都是新的一次调用，各自计 | 继续 |
| 半截 tool_call 失败 | 该 step 不计 | `FAILED` |

### 6.6 客户端 loop 后：谁上报、如何防篡改

**原则：代理是唯一可信计量点，客户端只做归集（runId/step 映射），不报数字。**

最小可行方案（MVP，不需要新表也能跑）：

1. **代理按自己看到的请求/响应计算 usage**（它本来就解析了 provider 的 usage 帧），**永不采信客户端上报的 token**。
2. 客户端在每个请求里带 `X-Agent-Run-Id` + `Idempotency-Key`；代理校验 run 归属（JWT 的 userId == run.user_id），只把这当作**归集键**。
3. 代理**在响应头 + SSE 末帧**返回 usage（`X-Usage-PromptTokens` 等 + `{type:'usage'}`），供客户端展示；**服务端收费不依赖这个响应是否送达**。
4. 代理侧写**每次调用一行**：`agent_llm_call(id, request_id UNIQUE, run_id, user_id, tenant_id, model, used_model, prompt_tokens, cached_prompt_tokens, completion_tokens, finish_reason, price_snapshot_id, created_at)`。`request_id` 唯一键 → 重放/重试天然幂等。
5. `CreditUsageService` 改为 `Σ agent_llm_call`（或加一个 `agent_run` 的 rollup job），`agent_run.*_tokens` 保留为派生值以兼容管理端。
6. 价格用**快照**：`agent_model_price` 增加 `effective_from`，`agent_llm_call.price_snapshot_id` 指向它；否则调价会改写历史账单。
7. 客户端能作弊的面只剩「**少调用**」（省步骤 = 省自己的钱，不损害平台）和「**冒用别人的 runId 归集**」（被 `run.user_id` + lease fence 挡住）。**不能少报 token**。

可选增强（成本低、体验好）：代理在末帧附 `X-Usage-Receipt: base64(HMAC-SHA256(runId|requestId|usage, serverKey))`，客户端可本地校验"服务端确实这么记的"，用于"本次对话消耗 N 积分"的可信展示与申诉对账。

**必须新增的约束**（否则客户端 loop 可以无限刷）：

- run 级硬上限：`max_llm_calls_per_run`、`max_tokens_per_run`（服务端在代理层按 runId 计数并在超限时 `429 RUN_BUDGET_EXCEEDED`）。现在 `agent.run.max-steps=100` 是 loop 自己遵守的，客户端可以不听。
- 每日/每月积分熔断**仍在代理**（每 N 次调用或每 M 秒查一次，不能每请求查——现在 `monthlyCreditsUsed` 是两次全表扫描，成本不低）。

---

## 7. 无状态代理契约（对齐已落地的 P0）

> **权威决策**：`docs/AGENT_CLIENT_HOSTED.md` §4.7（D1「后端无状态 LLM 代理」）。
> **类型契约**：`packages/common/src/ai/host/llm.ts`（已落地，73 项自检通过）。
> 本节定位：① 逐字段核对现状契约；② **Java 侧实现必须补的 10 条缺口（G0–G9）**（其中 5 条会直接 400 / 计费归零 / 连接泄漏）；
> ③ 服务端实现清单（照 Java 搬，别重写）；④ 错误码/幂等/限流头；⑤ 禁止清单。
> **不重新设计 schema**——`LlmStreamRequest` / `LlmStreamEvent` 就是契约。

### 7.1 路径与传输

| 项 | 值 | 依据 / 状态 |
|---|---|---|
| 路径 | `POST /api/knowledge-agent/api/agent/v1/llm/stream`（服务内 `/api/agent/v1/llm/stream`） | `host/protocol.ts:302` ✅ 已定 |
| 非流式 | **不需要单独端点** | 客户端侧的辅助调用（压缩摘要）可以"流式收完再拼"，不必新增 `/llm/complete`。服务端剩余的 5 处 `infer()` 调用（`ThreadSummarizer` / `ProfileExtractor` / `SavedSkillCompiler`×2 / `GoalEvaluator`，4 个类）仍在 Java 内部直连 provider，**不过代理** |
| 请求 | `application/json` | |
| 响应 | `text/event-stream`；每帧 `data: {LlmStreamEvent}\n\n`；`:` 注释帧做 keepalive | |
| 控制器落点 | 新建 `core/web/LlmProxyController`（与 `EditorAgentController` 同包），**不要**挂到 `/runs/{id}/...` 下 | 代理不感知 run；挂 run 下会诱导实现去读 run |
| 网关 | **必须把 `/llm/` 加进 SSE 直通**：`SseStreamingFilter.isSsePath` 现在只匹配 `/chat/completions|/completions|/api/agent/v1/runs|/ws/`（`SseStreamingFilter.java:56`） | ⚠️ 未做 → 流被缓冲，"打字机"失效、TTFT 变差 |
| 反向代理 | 需 `X-Accel-Buffering: no` + 关闭 gzip 缓冲 | |

### 7.2 请求（逐字段核对 + 缺口）

`LlmStreamRequest`（`llm.ts:34-58`）核对：

| 字段 | 契约类型 | 服务端必须做的事 | 缺口 |
|---|---|---|---|
| `model?` | `string` | 按 `F:135-165` 解析 provider；缺省用 `agent.default-model`；**只在 allow-list 内** | **G0**：没有回显"实际用了哪个模型"的通道 → 与 §5.3 的静默 fallback 叠加后，用户/计费看到的模型可能不一致 |
| `messages` | `AgentChatMessage[]` | **必须 provider 化**：见 §7.4-② | **G1（会 400）**：`AgentChatMessage` 是内部形状（`contentParts` / `tool_calls` 对象 / `reasoning_content`），不是 provider 形状；且缺"孤立 tool 消息过滤 / 缺 tool 结果补占位 / `content:null`"三条硬规则 |
| `tools?` | `AgentToolSpec[]` | **必须转换**：`{name,description,inputSchema,kind,readOnly,source}` → `{type:"function",function:{name,description,parameters}}`，并**剥掉** `kind/readOnly/source` | **G2**：契约传的是内部 catalog 形状；若不转换，DeepSeek 直接 400（`function` 字段缺失）；若原样透传内部字段，严格 provider 会拒绝 |
| `toolChoice?` | `'auto' \| 'none' \| {name}` | 仅当 `tools` 非空才发；`{name}` → `{type:"function",function:{name}}` | **G3**：后端支持 `'required'`（`C:369`），契约缺这个取值 |
| `temperature?` | `number` | `>= 0` 才发（0 合法） | — |
| `maxTokens?` | `number` | 钳制 `[1, model.maxTokens]`；缺省用模型默认（不是全局 8192） | 目录没有 per-model 上限（§4.2） |
| `meta` | `{runId?, conversationId?, purpose?}` | 归集 + `run.user_id === jwt.userId` 校验 + 计费口径；**绝不进模型输入** | 需与 §6.6 的流水表对齐 |
| `requestId?` | `string` | 幂等键：**只去重计费** | **G4**：注释写「may reuse the provider's **cached response**」（`llm.ts:54-56`）——这与"代理禁止持久化响应"直接冲突（响应含用户私有内容、且会让重试得到**过期**上下文）。应改为"只复用 usage 记录，不重放内容" |
| （缺）`stream_options.include_usage` | — | **代理必须强制注入** `stream_options:{include_usage:true}` | **G5（计费归零）**：Java 只在 `ModelConfig.extra` 配了才发（`C:198-207`），线上很可能没配 → `usage` 永不到达 → `promptTokens=0` → 积分恒为 0，且日志只显示 `prompt=0` 不报错。**这是最高优先级的一条** |
| （缺）`stop` / `responseFormat` / `reasoning` | — | 可选透传（白名单） | 低优先；有 `extra` 机制可先不加 |

### 7.3 响应事件（逐字段核对 + 缺口）

`LlmStreamEvent`（`llm.ts:61-83`）核对：

| type | 形状 | 服务端产出方式 | 缺口 |
|---|---|---|---|
| `text.delta` | `{content}` | 转发上游 `delta.content` | — |
| `reasoning.delta` | `{content}` | 转发上游 `delta.reasoning_content` | — |
| `tool_call.delta` | `{index, id?, name?, argumentsDelta?}` | 转发上游 `delta.tool_calls[]` | **G6**：注释说 `index` "stable across fragments"，但 Java 侧 `toolCallIndex` **可为 null**（`StreamChunk.java:43-48`、`C:500`）。代理**不得把 null 补成 0**——两个并发工具调用会撞成一条。规则：**有 index 原样透；无 index 时按"该调用首次出现顺序"合成一个稳定值**（与 `ToolCallAccumulator` 的 `gen-N`/`byIndex.size()` 语义一致，否则客户端算出的 index 与代理不一致） |
| `usage` | `{usage: RunUsage}` | 上游 usage 帧 → `{promptTokens, completionTokens, cachedPromptTokens}` | 依赖 G5；另外**上游不给 usage 时也必须发一帧 0 值**，让客户端能区分"没用量"和"代理忘了发" |
| `finish` | `{reason}` | 上游 `finish_reason` 原样 | 注意**命名是 `finish`**（不是 `done`），别照 Java 的事件名写 |
| `error` | `{code, message, retryable, partialText?}` | 见 §7.6 | **G7**：① `partialText` 是**全量文本**，长回答会重复传一遍（客户端本来就在累积它渲染的文本）；② 没有"是否半截 tool_call"位 → 客户端只能自己查 `accumulator.hasFragments()`。**建议**：代理不回 `partialText`，改回 `{stage:'before_first_token'|'after_first_token'}`，让客户端用自己的 partial（它才是"用户看到了什么"的权威） |
| （缺）keepalive | — | 每 15s `: keepalive` 注释帧 | **G8**：不定就会有大模型静默 30–60s，被 CDN/浏览器判死；客户端读空闲是 60s（`events.ts:107`） |
| （缺）`start` | — | `{requestId, usedModel, provider, priceVersion}` | 与 G0 同一件事：没有它，客户端无法展示"这次真的用了哪个模型/单价" |
| （缺）`data: [DONE]` | — | — | 不需要；`finish` 已经是终态。若要对齐 Vercel AI SDK 再加 |

### 7.4 Java 侧实现清单（照搬，别重写）

| # | 要做的事 | 搬哪段代码 |
|---|---|---|
| ① | 模型 → provider 解析 | `F:135-165`，**去掉** `C:402-410` 的单模型静默替换（或回显） |
| ② | 消息 provider 化 + 三条硬规则 | `C:209-352`：丢弃 null/空 role；过滤孤立 `tool` 消息；为每个缺失的 `tool_call_id` 补空 `tool` 占位；`assistant+tool_calls` → `content:null`；`reasoning_content` 回传；`contentParts` → `content` 数组 |
| ③ | tools 转换 | `ToolGateway.java:136-147`（`toOpenAiTool`）+ 剥离内部字段 + 数量/字节上限 |
| ④ | 请求体拼装 | `C:181-207`，**加上 G5 的 `stream_options` 强制注入** |
| ⑤ | 上游 SSE 解析 + usage 解析 | `C:462-535`、`C:537-571`（含 `prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens` 双来源） |
| ⑥ | 并发闸门 | `LlmConcurrencyGate`（公平信号量、先 provider 后 global、200ms 分片轮询取消、acquire 超时）。**多实例注意**：现在是**进程级** → 实际上限 = 实例数 × `max-concurrent-calls`。要么上 Redis 计数，要么在部署文档里写明倍数 |
| ⑦ | 超时 | `G:321-326`：TTFT = `agent.llm.timeout-seconds`（**语义是首包，不是总时长**，建议改名为 `ttftBudgetMs`）、idle = `idle-timeout-seconds` |
| ⑧ | 首包前重试 | `G:350-381`：429/5xx/timeout/connect/premature-close 可重试；`Retry-After` 优先；**失败尝试不计费**；**已出字后不重试**（交客户端续写） |
| ⑨ | 断开即取消上游 | **G9**：现有 `OpenAiCompatibleClient` 没有显式 `doOnCancel`（靠 Reactor 订阅取消传播，未验证）。代理必须显式实现，否则客户端 abort 后 provider 继续生成 → 连接泄漏 + 继续计费 |
| ⑩ | 计量 | 见 §6.6（按代理自己看到的 usage 记账，客户端只提供 `runId`） |
| ⑪ | 错误脱敏 | 现在 `LlmApiException` 带完整 chatUrl + provider 响应体（`C:106-108`、`C:145-147`）→ **只能在日志里，不能进响应** |

### 7.5 鉴权与归属

| 头 | 必填 | 说明 |
|---|---|---|
| `Authorization: Bearer <platform JWT>` | ✅ | 解析 `userId/tenantId`；provider key 永不出服务端 |
| `Content-Type: application/json` | ✅ | |
| `Accept: text/event-stream` | ✅ | |
| `X-Agent-Protocol-Version: 1` | ✅ | 与 `AGENT_HOST_PROTOCOL_VERSION`（`protocol.ts:57`）对齐；不匹配拒绝 |
| `Idempotency-Key` | ✅（建议强制，`requestId` 可复用这个头） | 重试用同一个 → 只去重计费 |
| `X-Agent-Client-Version` | 可选 | 诊断/灰度 |

归属校验：请求体 `meta.runId` 存在时，必须校验 `agent_run.run_id = meta.runId AND user_id = jwt.userId`，否则 `403`（与 `RUN_NOT_FOUND` 不可区分是现有风格，`EC:66-68`）。

### 7.6 错误码

与状态面的 `AGENT_HOST_ERRORS`（`protocol.ts:263-276`）**分开**：那套是租约/seq 的，这套是 LLM 的。

| HTTP | code | 语义 | 客户端动作 |
|---|---|---|---|
| 400 | `LLM_BAD_REQUEST` | messages/tools 结构非法（含 `role=null`） | 不重试，报 bug |
| 401 | `AUTH_REQUIRED` | 无/过期 JWT | 走登录刷新 |
| 403 | `MODEL_NOT_ALLOWED` | 模型不在 allow-list | 刷新目录 |
| 403 | `RUN_NOT_OWNED` | `meta.runId` 不属于该用户 | 不重试 |
| 403 | `QUOTA_EXCEEDED` | 套餐每日次数/并发 | 弹升级 |
| 402 | `CREDITS_EXHAUSTED` | 本月积分用尽（§6.2） | 弹升级 |
| 404 | `MODEL_NOT_FOUND` | 模型未声明 | 刷新目录 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同 key 不同 body | 换 key 重发 |
| 413 | `PROMPT_TOO_LARGE` | 超模型上下文，带 `estimatedPromptTokens`/`maxPromptTokens` | 先压缩再重发 |
| 429 | `RATE_LIMITED` | 用户/租户速率 | `Retry-After` 退避 |
| 429 | `PROVIDER_BUSY` | 闸门排队超时（`LlmBusyException`） | 退避；**不要**立刻换模型 |
| 429 | `RUN_BUDGET_EXCEEDED` | 该 run 调用数/token 超硬上限 | 终态 |
| 502 | `PROVIDER_ERROR` | 上游 4xx/5xx（脱敏） | 看 `retryable` |
| 503 | `PROXY_SATURATED` | 实例过载 | 退避 |
| 504 | `PROVIDER_TIMEOUT` | TTFT/idle 超时 | 首包前重试；出字后续写 |

流内 `error` 帧复用同一套 `code`（`LlmProxyError.code`，`llm.ts:91-103`），并带 `stage`。语义约定（`llm.ts:85-90` 已定）：**首帧前失败抛 `LlmProxyError`（HTTP 状态码可用）；首帧后失败走 `error` 帧**——因为调用方需要 partial 才能构造续写请求。

### 7.7 幂等 / 重试语义

- 同 `Idempotency-Key` + 同 body hash：
  - 首次仍在跑 → `409 IDEMPOTENCY_IN_PROGRESS`（不建议挂起等待，会占 SSE 连接）
  - 首次已完成 → 返回 `usage`（`X-Idempotent-Replay: true`），**不重复计费、不重放内容**
- 同 key 不同 body → `409 IDEMPOTENCY_CONFLICT`
- 代理内部重试：**仅首帧前**，最多 2 次，遵守 `Retry-After`，失败尝试不计费
- 客户端重试：内容未变 → 同 key；内容变了（续写/压缩后）→ 新 key

### 7.8 限流 / 观测头

SSE 首帧前必须先发一帧注释把 header 落地（`RunStreamer.java:76-92` 踩过这个坑："Spring 不写 header 直到第一帧，客户端会判无响应"）。

```
X-Request-Id: <uuid>
X-Model-Used: deepseek-v4-flash
X-RateLimit-Limit: 60   X-RateLimit-Remaining: 42   X-RateLimit-Reset: <unix s>
X-Usage-PromptTokens: 1523   X-Usage-CachedPromptTokens: 1408   X-Usage-CompletionTokens: 220
X-Usage-Receipt: <hmac>            (可选，见 §6.6 对账)
Retry-After: <s>                   (仅 429/503)
```

### 7.9 代理**绝不能**做的事（判断）

| 禁止 | 判断 | 理由（证据） |
|---|---|---|
| 读写 run / transcript / checkpoint | **绝对禁止** | `docs/AGENT_CLIENT_HOSTED.md:303` 已写死；会话日志唯一来源是 `agent_chat_session.model_messages_json`。允许的只有 `Idempotency-Key → usage` 短 TTL 缓存（计量元数据，不是会话） |
| 决定/执行/路由工具 | **绝对禁止** | 工具执行在客户端（`tool-executor.ts`）；代理只透传 `tools[]` |
| 拼/注入/改写 system prompt | **禁止**（可下发+校验） | 客户端拥有 index 0 与缓存前缀（`llm.ts:38-40`）；`CM:386-403` 说明一个字符变化会让整段历史缓存失效 |
| 做上下文压缩/摘要 | **禁止**（除非显式 `purpose='compaction'` 的独立调用） | 压缩需要 transcript 与预算，是 loop 的一部分（`CM:886-979`） |
| 续写（自己加 nudge） | **禁止** | `docs/AGENT_CLIENT_HOSTED.md:304-305` + `llm.ts:21-26` 已决策；且 `G:58-64` 的 nudge 假设"客户端已渲染" |
| 静默降级模型 | **禁止**（或必须回显 `X-Model-Used`） | 现状两层 fallback（`F:158-164`、`C:402-410`）→ 看到的 ≠ 计费的 |
| 返回 provider key / base-url / 上游原始响应体 | **绝对禁止** | §5.5：内网地址 `aigw-gzgy2.cucloud.cn:8443` 会泄露 |
| 持久化/缓存响应内容 | **禁止** | `llm.ts:54-56` 的注释（G4）需要按这条修正 |
| 跨请求粘会话（sticky） | **禁止** | 无状态是核心约束（`host/protocol.ts:14-17`） |
| 自行决定"这条算不算计费" | **禁止** | 口径是产品决策，走 `purpose` 白名单 + 服务端配置 |

---

## 8. system prompt / 上下文压缩 / 记忆注入

### 8.1 现状位置（全部在服务端 loop 里）

| 组成 | 位置 | 关键约束 |
|---|---|---|
| **人格 system prompt** | `AgentPrompts.AGENT_SYSTEM_PROMPT`（`AgentPrompts.java:44-77`），拼进 index 0 | **故意 domain-blind**：只提后端自己的工具（web_search/remember/delegate/…），**绝不提客户端工具名**（`AgentPrompts.java:28-36`）。index 0 改动 = 全库缓存失效 |
| 子 agent 规则 / plan 规则 | `CM:418-428`（`DELEGATED_SUB_AGENT_RULES`、`PLAN_MODE_RULES`） | 追加在 system 末尾 |
| 纯文本 run 的 instruction | `CreateRunRequest.instruction`（`CreateRunRequest.java:55-60`） | 作为**整个 system message**（`CM:166-173`），是任务数据不是 agent 政策 |
| 稳定上下文档（技能片段 + 技能索引 + deferred tool 目录） | `CM:678-740`，以 `role:user` + `<context>` 包裹 + `name` 标记 | 只在技能目录变化时重发；**持久化**在 transcript |
| 每轮易变上下文（长期记忆 / 用户画像 / 会话摘要） | `CM:448-512`、`CM:635-666` | 必须放在历史**之后**（前缀缓存），且**持久化**（append-only，最新一块为准）——`CM:619-634` 解释得很清楚：插一条丢一条会破坏 byte-prefix |
| L1 工具结果剪裁 | `CM:929-952` | 确定性 head+marker+tail，`tool-result-max-chars=12000`；幂等（同一消息每次渲染一致） |
| L2 前锚定折叠摘要 | `CM:1007-1147` | 阈值 `max-context-tokens(60000) × compaction-threshold(0.75)` 减去 tools 占用；`keep-recent-messages=16`；摘要走 `llmGateway.infer`（可用 `compaction-model`），有内存 + Redis 缓存（`CompactionSummaryStore`） |
| L3 超预算强裁 | `CM:1399-1430` | 保留尾 + system，单条消息按 `singleMessageMaxChars` 截断 |
| 会话记忆（跨 run 摘要） | `ThreadSummarizer.java:156` → `agent_thread`；下一轮注入 | 只带 `thread-summary-tail-messages=24` 条 |
| 长期记忆 | `MemoryStore`（page/space/user scope），topK=5 | 检索在服务端（DB），注入位置在每轮 context 尾 |
| 用户画像 | `ProfileExtractor`（opt-in，`agent.profile.enabled=false` 默认关） | 注入为独立块，`inject-max-chars=600` |
| 已保存技能 | `SavedSkillCompiler` → max 3 条、总 6000 字符 | |

### 8.2 搬迁建议

| 组成 | 建议归属 | 理由与做法 |
|---|---|---|
| 人格 prompt 文本 | **服务端持有，客户端组装**（对应 `AGENT_CLIENT_HOSTED.md` §10 未决问题 1 的建议答案） | 已经决定 prompt 属客户端（`AGENT_CLIENT_HOSTED.md:137`），但"服务端再也改不了 prompt"是真实运维风险。折中：`GET /llm/prompt` 返回 `{version, text, delegatedRules, planRules}`，客户端按 version 本地缓存、拼 index 0，并保证同一会话内 byte 稳定（写成不变量 + 单测）。**不改变"客户端拥有 index 0"的归属**，只改变"文本从哪来" |
| 子 agent / plan 规则 | 服务端下发（同 prompt 资源） | 与 prompt 同源，避免客户端各写一份 |
| 技能片段 / 索引 / deferred 目录 | **客户端**（现状已是） | `SkillProvider` 已持有（`packages/common/src/ai/providers/SkillProvider.ts`） |
| L1 工具结果剪裁 | **客户端** | 纯函数、确定性、只依赖消息本身；`tool-result-max-chars` 等服务端配置项通过 `GET /llm/config` 下发（不要硬编码） |
| L2 压缩摘要 | **客户端触发 + 代理执行** | 客户端判断预算（它持有 transcript 与 tools），以 `purpose:'compaction'` 发 `/llm/stream` 并收完拼成摘要；摘要缓存（Redis `CompactionSummaryStore`）可保留在服务端按 `scope+spanKey` 存取（跨设备复用）或降级为客户端本地缓存 |
| L3 强裁 | 客户端 | 同上 |
| 长期记忆检索/写入 | **服务端** | 数据在 `agent_long_memory`，要跨设备、要 scope 校验；客户端每轮 `GET /memory?scope=...&q=...`（已有端点 `EC:374-425`） |
| 会话摘要生成 | **服务端（run 终态后台任务）** | 现状即如此；客户端 loop 结束时 POST 一次"run 结束"信号触发 |
| 用户画像 | 服务端 | 同上（且 opt-in 合规在服务端） |
| vision 判定 | **服务端目录**（`supportsVision`） | 客户端只做展示/降级 |
| 预算参数（60000/0.75/16/12000/8192） | 服务端下发，客户端使用 | 现在是 `AgentCoreProperties`，客户端不能各写一份 |

**必须由客户端承担的"隐形契约"**（当前只有服务端在守，搬走后没人守就会静默变贵）：

1. index 0（system）在整个会话内**字节不变**；
2. 易变内容只追加在历史之后（`<context>` 块），**永不插到中间**；
3. `tools[]` 数组在会话内**字节稳定**（`freeze-deferred-tools=true` 的等价物：已发现的 deferred 工具不要中途合并进 `tools`）；
4. 工具结果剪裁必须是**消息的纯函数**（不能按"新旧"剪），否则每步都会改写早期消息 → 整段缓存失效。

建议把这 4 条写进 `@kn/common` 的 check 脚本（类似 `agent-core.check.ts`），并在开发模式下断言"上一轮请求是本轮请求的 byte-prefix"。

---

## 9. 风险与开放问题

| # | 问题 | 影响 | 建议 |
|---|---|---|---|
| 1 | 现有 `application.yml` 之外，真实 provider 配置在 Nacos（未确认具体值） | 无法确认 `include_usage` 是否已配 → 可能线上计费全 0 | 代理**强制注入**，不依赖配置 |
| 2 | 网关未把 `/llm/` 列入 SSE 直通（`SseStreamingFilter.java:56` 目前只匹配 `/api/agent/v1/runs`） | 流被缓冲 → "打字机"失效、TTFT 变大 | 部署时同步加路径（或在 `/llm/stream` 响应里带 `X-Accel-Buffering: no` 并确认网关不缓冲） |
| 3 | 多实例下 `LlmConcurrencyGate` 是进程级 | 实际并发 = 实例数 × 12，可能打爆 provider | 代理层用 Redis 计数（或接受倍数并在部署文档写明） |
| 4 | `usage` 只在流末尾到达；客户端中途取消 → 没有 usage | 取消的那次调用无法计费（现状也不计） | 代理侧以"上游是否返回 usage"为准；拿不到就按字符数估算并标注 `estimated:true` |
| 5 | Jackson `long → string` 的平台约定 | 客户端 `Number("string")` 能兜住，但新接口容易踩 | 代理响应显式 `@JsonSerialize(using=ToStringSerializer)` 或统一转数字，写进契约 |
| 6 | 前端 `DEFAULT_MODEL='deepseek-chat'` 与部署 `deepseek-v4-flash` 不一致 | 用户看到/以为的模型 ≠ 实际/计费模型 | 目录返回 `defaultModel`，删除前端硬编码 |
| 7 | `/api/v1/models` 无 `contextLength`/`price`/`tools` | 客户端 loop 无法正确预算压缩、无法显示成本、无法禁用 tools | 扩展目录（**向后兼容**：只加字段） |
| 8 | `system-prompt` 字段在 `ModelConfig` 里但无人读取（`ModelConfig.java:42`） | 死配置，容易误导运维 | 代理化时删除或明确语义 |
| 9 | `agent.llm.timeout-seconds` 语义是"首包"而非"总时长" | 运维按"一次推理 120s"理解会误配 | 契约里改名为 `ttftBudgetMs` / `idleBudgetMs` |
| 10 | 客户端 loop 没有服务端强制的步数上限 | 客户端可无限刷 → 烧积分 | 代理加 run 级 `max_calls` / `max_tokens` |
| 11 | 现有 `FRONTEND_INTEGRATION.md` 描述的是**已删除**的 V1 `POST /api/v1/chat/completions`（`FRONTEND_INTEGRATION.md:14`） | 新人按它对接会 404 | 代理落地时顺手更新/标注废弃 |
| 12 | `LlmGateway.infer()` 无重试无超时（`G:489-506`） | 服务端内部摘要/画像抽取偶发失败直接冒泡 | 在 Java 侧给 `infer()` 补首包前重试 + 总时长上限（与 `streamInfer` 对齐）；**不是**新开代理端点 |

---

## 10. 一页速查：代理保留 vs 下放

**必须由代理保留（5）**

1. **provider 凭证与端点**：key / base-url / 非 Bearer header 永不出服务端（`C:42-59`、`F:268-296`）。
2. **模型 allow-list + alias 解析 + 实际模型回显**：防越权用贵模型、防"看到的模型≠计费模型"（`F:135-165`、`C:382-412`）。
3. **共享 provider 并发闸门 + 429/Retry-After**：key 与供应商连接是服务端资源（`LlmConcurrencyGate`）。
4. **计量与计费**：唯一可信 usage 来源、幂等流水、价格快照（`CreditUsageService`）。
5. **传输健壮性**：首包前幂等重试、TTFT/idle 超时、客户端断开即取消上游（`G:111-181`、`G:321-326`）。

**可以下放（5）**

1. **循环编排**：步进、工具选择/执行、tool_call 增量拼接（`ToolCallAccumulator` 规则搬进 SDK）。
2. **续写**：continuation nudge、`length` 截断续写、半截 tool_call 的整步重来（`G:62-73`、`L:752-775`）。
3. **prompt 组装 + 上下文压缩 L1/L2/L3 + 前缀缓存稳定性**（`CM:886-979`）。
4. **模型目录缓存 + vision 降级 + 默认模型展示**（`model-catalog.ts`）。
5. **run 状态 / 事件日志写入方**：host 持 lease 追加事件，服务端只做 append + seq 仲裁（`host/protocol.ts`、`host/lease.ts`）。