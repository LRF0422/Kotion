# 插件运行时健康与故障隔离（P0）

> 目标：插件普通报错不再导致整个应用白屏或不可用；可归因的故障会被计数，反复失败的第三方插件会被自动停用，用户可一键重新启用。
>
> **这不是安全沙盒。** 插件代码仍然运行在宿主渲染进程的同一个 JS realm 中；详见文末「边界与后续」。

## 行为

1. **故障归因**  
   所有可归因的插件异常都会记录到 `PluginRuntimeHealth`（[plugin-runtime-health.ts](../packages/common/src/core/plugin-runtime-health.ts)）：
   - React 渲染 / 生命周期错误：热更新组件边界（dock、设置、页面渲染器、编辑器气泡/悬浮 UI 等）与路由错误边界。
   - 编辑器节点视图：`@kn/editor` 导出的 `ReactNodeViewRenderer` 现在自动套 `NodeViewErrorBoundary`；插件即使没有显式调用 `withNodeViewErrorBoundary`，单个节点视图抛错也不会再冒泡到应用根边界。
   - 编辑器菜单动作：斜杠菜单、块菜单的 `action`（包一层守卫，错误照原样抛出）。
   - Agent 工具：插件声明的 tool 工厂与 executor。`include` 的宿主实现不计入插件故障。
   - Worker 沙盒：超时、崩溃、未声明能力调用计入 `worker` 故障（见 [PLUGIN_SANDBOX_RUNTIME.md](PLUGIN_SANDBOX_RUNTIME.md)）。
   - 浏览器错误不会被假装成插件错误；未归因的异常仍走原有窗口错误处理。

2. **滑动窗口与隔离**  
   默认 **5 次 / 60 秒**内同一插件故障达到阈值即隔离。故障计数按插件独立，窗口过期自动剔除旧记录。  
   被隔离的插件会被 **从活动插件注册表移除**：
   - 不删除已安装的 bundle、不删除插件配置/密钥；
   - 触发 `PLUGIN_CHANGED { source: 'refresh' }`，路由和停靠面板重新投影；
   - 宿主内置插件（`source: 'system'`）不会被移除，避免把应用壳一起搞坏。

3. **重新启用**  
   隔离事件会弹出可操作提示，点击「重新启用」调用 `PluginManager.retryPlugin(key)`：清除隔离记录并从本地持久化 bundle 重新安装。失败时提示用户重新安装。  
   显式安装 / 更新（`installBundle`、`installPlugin`、插件开发台热更）也被视为一次重试，会自动解除该插件隔离。

4. **跨重启**  
   只有「被隔离」这一决定持久化到 StorageService 的 `app.plugin-health` / `quarantine` 键；故障次数是会话级的。启动时：
   - `init()` 和 `restoreBundles()` 跳过已隔离插件；
   - 工作区就绪后显示隔离提示，提供重新启用入口。

5. **主进程能力**  
   `ipcMain.handle` 统一经 `guardIpcHandler`（[ipc-guard.ts](../apps/desktop/src/main/ipc-guard.ts)）包装：失败时带 capability 名记录日志并继续以 rejected invoke 返回。没有加全局超时——等待用户/长传输的能力（`oauthWait`、`dialog.*`、SSH/pty）不能一刀切。

## 相关文件

| 文件 | 作用 |
| --- | --- |
| `packages/common/src/core/plugin-runtime-health.ts` | 故障窗口、隔离状态、持久化适配、事件订阅 |
| `packages/common/src/core/plugin-hot-component.tsx` | 组件错误边界向健康登记上报 |
| `packages/common/src/core/PluginManager.ts` | 隔离后移出活动集、启动跳过、`retryPlugin`、动作/工具守卫 |
| `packages/core/src/components/PluginErrorBoundary.tsx` | 路由级边界上报与重试 |
| `packages/core/src/App.tsx` | 为健康登记配置 StorageService 持久化 |
| `packages/core/src/Layout.tsx` | 隔离提示 / 重新启用入口 |
| `apps/desktop/src/main/ipc-guard.ts` | 主进程能力异常归因 |
| `packages/editor/src/components/NodeViewErrorBoundary.tsx` | 插件节点视图统一错误边界 |

## 自测

```bash
pnpm --filter @kn/common check:plugin-health
```

覆盖：滑动窗口、按插件隔离、隔离后停止计数、重新启用、持久化读写、显式重装解除隔离、从持久化 bundle 恢复、菜单动作错误归因。

## 边界与后续

P0 解决的是「可捕获的异常」：

- **不能**阻止同步死循环、OOM 或渲染进程崩溃——插件仍在同一渲染进程内。
- **不能**阻止插件修改全局对象、DOM、样式或读取宿主内存；这不是安全边界。
- Tiptap 扩展本体（事务 / schema）仍运行在编辑器进程内；目前只隔离其 UI 组件、节点视图和菜单动作。节点视图的自动边界目前只做容器隔离，没有携带 pluginKey 归因。
- 插件 service 方法尚未逐个包装归因；它们应在 P1 迁入 Worker / utilityProcess。
- 长时间挂起的插件调用尚无 per-capability 预算；后续按能力单独定义。

下一阶段（P1 / P2）的分级模型见 [PLUGIN_SANDBOX_PLAN.md](PLUGIN_SANDBOX_PLAN.md)（第三方插件后台逻辑进 Worker/utilityProcess，UI 进独立 WebContents / 沙盒 iframe，内置插件保持进程内）。
