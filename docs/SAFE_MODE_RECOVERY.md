# 安全模式与渲染进程恢复

Worker 沙盒（P1）只能隔离不依赖 DOM 的插件逻辑。仍在宿主渲染进程里的插件 UI、编辑器扩展如果造成死循环或进程崩溃，需要最后一层恢复机制：

- **主进程监听**浏览器窗口的 `unresponsive` 和 `render-process-gone`；
- **`unresponsive`** 持续 4 秒后弹出原生恢复对话框；
- **`render-process-gone`**（非正常退出，且应用不是在退出中）立即提示；
- 对话框提供：
  - 等待（仅无响应时）；
  - 重新加载（保留当前 URL 和会话状态）；
  - 以安全模式重新加载（`knSafeMode=1`，停用第三方插件）。
- 安全模式下的渲染进程：
  - `main.tsx` 只加载宿主内置系统插件（生产为 systemPlugins；开发也会跳过 bundled 可选插件）；
  - `Layout` 跳过 `pluginManager.init(remote)` 和 `restoreBundles()`，不恢复本地已安装 bundle；
  - 显示「已进入安全模式」提示，附带「退出安全模式」按钮（移除查询参数并重新加载）。
- 正常重新加载会保留当前模式：已经处于安全模式的页面不会因为点「重新加载」而悄悄重新启用第三方插件。

## 设计说明

- 安全模式通过渲染 URL 上的 `knSafeMode=1` 表达，路径/query/hash 原样保留，所以崩溃或卡死时所在的 SPA 路由不会丢失。
- 主进程始终存活，因此原生对话框不依赖已卡死/崩溃的渲染进程。
- 应用退出中（`before-quit` 之后）的 renderer 退出不触发恢复提示，避免退出时误弹窗。
- 安全模式是**会话级**的：退出应用后正常重启会重新加载插件。若需要跨重启持久安全模式，可复用 P0 的隔离状态（`app.plugin-health`）扩展。
- 恢复会重新加载页面；未保存的编辑器状态是否保留取决于应用已有的持久化/草稿机制，不做额外承诺。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `apps/desktop/src/main/index.ts` | 窗口事件监听、恢复对话框、安全模式 URL 重载 |
| `apps/desktop/src/main/renderer-recovery.ts` | 安全模式 URL 的纯函数规则（可单测） |
| `apps/desktop/src/main/renderer-recovery.check.ts` | URL 规则自测 |
| `apps/desktop/src/renderer/src/main.tsx` | 安全模式只加载系统插件 |
| `packages/core/src/Layout.tsx` | 安全模式跳过插件恢复、显示退出入口 |
| `packages/core/src/locales/resources.ts` | 安全模式中英文文案 |

## 自测

```bash
pnpm --filter @kn/desktop check:renderer-recovery
```

覆盖：安全模式参数识别、保留路径/query/hash、重复参数去重、移除安全模式参数、非法 URL 退化。

## 与 P2 的关系

安全模式是**恢复兜底**，不是 UI 沙盒：

- 它不能让单个插件 UI 独立崩溃，也不阻止死循环先把渲染进程卡住；
- 它保证主进程仍能提供恢复路径，并允许用户以停用第三方插件的方式回到可用状态；
- 真正的 P2 仍需把第三方插件的路由/面板/设置页移入独立 WebContents 或沙盒 iframe，使单个插件 UI 的崩溃不牵连同屏的其他插件。
