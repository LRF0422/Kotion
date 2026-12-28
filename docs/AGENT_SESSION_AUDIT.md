# Agent 会话审计（对话式）

在任意 Agent 对话中只读地审计某个 Agent 会话：会话列表里的 **审计会话** 入口会新建一个对话，
把目标会话的 ID 与标题写进预填提示词；用户发送后，审计 Agent 通过只读工具读取目标会话并继续追问。

## 入口

- `/ai` 左侧会话列表：每个会话行（含归档、团队成员/子 Agent）的 **审计会话** 图标。
- 侧边 dock 的会话历史下拉（`SessionSwitcher`）：同样提供 **审计会话** 图标。
- 对话方式：也可以在任意 Agent 对话里直接说“审计会话 `<标题或 ID>`”，由 Agent 先调用
  `listAgentSessions` 定位。

点击入口后会新建标题为 `审计：<目标标题>` 的会话，并把 `{{title}}` / `{{id}}` 带入预填提示词；
提示词不会自动发送，用户可以补充审计重点后再发送（例如“重点看权限和失败原因”）。

## 工具（`@kn/core`，只读，`scope: any`）

| 工具 | 作用 |
|---|---|
| `listAgentSessions` | 列出当前用户可见的会话元数据（默认排除当前审计对话与已归档会话），按标题/ID 过滤 |
| `readAgentSession` | 分页读取投影 transcript：`outline` 快速浏览，`detail` 深入单条消息；返回 `nextFrom` / `hasMore` |
| `searchAgentSession` | 在消息正文、推理、中间步骤、工具参数与结果中字面搜索，返回消息 `index` 与片段 |

格式化/裁剪/搜索/统计逻辑在
`packages/core/src/ai/tools/session-audit-format.ts`，不依赖 React 或网络模块；
`session-audit-tools.ts` 只负责 HTTP 客户端调用与工具声明。

输出预算刻意控制在单个工具结果约 9–10k 字符内（客户端上下文压缩器在请求超预算时会把 12k
以上的工具结果裁剪为头尾）。`readAgentSession` 使用 `nextFrom` 续读；不要跳过未读区间，也不要假定被截断的内容已看到。

## 声明与技能

- 实现由 core 在启动时注册：`registerCoreAgentTools()` → `createSessionAuditTools()`。
- `packages/plugin-ai` 通过 `agent.include` 声明这三个工具，并提供
  `packages/plugin-ai/src/ai/session-audit-skill.ts`（技能 `Agent Session Audit`）：
  指导模型先定位、先 outline 再 detail、引用消息序号、区分“已证实/无法证实/推断”，
  并只读审计、不把结论写回目标会话。

## 数据来源与边界

读取的是 `GET /api/agent/v1/sessions/{sessionId}` 返回的 **UI 投影**，不是原始
`model_messages_json`：

- 不包含系统提示词、注入的隐藏上下文（记忆/画像/每轮 `<context>`）与运行事件；
- 工具步骤的状态、耗时与 token 用量在 UI 投影里可能缺失/统一为 success；
  只能从结果文本推断，不能因此断言“工具成功/失败”；
- 读取结果会裁剪推理、中间步骤、工具参数/结果，且会脱敏 `accessToken` / `password` /
  `authorization` 等字段，并只报告图片数量，不传输图片 data URL；
- 审计不会修改目标会话；工具只读。

## 验证

```bash
pnpm --filter @kn/core check:session-audit
pnpm --filter @kn/plugin-ai build
```
