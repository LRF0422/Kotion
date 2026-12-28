# 插件沙盒化演进计划（P0 → P2）

## 现状（P0 已完成）

插件 bundle 通过 `<script>` / `blob:` URL 加载到宿主渲染进程，与宿主共享 `window`、DOM 和 preload 能力。P0 已加入**故障隔离**，见 [PLUGIN_RUNTIME_HEALTH.md](PLUGIN_RUNTIME_HEALTH.md)：

- 按插件归因渲染、菜单动作、Agent 工具异常；
- 5 次 / 60 秒达到阈值自动移出活动集（保留安装包与配置）；
- 隔离状态跨重启持久化，用户可从提示重新启用；
- 主进程能力 handler 统一异常归因。

P0 只是让普通异常不拖垮应用，不是安全边界：死循环、OOM、全局污染仍会影响宿主。

## P1 首期已落地

已实现 Worker 沙盒通道，详见 [PLUGIN_SANDBOX_RUNTIME.md](PLUGIN_SANDBOX_RUNTIME.md)：

- 插件用 `PluginConfig.sandbox.tasks` 声明无状态、自包含的后台 handler；
- 渲染端通过宿主 core service `pluginSandbox.run(handler, input)` 调用，handler 引用用于归属判定；
- 每个插件一个可终止 Web Worker；默认 30s 超时，超时/取消/崩溃/越权都会终止 Worker；
- `ctx.fetch` / `ctx.call` 走宿主能力代理，当前仅放行 `http.request`（桌面经主进程网络策略）；
- 运行时故障（超时、崩溃、越权）接入 P0 健康登记与隔离；
- 第一个迁移对象：网易云音乐插件的搜索、歌曲详情、API 连通性测试。
- 第二个迁移对象：API Client 插件的请求构造与 `http.request` 执行。
- `ctx.storage` 插件作用域 KV 已加入能力白名单（`storage.get/set/delete`），宿主按插件 key 绑定命名空间。
- 桌面端新增 process lane：任务声明 `runtime: 'node'` 时由每个插件独立的 Electron utilityProcess 执行（当前代理 `http.request`）；网易云音乐与 API Client 已切到该通道，Web/不支持的环境回退 Worker。

仍待完成：更多插件迁移、更多能力白名单与参数审计、有状态长任务、加密身份与 P2 UI 沙盒。

## 恢复兜底（已落地）

在 P2 之前先补了渲染进程恢复路径，详见 [SAFE_MODE_RECOVERY.md](SAFE_MODE_RECOVERY.md)：主进程监听 `unresponsive` / `render-process-gone`，提供「重新加载」与「以安全模式重新加载」；安全模式只加载宿主内置插件，用户可从提示退出。

这解决的是「插件 UI 把渲染进程拖死/崩溃后如何回到可用状态」，不等于 UI 隔离；P2 仍是下一步的大块工作。

## 目标模型：分级信任

| 插件类型 | 运行位置 | 说明 |
| --- | --- | --- |
| 宿主内置（plugin-main / AI / 文件管理等） | 渲染进程内，受信任 | 依赖 Tiptap、路由与宿主 UI，保持进程内 |
| 第三方 / 商店插件（逻辑） | Web Worker 或 Electron `utilityProcess` | 可终止、可重启；能力经宿主 broker + 权限校验 |
| 第三方 / 商店插件（UI） | 独立 `WebContentsView` / 沙盒 iframe | 独立 JS realm 与 DOM，通过 RPC 调用宿主能力 |
| 第三方编辑器扩展 | 暂时不开放或仅允许受信任插件 | ProseMirror 依赖宿主 DOM/事务，无法直接 iframe 化 |

不追求「所有插件都沙盒化」，否则会破坏现有编辑器与 UI 集成，且需要重写全部插件生态。

## P1：逻辑沙盒

1. 定义后台能力契约：生命周期、RPC、序列化、取消、超时、错误类型。
2. 将插件 service、定时任务、网络/文件处理、Agent 工具实现迁入 Worker / utilityProcess。
3. 宿主侧 `capability broker`：权限声明（网络/存储/剪贴板/DOM/编辑器等）在调用点强制执行，而不是只在审核页展示。
4. 崩溃恢复：进程退出 / 超时 → 只终止并重启该插件的 worker；连续失败沿用 P0 的隔离策略。
5. 迁移优先级：plugin-ai 的后台 provider、bilibili/netease 等网络型插件；编辑器和路由相关 UI 暂不迁移。

关键约束：Worker 无 DOM，utilityProcess 独立 Node 环境；当前 `window.__KN__` 全局注入的 API 需要改为显式 RPC 模块。

## P2：UI 沙盒

1. 插件 API 主版本升级（当前 `PLUGIN_API_VERSION = 2.3.0`），新增：
   - 插件入口声明运行模式（in-process / worker / sandboxed-ui）；
   - 消息协议（request/response/event，带版本与超时）；
   - 权限声明与宿主能力代理。
2. 第三方插件的路由、停靠面板、设置页或嵌入视图运行在独立 WebContents / 沙盒 iframe：
   - 共享主题 / i18n 通过 RPC 注入；
   - 宿主 UI 组件通过白名单远程渲染或打包进沙盒；
   - 插件不能直接访问 `window.__KN__`、preload API、宿主 store。
3. 只对通过审核/声明兼容的插件启用沙盒 UI；内置插件继续走现有 KPlugin 贡献点。
4. 安全加固顺带项：宿主窗口 `sandbox: false` / `webSecurity: false` 需由 API 代理或自定义协议替代后收紧；该事项独立评估，不与 P0 混做。

## 验收标准

- 插件抛错 / 异步失败 / 工具失败：只影响该插件，其他功能可用（P0 已覆盖普通异常）。
- 插件死循环或 worker OOM：宿主可响应，插件 worker 被终止并可重启（P1）。
- 第三方 UI 崩溃：独立容器消失，宿主导航与其他插件不受影响（P2）。
- 权限声明与实际调用一致；未声明能力被拒绝并记录审计日志（P1/P2）。

## 不在本轮范围

- 宿主主进程自身崩溃恢复；
- 完整的插件签名 / 供应链安全；
- 把内置编辑器插件迁出渲染进程。
