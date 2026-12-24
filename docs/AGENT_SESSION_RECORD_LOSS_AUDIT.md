# Agent 会话记录丢失审计

> **2026-12 本地优先更新**：桌面端会话索引/分组/transcript 已改由
> `LocalAgentSessions`（`app.agent`）承载，localStorage 索引缓存已移除。本文记录了此前
> 服务端会话日志/列表链路的一次审计与修复；其中「本地缓存上限」等描述为历史记录。

- 日期：2026-12-23
- 范围：`packages/common/src/ai/host/**`、`packages/core/src/ai/**`、`packages/plugin-ai/src/ai/**`、
  `backend/knowledgecloud/knowledge-service/knowledge-agent-skills/**` 的会话投影、run 终结、
  输入/插话、checkpoint 和会话列表链路。
- 方法：前后端两路只读代码审查 + 关键路径实现修复 + 目标回归测试。

## 结论

「用户会话记录丢失」不是单一原因，而是几条独立的数据丢失路径叠加：

1. 服务端把 400 条以上的模型日志折叠成 `system` 摘要写回，而 UI 投影会跳过 `system` 消息，
   导致旧轮次从 UI 和持久化日志里一起消失。
2. 会话列表固定只取 200 条，且活跃会话排在归档会话前；超过 200 条后旧会话没有 UI 入口。
3. 运行中发出的插话若在最后一个文本回合被接受、却没有在 run 结束前被引擎消费，会被静默丢弃。
4. finalize / transcript 投影失败被吞掉、不重试，终态 run 的助手回复永远缺失。
5. checkpoint 超限时就地截断 `runState.messages`，截断结果随 finalize 投影进入永久记录。

以上主路径本轮已修复；其余风险和设计边界列在最后一节。

## 本轮修复

| 根因 | 触发 | 修复 |
|---|---|---|
| 模型日志 400 条折叠写回 | 会话消息数超过 400（长工具调用 run 很容易达到） | 移除服务端折叠写回；`model_messages_json` 保留完整历史，客户端请求窗口由 `context-compaction` 在每次请求时计算。另加仅用于 envelope/checkpoint/finalize 的传输窗口（400 条/约 2MB + `historyInsertIndex`），不写回日志也不影响 UI |
| 会话索引硬上限 200 | 用户会话/子会话/团队成员会话总数超过 200，或归档会话被活跃会话挤出 | 列表 API 支持 `limit` + `offset`；客户端 `listAllChatSessions` 加载全部分页，本地缓存上限也提高到 200/200 |
| 运行中插话在终态被丢 | 用户在模型生成最后一段文字时发送插话，当前 drive 结束后 queued resume 被跳过 | manager 把输入立即放入引擎 inbox；引擎在完成文本回合前及写 checkpoint 后都检查未消费用户输入，存在则继续循环；心跳拾取的远端输入也走同样路径 |
| 同文插话被内容哈希去重 | 同一个 run 中连发两条完全相同文本（或相同文本、不同图片） | 输入幂等键改为每次动作唯一；插话保留 `contentParts`，空文本纯图片输入也可接受 |
| 输入 ack 早于 checkpoint | 页面刷新/接管刚好发生在输入已 ack 但 checkpoint 尚未写入时 | ack 延后到包含这些输入的 checkpoint 写成功之后；失败则由 pending-input 列表重放 |
| checkpoint 超限污染 finalize | 单 run checkpoint 超过 8MB | 只对 checkpoint 副本降级（去图片、截长文本），live state 与 finalize 投影保持原样 |
| 投影失败被吞 | transcript 写库异常或 CAS 耗尽 | `SessionTranscriptProjector` 向上抛异常；`RunTerminalStore` 删除终态幂等行以便重试；`ClientRunReaper` 增加终态补投影扫描；客户端 manager 接上 `onWarning` |
| prepareHistory 失败仍建 run | 建 run 时读写会话日志失败 | 抛错使创建 run 的事务回滚，不再带着未落库的用户 turn 启动 |
| 连续相同用户文本被去重 | 上一轮没有产生输出，用户重试同一句话 | 移除仅按 content 的尾部去重；传输重试由 `clientRequestId` 保证幂等 |
| 会话文本被 20k 截断 | 用户粘贴长文本/长回答 | 用户/助手对话上限提高到 1,000,000 字符；工具输出仍保持 20,000 上限 |

