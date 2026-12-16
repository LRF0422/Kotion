# 插件 Agent 运行时（P0.1）

> 状态：**已落地（P0.1）**。契约 `packages/common/src/ai/plugin-agent/runtime.ts`，
> 宿主实现 `packages/core/src/ai/runtime/agent-runtime-service.ts`。
> 上层方案见 [AGENT_MULTI_AGENT_RUNTIME_PLAN.md](AGENT_MULTI_AGENT_RUNTIME_PLAN.md)。

## 一句话

插件现在有三条调用 Agent 的路：

- **`capabilities.invoke`**：直接执行某个工具，不经过 LLM，不烧 token；
- **`run` / `ask`**：发起一次受控的 `host=client` Agent 运行，拿到事件流和最终答复；
- **`tasks.publish`**：把外部系统任务（GitHub issue / 邮件 / 构建失败）交给 Agent 后台处理，
  只有需要用户决策时才通知。

工具目录按最小权限裁剪：只能用自己的工具 + 宿主 `@kn/plugin-main` 的只读工具，写入型工具默认拒绝。

## 快速开始

```tsx
import { usePluginAgentRuntime } from '@kn/common'

function MyPluginPanel() {
    const runtime = usePluginAgentRuntime('my-plugin')

    const search = async () => {
        if (!runtime) return
        const result = await runtime.capabilities.invoke('searchPages', {
            query: '本季度 OKR',
            limit: 10,
        })
        if (!result.ok) console.warn(result.error)
        else console.log(result.result)
    }

    const summarize = async () => {
        if (!runtime) return
        const answer = await runtime.ask({
            prompt: '把下面这些页面总结成三条结论',
            context: { pageIds: ['p1', 'p2'] },
            tools: 'own+readonly',
            // 默认 deny：写入型工具会返回 APPROVAL_REQUIRED，而不是挂起。
            // 有审批界面时改成 'require'。
            approval: 'deny',
        })
        console.log(answer.status, answer.text)
    }

    return <button onClick={search}>搜索</button>
}
```

非 React 代码：

```ts
import { resolvePluginAgentRuntime } from '@kn/common'

const runtime = resolvePluginAgentRuntime('my-plugin')
const answer = await runtime?.ask({ prompt: '...' })
```

`pluginKey` 是插件的注册键（不是展示名）。

## 能力目录策略

| `tools` | 插件能用的工具 |
|---|---|
| `own` | 只用自己的工具 |
| `own+readonly`（默认） | 自己的工具 + 宿主 `@kn/plugin-main` 的只读工具 |
| `string[]` | 显式列出的工具；只允许自己的工具或宿主只读工具，**其他插件的工具（即使只读）也会被拒绝** |

额外规则：

- `scope` 只接受 `workspace` / `any`；`page` 工具不会进入插件运行（当前没有文档目标）。
- `askUserChoice` / `requestUserForm` / `present_plan` / `load_skill` / `focusArtifact` 不会进入
  插件运行（无聊天面板可承载）。
- 同名工具：插件自己的声明优先。
- 目录在创建 run 时冻结，和普通 run 一致。

## 审批与安全

- `capabilities.invoke` 默认只允许只读工具；写入型需要显式 `approval: 'require'`，
  会进入宿主全局审批通道（`toolApprovals`）。没有界面处理时 **fail closed**。
- `run` 默认 `approval: 'deny'`：模型调用写入型工具时立刻收到 `APPROVAL_REQUIRED` 工具错误，
  不会挂在无人处理的审批卡上。插件确有审批界面时传 `approval: 'require'`，才会进入
  `toolApprovals` 并等待用户决定。
- 审批按 `callId` 幂等；run 结束/取消会清掉该 run 的待审批。
- 运行记录带插件 key（`contextNote`），但目前还没有服务端 `initiator` 列（P1）。
- 这是**契约/配额边界，不是安全沙箱**：插件代码同进程，理论上仍可直接 import client。

### 审批收件箱

宿主在右下角挂了一个全局「插件请求审批」收件箱，显示所有 `plugin-run:` /
`plugin-invoke:` 作用域的待审批。插件也可以自己渲染：

```ts
const pending = runtime.approvals.list()
const unsubscribe = runtime.approvals.subscribe(() => redraw())
runtime.approvals.decide(callId, { allowed: true })
```

- `list()` 只返回**本插件**的待审批；别的插件不能 `decide` 你的请求。
- 审批按 `callId` 幂等；批准后工具才执行，拒绝会作为工具错误回到模型。
- 切换聊天会话**不会**再自动拒绝审批；run 停在后台等待，审批仍在收件箱里，
  回来或直接在收件箱处理都可以。未处理的审批仍受 registry 的超时约束。

## 外部任务（第三方系统 → Agent）

插件可以把外部系统的工作交给 Agent 在后台处理，而不是让用户先打开聊天：

