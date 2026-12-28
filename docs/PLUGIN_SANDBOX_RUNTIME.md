# 插件沙盒运行时（P1）

P1 为**不需要 DOM 的插件逻辑**提供了可终止的 Worker 执行通道。它把「插件后台逻辑」从宿主渲染线程搬到一个独立的 JS realm，能力调用由宿主代理；超时、取消、Worker 崩溃都会终止 Worker，并接入 P0 的插件隔离。

> 不是完整安全沙盒。见文末「边界」。

## 使用模型

插件在 `PluginConfig.sandbox.tasks` 中声明任务：

```ts
// 必须是自包含函数：宿主执行的是 handler.toString()
export async function searchSongsTask(
  input: { apiBaseUrl: string; keywords: string },
  ctx: PluginSandboxContext,
) {
  const response = await ctx.fetch(
    input.apiBaseUrl.replace(/\/+$/, '') + '/search?keywords=' + encodeURIComponent(input.keywords),
  )
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return await response.json()
}

export const neteaseSandbox: PluginSandboxConfig = {
  tasks: {
    searchSongs: {
      handler: searchSongsTask,
      permissions: ['http.request'],
      timeoutMs: 20_000,
    },
  },
}
```

渲染端通过宿主服务运行，**传入声明时使用的同一个 handler 引用**：

```ts
const sandbox = resolveOptionalService('pluginSandbox')
const result = await sandbox.run(searchSongsTask, { apiBaseUrl, keywords })
```

`pluginSandbox` 是宿主注册的 core service（`App.tsx`），不是插件自己创建的。宿主根据 handler 函数引用在所有活动插件声明的任务中查找归属，因此插件不需要猜自己的 registry key，也不能运行一个未声明的函数。

## 运行时行为

| 项目 | 行为 |
| --- | --- |
| 隔离单位 | 默认每个插件 key 一个 Web Worker；声明 `runtime: 'node'` 且桌面宿主的进程通道可用时，改为每个插件 key 一个 utilityProcess |
| 任务状态 | 无状态：每次调用把 handler 源码与输入发送进 Worker，不保留模块级闭包/单例 |
| 入参/返回值 | 必须可结构化克隆（`postMessage` 约束） |
| 默认超时 | 30s；任务可声明 `timeoutMs`，调用方可覆盖；上限 120s |
| 超时/崩溃 | 立即 `terminate()`，所有在途调用 reject；计入 `PluginRuntimeHealth` 的 `worker` 故障 |
| 调用方取消 | `signal` 中止会终止该插件 Worker，reject 为 `AbortError`，**不计**插件故障 |
| 任务自身抛错 | 作为普通 rejection 返回，不默认计入故障（可能是上游 API/业务错误） |
| 权限违规 | 调用未声明能力 → Worker 收到 `SandboxPermissionError`，计为 `worker` 故障 |
| 清理 | 插件卸载/隔离/删除时自动终止并释放 Worker；下次调用按新插件代码重新创建 |

超时/崩溃/越权达到 P0 的窗口阈值（默认 5 次 / 60s）后同样触发隔离、卸载持久化 bundle 保留、UI 提示重新启用。

## 桌面进程通道（`runtime: 'node'`）

桌面端在 Worker 之外还有一条更强的隔离通道：每个插件 key 一个 Electron `utilityProcess`（独立 Node 进程）。任务的 `runtime` 声明为 `'node'` 且宿主提供进程通道时使用它；宿主没有该通道（例如 Web）或权限声明超出该通道能力时，自动回退到 Worker。

- 进程通道当前只代理 `http.request`；`ctx.storage` 仍留在 Worker 通道。
- 进程通道在主进程侧再次校验每个任务的权限声明；越权调用会终止该插件的整个 utility process 并标记为插件故障。
- `http.request` 直接复用主进程已有的 handler 与网络策略，不绕过 SSRF 检查。
- 超时、取消、卸载/隔离都会杀死进程；主进程先 `kill()`，约 1 秒后仍未退出则用 `SIGKILL` 兜底。
- 进程退出后，同一插件下一次调用会重新创建进程。
- 渲染进程通过 host-internal 的 `sandbox.node.*` 通道调用；插件-facing 的 `knDesktop.invoke` 不会暴露这些通道。