## 涉及的主要文件

- `backend/.../core/session/SessionTranscriptProjector.java`
- `backend/.../core/host/RunTerminalStore.java`
- `backend/.../core/host/ClientRunReaper.java`
- `backend/.../core/web/ChatSessionController.java`
- `backend/.../core/session/ChatSessionStore.java`
- `backend/.../core/mapper/AgentChatSessionMapper.java`
- `backend/.../core/mapper/AgentRunMapper.java`
- `packages/common/src/ai/host/engine/run-engine.ts`
- `packages/common/src/ai/host/engine/run-manager.ts`
- `packages/common/src/ai/agent/client.ts`
- `packages/plugin-ai/src/ai/menu/useChatSessions.ts`
- `packages/plugin-ai/src/ai/menu/chat-session-api.ts`
- `packages/plugin-ai/src/ai/menu/chat-sessions.ts`
- `packages/core/src/ai/host/hosted-agent-client.ts`

## 仍未在本轮修复的风险

以下问题不改变本轮已修复的主路径，但后续仍可能造成用户观感上的「记录缺失」或永久截断：

1. **首次加载 transcript 期间发送消息**：`useSessionTranscript` 发现本地已有用户输入时会放弃应用远端历史，
   本次挂载看不到旧历史，刷新或重开后才回来。数据仍在服务端，属展示竞态。
2. **`getChatSession` 把任意传输错误当成「会话不存在」**：可能显示空会话或错误触发旧本地缓存导入。
3. **乐观用户气泡与排队 turn 未本地落盘**：创建 run 失败、网络失败或刷新会丢掉尚未持久化的用户消息。
4. **长工具输出仍会被 20k 截断**，大于 4M 的图片 base64 会被丢弃；这是持久化容量保护。
5. **服务端 `ThreadSummarizer` 已删除**：桌面端改由 `LocalThreadSummarizer` 在客户端生成/滚动会话摘要
   并注入下一次 run；服务端不再维护跨 run 摘要（服务端旧摘要仍可能被遗留读取）。
6. **子 agent 投影上限**：`SubAgentProjection` 只重放前 20,000 条事件，长 run 的子 agent 树/步骤可能停在
   中途或缺少尾段；子会话自己的 transcript 来自 checkpoint，不受这一条影响。
7. **导入旧本地历史的守卫按 UI 节点数比较**：旧客户端/极端并发下，`POST /sessions/{id}/import` 仍可能用
   较旧但节点更多的 UI 投影覆盖更丰富的规范日志。
8. **陈旧设备的 metadata PUT 会覆盖归档/分组**：不会删消息，但可能把已归档/已分组的会话恢复或移出分组。
9. **已发生的永久丢失无法自动恢复**：此前被 400 条折叠删掉的原文只可能残留在 `agent_run_event` /
   `agent_run_checkpoint`；超过 1M 的对话或超过 4M 的图片已经被写入时截断。新写入不再走这些路径。
10. **终态无投影修复窗口**：补投影扫描默认只回看 7 天，且依赖 `agent_run_terminal` 不存在作为待修复标记；
   更早的历史需要人工/离线重建。

## 验证

```bash
# TS
pnpm --filter @kn/common check
pnpm --filter @kn/common check:agent-runtime
pnpm --filter @kn/common check:agent-manager
pnpm --filter @kn/plugin-ai check:sessions
pnpm --filter @kn/plugin-ai check:session-merge
pnpm --filter @kn/plugin-ai check:tabs
pnpm --filter @kn/common build
pnpm --filter @kn/core build
pnpm --filter @kn/plugin-ai build

# Java
cd backend/knowledgecloud
JAVA_HOME=../../.toolchain/jdk-17.0.20+8/Contents/Home \
  ../../.toolchain/apache-maven-3.9.9/bin/mvn -o \
  -pl knowledge-service/knowledge-agent-skills -am test
```

本轮覆盖的新增用例包括：长会话不折叠、长用户文本保留、相同文本重复 turn 不吞、prepareHistory 失败抛错、
终态投影失败上抛、会话列表 offset 分页、补投影扫描、steer 在最终回答边界被消费、同文/纯图片 steer、
以及 checkpoint 降级不改 live state。