```ts
const task = await runtime.tasks.publish({
    source: 'github',
    type: 'issue.opened',
    title: `#${issue.number} ${issue.title}`,
    summary: issue.body?.slice(0, 300),
    payload: { number: issue.number, title: issue.title, labels: issue.labels },
    dedupeKey: `issue-${issue.number}-${issue.updated_at}`,
    priority: 'normal',
    instructions: '先只读分析并给出处理建议；要评论或改标签前必须问用户。',
    // tools: 'own+readonly', approval: 默认 require（写入走审批）
})
```

宿主会：

1. 建任务记录（`queued`）并启动一个后台 run；Agent 用该插件的工具 + 宿主只读工具处理；
2. 能独立完成的直接完成，任务变 `done`，结果存在 `task.result`；**不打断用户**；
3. 需要用户选择/授权/补充信息时，Agent 调 `requestUserDecision`，任务变
   `waiting_decision`，右下角「Agent 待你处理」收件箱出现问题与选项；
4. 用户回答后，宿主把答案作为后续输入，在**同一会话**里继续跑，任务回到 `running`。

每个插件最多 **2** 个任务 run 并发（和该插件的普通 `run` 共用预算），超过的排队；
需要审批/决策的任务会释放/占用一个槽位。桌面端进入 `waiting_decision` 或产生审批时，
会尝试系统通知；Web 只有应用内「Agent 待你处理」收件箱。

每个任务是一个**独立会话**：标题为 `source · title`，归入会话列表的「外部任务」分组，
**run 一创建就出现在列表里**，运行中也可以点开查看。

聊天界面把这类会话识别为**只读跟随（follow-only）**：
- 只订阅事件、展示过程和工具卡片；
- 不执行前端工具、不发送 turn、不取消审批（这些都由后台 task driver 拥有）；
- 输入框替换为提示：需要决策时请在「Agent 待你处理」里回答。

这样既能看到任务处理过程，又不会出现两个执行者抢同一批工具。

```ts
runtime.tasks.list()
runtime.tasks.get(taskId)
runtime.tasks.subscribe(task => updateRow(task))
runtime.tasks.cancel(taskId)
runtime.tasks.answer(taskId, { optionId: 'reply' })   // 也可以 { text: '...' }
```

任务记录里不保存完整 `payload`（只在 prompt 里用并截断），公开字段是
`{ id, source, type, title, summary, status, result, decision, runId, conversationId }`。

任务 run **不是团队 run**：服务端通过 `skipTeamBinding` 跳过常驻团队的提示与工具，
也不占用团队 coordinator 的唤醒名额，避免外部任务被当成用户聊天。

### 决策协议

Agent 通过 `requestUserDecision` 提问：

```json
{
  "question": "要回复这个 issue 吗？",
  "context": "建议回复：已修复，将在下个版本发布。",
  "options": [
    { "id": "reply", "label": "回复" },
    { "id": "ignore", "label": "忽略" }
  ],
  "allowFreeText": true
}
```

- 有 `options` 时用按钮；`allowFreeText`（默认 true）时也可自由输入。
- 同一任务同时只有一个待回答决策；重复提问返回已有 `decisionId`。
- 调用后宿主会**停止当前 run**（不会让模型继续猜），任务进入 `waiting_decision`；
  用户回答后在同一个任务会话里继续。

## 运行生命周期

```ts
const handle = await runtime.run({ prompt: '...' })

for await (const event of handle.events) {
    // text.delta / tool.requested / run.suspended / run.completed ...
}

const answer = await handle.result
// answer: { runId, conversationId, text, status, finishReason?, error?, usage? }
```

- `run()` 创建 run 后立即返回；`ask()` = `run().result`。
- `events` 从 seq 0 开始（含重放），终态后关闭；不消费也不会阻塞执行。
- `cancel(reason)` 取消；`steer(message)` 在安全边界折入当前 turn。
- 每个插件默认最多 **2** 个并发 run；超过会抛 `TOO_MANY_RUNS`。
- 目前只支持默认 Agent；传其他 `agentId` 会抛 `AGENT_NOT_FOUND`（多 Agent 是后续阶段）。

## 当前边界（P0.1）

| 边界 | 说明 | 后续 |
|---|---|---|
| 默认 Agent | 只有一个 `default` 身份 | P1/P2 接 `agent_profile` |
| 无文档目标 | 页面工具不进入目录 | 加 `documentTarget` 后再开放 |
| 只传工具，不传技能 | 插件技能的 prompt 片段暂未接入 run | P0.2 接 `skills` / `load_skill` |
| 不支持 delegate | 模型若调用子 agent，run 会以 `PLUGIN_AGENT_DELEGATION_UNSUPPORTED` 失败 | 给插件 run 配 child worker |
| 无 `publish` / 事件订阅 | 事件驱动入口还没接 | P3 事件总线 v2 |
| 无持久配额/审计 | 只有进程内并发限制 | P1/P4 |
| 审批/决策 UI | 全局「Agent 待你处理」收件箱 + `runtime.approvals` / `runtime.tasks` | 后续可加插件自定义卡片 |
| 任务持久化 | 进程内任务中心（重启丢失） | 服务端收件箱/恢复 |
| 桌面通知 | 决策/审批会尝试 `desktop.notifications`；Web 只有应用内收件箱 | 更细的通知偏好/免打扰 |

## 自测

```bash
pnpm --filter @kn/common check:plugin-runtime
pnpm --filter @kn/core check:agent-runtime-service
```

后者用 esbuild 打包一个脚本化 client（`create → stream → tool → resume → terminal`），
不依赖浏览器。纯策略检查覆盖目录裁剪、同名优先级、跨插件拒绝、上下文转义和输入钳制。