进程通道的 runner 脚本在运行时写入 `userData/plugin-sandbox/node-runner.mjs`，避免 `app.asar` 内的文件被 `utilityProcess.fork` 加载时的限制。任务 handler 在一个 `node:vm` 上下文中运行，没有 `process` / `require` / 直接网络；但 `node:vm` 不是加固的安全边界，进程通道的定位是故障隔离，不是恶意代码沙箱。

## Worker 内提供什么

`PluginSandboxContext`：

- `ctx.fetch(input, init)`：浏览器 `fetch` 风格的最小实现。桌面端经 `http.request` 宿主能力，因此走主进程网络策略，不再受渲染端 CORS 限制；返回 `ok/status/statusText/headers/text()/json()`。
- `ctx.call(capability, params)`：直接调用已声明且被宿主允许的能力。当前白名单：`http.request`、`storage.get`、`storage.set`、`storage.delete`。
- `ctx.storage.get/set/delete(key)`：插件作用域内的持久 KV；宿主导入时按插件 key 绑定 `plugin.<key>` 命名空间，Worker 不能指定别的命名空间。任务权限分别声明 `storage.get` / `storage.set` / `storage.delete`。
- `ctx.log(...args)`：转发到宿主 logger（`[plugin-sandbox:<pluginKey>]`）。
- `ctx.signal`：宿主取消/超时时中止。

Worker 全局里的直接 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`importScripts` 被替换为抛错函数；handler 只拿到宿主注入的 `ctx.fetch`。handler 以 `new Function` 在该 Worker realm 内求值，`fetch` 等名字被参数遮蔽。

**handler 必须自包含**：不能引用模块导入、模块级常量或其他闭包变量（编译/压缩后这些引用在 Worker 中不存在）。需要的能力必须通过参数或 `ctx` 传入。

## 已迁移插件

### 网易云音乐

- 新增 `packages/plugin-netease-music/src/services/netease-tasks.ts`：`searchSongsTask`、`getSongDetailTask`、`testApiConnectionTask` 全部搬入 Worker，声明 `http.request` 权限。
- `netease-client.ts` 变成薄门面，保留原有 `searchSongs/getSongDetail/testApiConnection` 签名；组件代码无需改动。
- 插件配置增加 `sandbox: neteaseSandbox`。
- 原先在渲染端直接 `fetch` 的请求现在走 `ctx.fetch → host http.request → 主进程网络策略`。
- 三个任务声明 `runtime: 'node'`，桌面端由 utilityProcess 执行。

### API Client

