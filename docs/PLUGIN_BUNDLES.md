# 插件 bundle 本地持久化

本地优先桌面端不再依赖服务端下发的“已安装插件列表”才能在重启后加载插件。用户安装的
插件代码落在客户端自己的 SQLite，离线启动也能恢复。

## 存储

- 实现：`packages/core/src/storage/plugin-bundle-store.ts`（`LocalPluginBundleStore`）
- 契约：`packages/common/src/core/plugin-bundle.ts`（`PluginBundleStore`）
- 命名空间：`app.plugin-bundles`（桌面端 StorageService 的 `app.db`）
- 每条记录包含：
  - `code`：插件 UMD/JS 代码
  - `pluginKey` / `name` / `version` / `versionId`
  - `source`：`dev`（插件开发台本地构建）或 `installed`（市场/远程产物）
  - `sourceLabel`（dev 的项目根）、`css`、`resourcePath`、`integrity`、`desktopOnly`
- 代码可能很大：通过 `packages/core/src/ai/host/large-value.ts` 的 `setLargeValue` /
  `getLargeValue` / `deleteLargeValue` 分块写入，主键只放一个小 manifest；卸载会清理分块。
- 写入/删除在 store 内串行，避免“卸载很快、重装也很快”时删除操作覆盖新 bundle。

## 生命周期

| 动作 | 行为 |
|---|---|
| `PluginManager.installBundle(bundle)` | 激活成功后保存 bundle；插件开发台热更新会覆盖同一 `pluginKey` 的记录 |
| `PluginManager.installPlugin(input)`（远程安装） | 激活成功后额外 fetch 同一 artifact；有 `integrity` 时校验 SRI；校验通过后以 `source: installed` 保存 |
| `PluginManager.restoreBundles()` | 启动时读取持久化 bundle 并安装；不重新写回 store；已由宿主/远程插件占用的 key 跳过 |
| `PluginManager.uninstallPlugin(name)` | 从注册表移除、异步删除持久化记录，并清理本地插件配置/凭据 |
| `PluginManager.listPersistedBundles()` | 列出本地持久化 bundle 的 code-free 元数据（含未激活/恢复失败的副本） |
| `PluginManager.removePersistedBundle(pluginKey)` | 只移除未激活的持久化副本；激活中的插件必须卸载 |
| `PluginManager.init(...)` | 自己不读 bundle store；由 Layout 在 init 后调用 `restoreBundles()` |

启动顺序（`packages/core/src/Layout.tsx`）：

1. `pluginManager.init([])` 装载宿主内置插件（不查服务端安装列表）；
2. `pluginManager.restoreBundles()` 恢复本地安装的 bundle；
3. 失败项与 init 失败一起交给 plugin-boot 报告（toast + 日志），不阻塞工作区启动。

恢复后的 `dev` 构建仍按 dev 语义在后续 `init([])` 中保留；`installed` 记录只要服务端列表没有
声明该 key，也按 runtime-local 保留。若服务端列表显式包含同一 key（例如公共分享的查看器
列表），服务端版本优先。

## 远程安装的校验与降级

- 原有 script-tag 加载和 SRI 校验保持不变；持久化时再 fetch 同一 URL 的字节并校验同一
  `integrity`，因此存进 SQLite 的副本与浏览器执行/校验过的产物一致。
- fetch/校验失败不会回滚已激活的插件，只日志说明“本次可用但未持久化”。这种情况需要
  用户下次联网重新安装才能保证重启后加载。
- 本机制启用前只在会话内安装过、或仅存在于服务端“已安装列表”的插件没有本地 bundle 记录；
  本地优先改造不做云端数据回填，需要从市场重新安装/更新一次。
- 插件市场/Shop 已降级为登录后可用的可选云能力：未登录时 `/plugin-hub` 与侧栏插件入口
  显示本地插件管理（设置 → 本地插件也可用），不会调用服务端市场接口。bundle 持久化解决
  “安装后离线重启仍加载”；安装新插件的云市场仍需登录。

## 离线管理

- 设置 → 工作空间 → 本地插件：列出当前激活的非 system 插件，显示来源（市场安装/本地开发/
  内置）、版本和 desktopOnly，并可卸载；同时列出本地已保存但**未激活**的 bundle（恢复失败或
  尚未恢复），可单独移除后重新安装。
- 未登录时访问 `/plugin-hub` 显示同一个本地管理视图；登录后才挂载 Shop 及其市场路由。
- 卸载会从注册表、`app.plugin-bundles` 删除 bundle，并清理插件配置行与加密凭据；激活中的插件
  不能走 `removePersistedBundle`，必须卸载。

## 测试

```bash
pnpm --filter @kn/core check:plugin-bundle-store
pnpm --filter @kn/common check:plugin-bundle-persistence
pnpm --filter @kn/common check:plugin-hot-swap
```

- `check:plugin-bundle-store`：小/大 bundle 往返、分块、卸载清理、坏记录跳过、save/remove 顺序。
- `check:plugin-bundle-persistence`：installBundle 持久化、重启恢复、installed 跨 re-init 保留、
  卸载删除、未激活 bundle 列表/移除（激活中的插件拒绝）、卸载清理配置、远程安装持久化、
  SRI 不匹配不持久化、restore 不重复写入。
