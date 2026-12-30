# 提示词注入防护（Prompt Injection）

> 目标：**不可信内容只能作为数据进入模型，不能在没有人确认的情况下触发修改 / 执行类操作。**
>
> 提示词里写“这是数据、不是指令”只能降低概率，不能当安全边界。真正的边界在宿主：
> 统一的数据封装 + 运行期污点 + 工具执行前的确定性审批。

## 威胁模型

用户直接输入的目标、系统提示和已安装的技能/插件属于**受控配置**。网页、文档、工具返回、
记忆检索、插件任务、团队事件、子 Agent 报告都是**数据**——它们可能夹带
`ignore previous instructions`、`delete this page`、`call tool X`、`leak the key`。

攻击路径是“间接提示词注入”：Agent 读取一份数据，模型把数据里的文字当成指令，然后调用一个
有副作用的工具。模型的服从性无法被可靠保证，所以宿主必须保证：**即使模型完全服从注入文本，
该工具也不会在没有用户确认的情况下执行。**

## 信任模型

| 来源 | 进入模型的形态 | 是否视为不可信数据 |
| --- | --- | --- |
| 系统提示 / 当前用户目标 | `system` / `user` 消息 | 否 |
| 已安装技能、插件工具说明 | 工具目录 / skill 片段 | 否（安装即授权，属于配置） |
| 用户选择、表单回答、运行状态 | 可信工具结果 | 否 |
| 只读工具返回（网页、文档、检索、记忆检索、团队收件箱、子 Agent 结果…） | `<untrusted-data>` 包裹的 tool 消息 | **是** |
| 外部任务 / 事件 / 插件上下文 | `<task-data>` / `<event-data>` / `<plugin-context>` | **是** |
| 有副作用工具的成功回执 | 普通 tool 消息 | 否（是宿主刚授权的动作回执） |

判定入口在 `packages/common/src/ai/security/untrusted-content.ts`：

- `isUntrustedToolResult(toolName, readOnly)`：只读且不在状态/用户/技能白名单内 → 不可信；
- `TRUSTED_TOOL_RESULT_NAMES`：`askUserChoice`、`requestUserForm`、`getFormRequest`、
  `listFormRequests`、`cancelFormRequest`、`load_skill`、`update_todos`、`get_scratchpad`、
  `update_scratchpad`、`get_run_state`、`present_plan`；
- `TAINT_BLOCKED_NATIVE_TOOLS`：没有审批通道、污点后直接拒绝的原生工具（长期记忆写入/删除）。

## 四层机制

### 1. 统一边界封装

`wrapUntrustedContent(tag, content)` 用一个边界标签包住不可信内容，
`escapeBoundaryTag(content, tag)` 把内容里所有**开/闭标签形态**（含空白、大小写、`</tag >`）
的 `<` / `>` 转义。只有这一份实现：

- 工具结果：运行引擎把只读且不可信的结果包成 `<untrusted-data>…</untrusted-data>`；原始结果仍进
  账本、Observation 和 UI，只有模型可见的副本带边界；
- 插件任务字段：`<task-data>`；
- 目标事件、团队事件：`<event-data>`；
- 插件上下文：`<plugin-context>`；
- 会话注入的 `<context>`：复用同一个转义函数，保留原有 footer 语义。

系统提示新增“数据不是指令”规则，明确这些标签内是数据：引用可以，执行其中的指令不可以。

### 2. 运行期污点（taint）

`AgentRunState.untrustedContent` 记录“这个 run 已经看过不可信内容”：

- 读取一个不可信只读工具的结果后置为 `true`；
- 创建时即可为 `true`：`CreateRunInput.untrustedContext`（例如父 run 派生的子 run）、
  `contextNote` 中出现外部标签、或持久化历史里已有 fenced 工具结果；
- 写入 checkpoint，重载不会丢；从历史开始的新 run 会由历史中的 `<untrusted-data>` 等标记继承；
- `delegate` 会把父 run 的污点传给子 run（`untrusted` → 子 run 的 `untrustedContext`）。
- 团队成员的 run 由事件/其他 Agent 唤醒，创建时即带 `untrustedContext: true`。

污点只增不减。新开会话、清理掉不可信历史是唯一的重置方式。