- 新增 `packages/plugin-api-client/src/services/request-tasks.ts`：请求头解析、方法处理和 `http.request` 调用进入 Worker（`sendRequest` 任务），权限 `http.request`，超时 60s。
- `ApiRequestBlock` 不再直接 `useDesktop().invoke('http.request')`，改为调用 `pluginSandbox.run(sendApiRequestTask, …)`；按钮可用性与错误提示改为检查沙盒服务。
- Worker 返回主进程完整响应（`status/statusText/headers/bodyText/bodyBytes/durationMs`），组件继续用原字段写回节点属性。
- 任务声明 `runtime: 'node'`，桌面端由 utilityProcess 执行，Web/旧宿主回退 Worker。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `packages/common/src/core/plugin-sandbox.ts` | Worker 宿主、bootstrap 脚本、协议、超时/取消/故障、能力代理 |
| `packages/common/src/core/plugin-sandbox.check.ts` | 宿主协议、真实 bootstrap VM、Manager 集成测试 |
| `packages/common/src/core/PluginManager.ts` | 任务归属查找、`runSandboxTask`、卸载释放 Worker |
| `packages/common/src/core/PluginManager.ts`（`KPlugin.sandbox`） | 插件任务声明 |
| `packages/common/src/core/PluginManager.ts` / `types.ts` | `pluginSandbox` core service 契约 |
| `packages/core/src/App.tsx` | 注册 `pluginSandbox` 服务 |
| `packages/core/src/desktop/plugin-sandbox-node.ts` | 渲染端进程通道适配器（host-internal 通道） |
| `apps/desktop/src/main/plugin-sandbox/node-manager.ts` | 主进程 utility 进程生命周期、超时/限权/结果协议 |
| `apps/desktop/src/main/plugin-sandbox/runner-source.ts` | 写入 userData 的进程 runner 源码 |
| `apps/desktop/src/main/plugin-sandbox/index.ts` | Electron `utilityProcess.fork` 与 IPC 接线 |
| `apps/desktop/src/main/ipc.ts` / `preload/index.ts` | host-internal `sandbox.node.*` 通道；不暴露给插件-facing API |
| `packages/plugin-netease-music/src/services/netease-tasks.ts` | 首个迁移后的任务实现 |
| `packages/plugin-api-client/src/services/request-tasks.ts` | 第二个迁移：API Client 请求构造与执行 |

## 自测

```bash
pnpm --filter @kn/common check:plugin-sandbox
pnpm --filter @kn/desktop check:sandbox-node
```

覆盖：
- 正常任务结果与 Worker 复用
- 已声明能力代理、未声明能力拒绝并计故障
- `ctx.storage` 能力代理及其插件作用域（host 适配器收到的 pluginKey 由宿主决定）
- 不支持的权限声明在启动 Worker 前拒绝
- 超时终止 + 重启、取消不计故障、硬崩溃终止
- **真实 bootstrap 脚本在 Node VM 中执行**：`ctx.fetch` 经能力代理拿到 JSON、`globalThis.fetch` 被禁用
- Manager 集成：handler 归属查找、执行、卸载时终止 Worker、卸载后拒绝调用
- 进程通道：真实 runner 在 Node 子进程中运行，验证能力代理、任务错误、越权终止、超时、重启与 dispose

## 边界

- **同一渲染进程**：Worker 崩溃/超时可以通过 `terminate()` 隔离，但自身没有独立进程级资源限制；Worker 仍可分配大量内存（没有堆上限）。
- **进程通道**：桌面端 `runtime: 'node'` 的插件逻辑与宿主不在同一进程，OOM/同步死循环不会冻结渲染进程；但 utilityProcess 仍是本机 Node 进程，进程内 `node:vm` 不是安全沙箱，且每条通道当前只支持 `http.request`。
- **不是权限安全模型**：能力授权基于插件声明的任务权限；handler 归属按函数引用确定，没有加密的插件身份。能拿到其他插件 handler 引用的代码理论上可执行其任务。
- **Worker 全局仍可访问 IndexedDB 等浏览器存储 API**；这不是完整浏览器沙盒。
- **handler 源码在运行时求值**，因此不能用模块闭包/导入，也不适合预先打包好的独立 worker bundle；后者需要 P2 的构建与消息协议改造。
- **内置编辑器扩展/UI 组件仍在宿主渲染进程**，不属于 P1；P0 的错误边界继续覆盖它们。
- 长任务/有状态后台服务需要后续的持久 Worker 生命周期与 per-capability 预算，不在本切片。

## 下一步

1. 迁移更多纯逻辑插件（网络 API 客户端、解析/转换类任务），继续用 handler 引用声明。
2. 按需扩展能力白名单（`storage.secret*` 等）并为每个能力加参数校验与权限审计。
3. 评估 Electron `utilityProcess` 作为更高安全级别后台 lane：与 Worker 共用 `PluginSandboxService` 契约、RPC 协议与权限模型。
4. P2：插件 API v3 的独立 UI 容器、身份令牌与消息协议。
