# Agent 本地优先实现审计（2026-12-25）

- 范围：`packages/common/src/ai`、`packages/core/src/ai`、桌面端 Agent 宿主接线
  （`apps/desktop/src/main/{ipc,index,files,capabilities}`）、本地模型传输与密钥配置。
- 方法：按运行引擎、本地状态/会话、模型传输、工具/插件、目标/团队、桌面接线拆成多路
  只读审查；对可复现问题先写最小复现，再修复并补自检。现有自检全部通过后，再做一轮
  交叉复审。
- 环境：2026-12-25，桌面端单窗口本地工作区；服务端 Agent loop/状态 API 已移除。

## 本轮修复

### 运行与本地状态

- `delegate` 子 run 改为独立会话：不再把父会话标记成“自己的子 agent”，父子投影不再
  互相覆盖；子 run 继承父 run 的原生工具策略，并剥离仅属于团队运行的工具。
- 本地 run 状态随事件前进：`run.created`/步骤/文本/工具事件写入 `RUNNING`，
  `tool.completed` 不误清空等待工具状态；审批后的挂起 run 在 checkpoint 已无挂起
  状态时能恢复为 `RUNNING`，不会再永久停在 `SUSPENDED`。
- 事件/checkpoint/输入 ack 成功写入会续租；claim 按 host+device、takeover 与
  cooldown 判断，终态 run 拒绝再次 claim；关闭的非终态 run 可被 20s 孤儿恢复重新认领。
- 重放不再在 20,000 条事件处静默截断；终止事件里的错误码/错误文本/结束原因会落盘到
  本地 run，重启后视图仍可解释失败原因。
- 输入幂等键：不同挂起计划的审批决策不再共用同一个键；工具调用 id 在 run/step 内
  合成，provider 复用显式 call id 时也会重映射，避免旧结果/旧审批被错误复用。
- 事件批次上限降到本地存储单值上限以下；工具执行前的 intent marker 在 SQLite / 子
  run worker 中先 `flush` 再执行，避免写入只在队列里就产生副作用。
- 兼容遗留的 `create/<id>` 悬空指针：重试时自愈而不是永久 `RUN_NOT_FOUND`。

### 会话、记忆与画像

- 会话写入统一串行键；删除/清空使用 `deleteLargeValue`，大 transcript 的 chunk 不再泄漏。
- transcript 增加 generation：清空/删除/导入/新 run 会推进 generation，晚到的
  finalize 不能复活被清掉的内容；重复 finalize 幂等；finalize 只追加本轮产出，不覆盖
  当前历史前缀。
- 每轮上下文、记忆、画像、会话摘要注入前转义 `<context>` 边界；单条记忆限制 4,000
  字符，注入时再按行/总量截断。
- 画像证据在落库前做密钥样式脱敏并截断到 50 字符；抽取水位线只增不减，清空/删除/导入
  会话会清除水位线；清除/导入会话时同步清理本地记忆水位。

### 定时目标 / 团队 / 事件

- cron 的下一次时间使用真实时间推进，DST 回拨时不会算出早于 `after` 的时间；
  星期范围 `0-7`、`1-7`、`MON-SUN` 正确解析。
- 目标事件遵守 `deadlineAt`；到期的 event 目标会阻塞并关闭未决事件；`tick()` 在仅发生
  状态变化（截止、退避、失败、事件重试）时也通知 UI。
- `resumeGoal` 不再重置尝试次数/上一条错误；`createGoal` 的 maxActive 检查与写入同一
  串行化事务。
- 本页保存的 `page.document.changed` 事件在本地优先路径补 `spaceId`，按 space 过滤的
  事件目标可以命中。
- 团队 tick 会用状态解析器结算仍然停留在 RUNNING 但实际已终态的存储记录，并重试之前
  失败的成员完成通知；根 run 绑定前会先看当前 live 状态，终态不会写入 RUNNING。

### 模型直连与密钥

- OpenAI/Anthropic 流在缺少终态标记的 EOF 上返回可重试错误，不再伪装成正常 `finish`；
  200 非 SSE 响应同样报错。
- 工具调用索引补齐显式 index / id 映射，缺失时挂到最近打开的调用；Anthropic usage 的
  `promptTokens` 计入 cache read/create。
- 增加连接超时与流空闲超时（默认 60s / 180s），取消仍保持静默；提前结束会取消响应流；
  fetch 禁止跨源重定向，避免自定义认证头被转发。
- 密钥读取/写入区分“钥匙串不可用”和“探针失败”；`secret.set/remove` 结果被检查，
  不可解密条目视为不存在；废弃的敏感 provider headers 不再明文落盘，认证统一走 apiKey。

### 工具、插件与桌面接线

- 读图不再把用户 Bearer token 发给任意图片 URL；远程图片无凭据加载，拒绝本机/内网
  字面地址与不支持协议。
- 原生工具增加 `nativeToolPolicy`（all/state/none）：Ask 模式与插件运行不再被偷偷注入
  web/memory/delegate/team 等能力；受限自定义 Agent 只保留 run-state 工具；未在本次
  目录里提供的原生工具即使被模型点名也会被引擎拒绝。
- 插件 run/ask 永不绑定常驻团队；任务标题/摘要/来源/类型与 payload 一并放进转义的数据
  信封；`saveCustomAgent` 的显式 `readOnly:false` 生效；审批记录按 scope 隔离。
- 桌面文件存储根目录不可写时不再在创建窗口前抛出；`background.*` 调度器在页面重载/
  导航时释放；Agent SDK 恢复缓存在非持久存储下改用共享内存 store；单实例锁保证同一
  本地数据库只有一个主进程写者。

## 验证

- `pnpm --filter @kn/common check`：通过（含新增 `check:image`）。
- `pnpm --filter @kn/core check`：通过。
- 专项：`check:local-llm`（71）、`check:agent-manager`（45）、`check:agent-runtime`
  （141+）、`check:agent-goals`（46+11）、`check:agent-team`（32+6）、
  `check:agent-sessions`（34）、`check:agent-memory`（35）、`check:tool-approval`、
  `check:plugin-runtime`、`check:plugin-agent`、`check:agent-runtime-service`。
- 类型检查：`@kn/common` 的 `tsc -p tsconfig.json --noEmit` 通过；`apps/desktop/src/main/index.ts`
  单独类型检查通过。桌面端 `tsconfig.node.json` 仍有既存的 `electron.vite.config.ts` 引用
  `packages/ui/src/boot/splash-source.ts` 的 file-list 错误，与本次改动无关。
- `pnpm check:agent-host-only` 通过。

## 已知边界（非本轮新增缺陷）

- `LocalAgentState.createRun` 在 session 历史已写、run/幂等键尚未落盘之间崩溃时，重试
  会重新追加这一轮用户消息（幂等键本身会自愈，不会永久卡死）。
- 删除/清空会话不会级联删除该会话的终态 run / event / tool-call 记录；这些内部记录
  仍占用本地存储并保留正文。会话本身与模型日志已删除且不会被晚到 finalize 复活。
- 本地状态仍是渲染进程内按 run 串行，没有跨进程 SQLite CAS；桌面端通过单实例锁避免
  两个主进程同时写，两个同进程多窗口写者不在当前产品的窗口结构内。
- 远程图片的 SSRF 防护基于 URL 字面量；DNS 重绑定或公网 URL 重定向到内网无法在浏览器
  fetch 层完全封死（LLM 侧已禁用重定向）。
- 模型传输对可重试错误只标记 `retryable`，未自动循环重试；运行失败仍由 UI/用户重试。