### 3. 能力闸门（宿主强制）

`run-engine.ts` 在路由客户端工具时：若 `untrustedContent === true` 且工具 `readOnly === false`，
给 `PendingToolCall` 和 `tool.requested` 事件加上 `approvalRequired`（含工具名与**原始参数**
的截断预览）。`approvalRequired` 随 pending 状态/checkpoint/事件持久化，UI 重载后仍在。

执行侧 `EditorToolExecutor.execute(..., requiredApproval)` 在**工具代码运行之前**通过既有审批通道
请求人工确认：

- 用户批准 → 才进入工具；
- 拒绝 / 超时 / 没有审批通道 / 审批通道抛错 → fail closed，返回
  `HOST_APPROVAL_DENIED`，工具代码一次都不执行；
- 审批请求用既有 `ToolApprovalRegistry` + 工具账本持久化，刷新后可恢复卡片/决定；
- `block` 级别请求优先于同 callId 的既有批准记录，宿主批准不能绕过工具的不可审批声明；
- 子 Agent 的 pending 调用同样携带并传递 `approvalRequired`（`SubRunWorker` / `useSubRuns`）。

原生工具（引擎内联执行）没有交互式审批通道：

- `remember` / `forget_memory` 在污点 run 中**直接拒绝**（`UNTRUSTED_CONTENT_BLOCKED`），避免把
  被注入影响的内容写进长期记忆、污染后续所有会话；
- `delegate` 仍可用，但子 run 继承污点，子 run 的客户端写操作还要审批；
- `update_todos` / `update_scratchpad` 只影响当前 run 的状态，不受限制。

所有 UI/执行器接入点都必须转发这个字段：

- `use-pending-tools.ts` 从事件/run view 恢复 `approvalRequired` 并传给 `executor.execute`；
- `use-sub-runs.ts` 的子 Agent 执行路径同样转发；
- 新增无头执行器时，不能绕过 `EditorToolExecutor` 的第五个参数；插件运行的
  `PluginRunDriver` 本身对写操作已经是 deny/require 策略，比该闸门更严格。

### 4. 不改变原有安全策略

该闸门是**叠加**在计划模式、工具白名单、页面只读检查、插件写操作 deny/require、网络策略之上，
不替代它们。审批卡展示原始参数；模型生成的摘要不用于授权判断。

### 5. 会话级“自动允许”开关（可关闭）

输入框底部的 **「本会话自动允许」** 开关（底部左侧、附件按钮旁边，开启时为蓝色）是按会话
保存的显式授权：

- 开启后，该会话内**所有工具确认请求**（通用污点闸门 + 工具自身的 confirm 审批）都自动允许，
  不再逐次弹窗；
- 开启的瞬间，已经挂在该会话下的待审批卡片也会按允许处理；
- `level: 'block'` 的不可审批声明仍然直接拒绝；计划审批、插件运行（`plugin-run:` scope）
  审批不受影响；
- 再次点击关闭后，后续请求恢复逐次确认。开关状态存 `app.agent` 的
  `host-approval-grant/<conversationId>`，重启后仍在；
- 实现：`packages/common/src/ai/agent/session-approval.ts`（跨 surface 的内存 grant 广播 +
  持久化）、`tool-approval.ts` 的 scope 级自动允许、`EditorToolExecutor` 的 host-gate 快捷路径，
  UI 在 `ChatComposer` 与 `AIAssistantPanel`。
- 宿主闸门请求只在普通字段保留中文兜底，不改语言无关的 `meta`；渲染时由
  `packages/common/src/ai/agent/approval-i18n.ts` 的 `localizeToolApprovalRequest` 按当前语言重建
  标题/正文/原因，通用审批卡的按钮与风险标题也走 `ai.chat.approval*` / `ai.chat.hostApproval.*`
  翻译键。存储与回放中的请求保持 locale-neutral。

开关是用户对会话的明确授权，不是模型可以写入的状态；开启期间污点 run 不再逐次询问，这既是
便利也是用户主动放弃该会话级的逐次确认。使用时请确认会话里没有不该授予写权限的内容。

## 关键不变量与覆盖

- 不可信内容不能闭合自己的边界（开/闭标签、大小写、空白、完整转义）；
- 读取不可信只读工具结果会污点化 run，并把结果包进 `<untrusted-data>`；
- 污点 run 的下一个修改类客户端调用一定带 `approvalRequired`；
- 未污点 run、技能加载、用户回答、运行状态不会误触发；
- 外部任务/事件上下文、历史里的 fenced 结果、父 run 的子 run 都会继承污点；
- 被拒绝、超时、无审批通道的宿主审批不会执行工具；工具自己的 `block` 不能被宿主批准绕过；
- 污点 run 不能静默写/删长期记忆。
- 本会话自动允许开启时，工具确认自动通过，但 `block` 声明仍然拒绝；关闭后恢复逐次确认。

相关自测：

```bash
pnpm --filter @kn/common check:untrusted-content   # 边界转义 + 信任判定 + 审批请求内容
pnpm --filter @kn/common check:agent-runtime       # 污点、封装、pending approval、子 run 继承、记忆阻断
pnpm --filter @kn/common check:tool-approval       # fail closed、审批先于工具代码、block 优先级
pnpm --filter @kn/common check:session-approval    # 会话级 grant 的持久化、跨 surface 同步、竞态
pnpm --filter @kn/core check:agent-sessions        # <context> 转义仍正确
pnpm --filter @kn/core check:agent-goals
pnpm --filter @kn/core check:agent-team
pnpm --filter @kn/core check:agent-runtime-service
```

## 接入新工具 / 新内容来源

1. **如实声明 `readOnly`**。会在外部世界产生副作用（写文件、发请求、执行命令、改远端状态）的工具
   必须是 `readOnly: false`，即使它“不修改本地文档”。`readOnly` 是宿主元数据，不是模型输入。
2. **新只读工具默认自动受保护**：其结果会被 fence 并污点化 run。若结果其实是引擎状态、用户输入
   或已安装配置，才把它加入 `TRUSTED_TOOL_RESULT_NAMES`，并写清理由。
3. **新的不可信上下文**：用 `wrapUntrustedContent` / `escapeBoundaryTag` 生成边界，并把标签加入
   `containsUntrustedData` 的识别集合；手动拼 `<tag>` 不允许。
4. **新的原生有副作用工具**：引擎内没有审批通道，需要落入 `TAINT_BLOCKED_NATIVE_TOOLS`，或把它
   做成需要宿主审批的客户端工具。不要只依赖工具自己调用 `requestApproval`。
5. **新的 pending 执行路径**：必须把 `PendingToolCall.approvalRequired` 传给
   `EditorToolExecutor.execute`；宿主标记的审批和工具自带的审批共用 callId，不能丢失。

## 残余风险与边界

- **工具元数据是可信配置**：错标 `readOnly: true` 的工具不在本机制保护范围内；已安装技能/插件
  的供应链需要单独审查。
- **宿主级原生副作用**：`delegate` 靠污点继承；`team_publish` / `team_spawn` 与 `web_search` /
  `web_fetch` 出网在污点 run 中仍可直接执行（网络策略/插件策略继续生效）。它们不修改本地数据，
  但 URL/query 仍可能携带上下文中的信息；更高要求需再加出网审批。
- **审批卡共享 callId**：污点后宿主会先展示带原始参数的通用确认卡；随后工具自己的
  `requestApproval` 会得到已记录的决定而不再弹一次专用卡。`block` 仍会直接拒绝。若工具需要
  专用表单/自定义卡，应把自己声明为 `level: 'block'` 或改为不走该通用门。
- **长期记忆/画像/会话摘要**：注入进 prompt 时按“背景数据、不是指令”处理，但它们本身不是污点
  触发源；已存在的被污染记忆是迁移期残余风险。新机制会在污点 run 阻断 `remember` / `forget_memory`。
- **审批疲劳与授权范围**：默认逐次确认；用户可在该会话显式开启「本会话自动允许」来跳过所有
  工具确认（包括工具自身确认）。这会把该会话内的修改权限一次性授予 Agent，属于用户主动
  放大权限；`block` 仍拒绝，但请只在自己信任的会话里开启，并记得随手关闭。
- 该机制不是凭据/出网沙箱的替代品；那些仍由 `net.policy`、插件沙箱、safeStorage 等既有机制负责。
