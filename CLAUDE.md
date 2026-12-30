# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Knowledge Repo is a monorepo-based knowledge management platform with a plugin architecture. It consists of web, desktop (Electron), and landing page applications sharing core packages.

## Essential Commands

```bash
# Development
pnpm dev                    # Start all apps in dev mode (Turborepo)
pnpm desktop:dev            # Start Electron desktop app
pnpm room-server:dev        # Start collaboration WebSocket server (port 1234)

# Building
pnpm build                  # Build all packages
pnpm build:core             # Build specific package (also: build:ui, build:editor, build:ai, etc.)
pnpm desktop:package:win    # Package desktop app for Windows (also: :mac, :linux)

# Code Quality
pnpm lint                   # Lint all packages
pnpm format                 # Format with Prettier

# Utilities
pnpm ui:add [component]     # Add shadcn/ui component
pnpm clean:packages         # Clean all dist directories
```

## Architecture

### Monorepo Structure

- **apps/desktop/** - Electron desktop app using electron-vite (**the product**; the web app was removed)
- **apps/landing-page/** - Next.js marketing site
- **packages/core/** - Application core with plugin system
- **packages/editor/** - Tiptap 3.x rich text editor integration
- **packages/common/** - Shared utilities, types, HTTP client, logger
- **packages/ui/** - shadcn/ui component library
- **packages/room-server/** - Hocuspocus collaboration server

### Package Responsibilities (Important!)

**packages/core** - 核心功能，被所有应用和插件依赖：
- `src/ai/` - AI Agent 系统（工具发现、技能系统、Provider）
- `src/components/` - 核心 UI 组件
  - `Skills/` - AI 技能管理 UI（SkillManager, SkillCard 等）
  - `settings/` - 全局设置对话框（SettingDlg）
  - `MessageBox/` - 消息提示组件
- `src/hooks/` - 核心 React Hooks
- `src/store/` - Redux 状态管理
- `src/services/` - 核心服务（`upload/` 断点续传、`file/` 文件服务）。**服务实现归宿主**：`fileService`、
  `uploadTaskService` 由 core 在 `App.tsx` 的 `coreServices` 注册，插件（含 file-manager）只通过
  `useFileService()` 调用，不要在自己的 `services` 里再注册同名服务（ServiceRegistry 会拒绝）。
  文件选择器弹窗属于插件 UI，内核通过 `@kn/common` 的 `setFileSelectorImpl` 桥调用。
- `src/context/` - React Context（如 MobilePageHeaderContext）
- `src/storage/` - 存储服务装配（选择后端并注册 `storage` 服务）+ 旧 localStorage 迁移

**packages/common** - 基础工具，被所有包依赖：
- `src/core/PluginManager.ts` - 插件管理器
- `src/core/editor.ts` - 编辑器类型定义（ExtensionWrapper）
- `src/core/desktop/` - 桌面能力契约（**按域拆分**：`capabilities.ts` 能力名 / `contract.ts` 参数结果 / 每域一个模块；
  `desktop-bridge.ts` 只是 re-export）。`catalog.ts` 是能力目录（每条能力的摘要/门禁/调用式/示例），
  插件开发台的 `listDesktopCapabilities` / `getDesktopCapability` 读它；加能力必须同步它，
  `pnpm --filter @kn/common check:desktop-capabilities` 会检查 union/preload/主进程 handler/catalog 四方对齐。
  模块划分与能力域对照见 [docs/DESKTOP_CAPABILITIES.md](docs/DESKTOP_CAPABILITIES.md)
  - `ssh.*` 在主进程用 `ssh2` 提供远程执行 / **交互式 pty 终端（流式）** / **SFTP 目录能力** /
    **本地端口转发（`ssh -L`）与 SOCKS5 动态代理（`ssh -D`）**：
    过网络策略 + 每个主机在本次运行内首次需用户确认（开终端、开隧道会单独写明），主机密钥在认证**之前**校验
    （`known_hosts` 含 hash 形式 + TOFU 记住）。**隧道是独立授权类别**：`-L` 按「主机 + 目标地址」、`-D` 按「主机」授权；
    监听端口只绑 `127.0.0.1`，隧道独占一条 SSH 连接（不进连接池），全局最多 8 条、每条最多 64 个并发转发连接，
    保持到插件关闭 / 撤销主机 / 退出应用。**宿主不接收也不保存任何凭证**（认证走 ssh-agent 与默认密钥）。
    只接受密码的机器用 `ssh.credentials*`（明文只进不出，落盘走 safeStorage）；**宿主只提供接口，凭据界面由插件实现**。
    打包时 `ssh2` 由 `scripts/prepare-ssh-deps.cjs` 物化进产物。详见 [docs/SSH.md](docs/SSH.md)。
  - 通用能力组（`apps/desktop/src/main/capabilities/`，**宿主只给原语，不给协议客户端**）：
    `net.socket*` 原始 TCP/TLS 字节流（插件自己实现 IMAP/SMTP 等协议，**没有 `mail.*`**）、
    `shell.*` 系统浏览器 + `127.0.0.1` 回环 OAuth 回调、`storage.secret*` 插件级 safeStorage 加密 KV、
    `notification.*` 系统通知与角标、`background.*` 主进程持有的定时器、
    `http.request` 的二进制响应（`responseType` / `bodyBase64` / `charset`）。
    出网一律走 `net.policy.*`，新目标/新来源首次使用前弹窗确认。
    详见 [docs/DESKTOP_CAPABILITIES.md](docs/DESKTOP_CAPABILITIES.md)，
    自测 `pnpm --filter @kn/desktop test:capabilities:electron`。
- `src/storage/` - 存储契约 + 通用 KV 引擎 + 内存/localStorage 后端
- HTTP 客户端、Logger、工具函数

**packages/plugin-main** - 主应用插件，提供页面路由：
- `src/pages/` - 应用页面（SpaceDetail, PageEditor 等）
- 只放应用级别的页面和路由逻辑
- **不要放核心功能组件**（如设置、AI 技能等应该在 core）

**packages/plugin-ai** - AI 功能插件：
- AI 聊天界面
- AI 文本/图像生成扩展
- **不包含 AI Agent 核心逻辑**（Agent 核心在 core/ai）

### 判断功能放置位置的原则

| 功能特征 | 放置位置 |
|---------|---------|
| 被多个插件使用 | packages/core |
| 全局设置/配置 | packages/core/components/settings |
| 基础 UI 组件 | packages/ui |
| AI Agent 核心逻辑 | packages/core/ai |
| 特定编辑器扩展 | packages/plugin-xxx |
| 应用页面路由 | packages/plugin-main/pages |
| 工具函数/类型 | packages/common |

### 本地存储（重要）

应用与插件都用 **`@kn/common` 的 `StorageService`** 读写本地数据，不要直接写 localStorage：
桌面端由主进程 SQLite 实现（`storage.*` 能力），Web 端回退 localStorage。
用 `useStorage()` / `useStorageScope(namespace)` / `resolveStorage()`；插件命名空间用
`pluginStorageNamespace(pluginKey)`，应用用 `app.<area>`。

详细语义、打包与原生模块 ABI 注意事项见 **[docs/STORAGE.md](docs/STORAGE.md)**。
改动存储契约时，`packages/common/src/storage/storage.check.ts` 与
`apps/desktop/src/main/storage/sqlite-store.check.ts` 的用例要一起更新。

### Local-first 领域数据（Space / Page / Block）

桌面端把 **Space / Page / Block / 页面文档** 存进**自己的 SQLite 文件**
`<storage root>/domain.db`（独立 `user_version`，schema v1–v3；KV 在 `app.db` /
`plugins/*.db`，互不影响），渲染端通过 `spacePageService` 端口读写（端口没有变）。
**本地库是唯一权威：不登录、不联网也能完整使用，领域数据不上云**：

- App 注册 `createLocalFirstSpacePageService({ localOnly: true, isSyncEnabled: () => false })`：
  读只查本地库，写只落本地、**不写 outbox**，`createPage/createSpace` 用本地 id；
- **不登录也能启动**：`Layout` 用 `pluginManager.init([])` 装载内置插件，不再查服务端安装列表，
  也不再把没有 token 的用户重定向到 `/login`；
- **本地页面不连接协作房间**：编辑器按 `service.localFirst` 渲染、跳过 WebSocket provider，
  始终走整文档 reconcile；`createPage` 会种下一条本地文档（rev 1），reconcile 落本地并返回
  本地 rev；`applyPageOperations` 在本地模式下返回 `stale` 促使编辑器改走 reconcile（本地库
  没有服务端 op reducer）；
- **设置 → 工作空间 → 本地数据**只展示本地库信息；同步开关与会员门槛已从应用路径移除
  （`LocalFirstSyncControl` / `SyncEngine` 代码仍在，但不再装配给应用）；
- Web 端已移除；本地库不可用时（第一次 `LOCAL_STORE_UNAVAILABLE`）整体退回纯 HTTP 的
  `createSpacePageService()`；
- **已本地化**：页面/块搜索、标签、评论、活动、模板、反向链接/空间图谱（文档保存时派生
  `blocks` 索引；页面树在 `localOnly` 下视为完整；新工作区自动创建个人空间）。
- **文件**：本地 `files.db` + blob + `knfile://` 协议；fileService 与 file-manager 的
  file-center API 都走本地适配（`file.*` 能力组）。
- **AI 运行账本**：`LocalAgentState`（`app.agent` 命名空间，桌面 SQLite）承载
  run/事件/lease/checkpoint/input；`HostedAgentClient` 始终使用本地状态（无存储时内存），
  不再回退 HTTP state API；服务端 agent 状态 HTTP 控制器已删除。
- **AI 模型直连**：`packages/core/src/ai/local-ai-config.ts` + `ai/host/local-llm-transport.ts`
  在 设置 → 账号 → AI 模型 配置 Provider 后直接流式调用厂商；支持 OpenAI-compatible
  `/chat/completions` 与 Anthropic Messages `/v1/messages`（Claude），设置面板可选协议。
  API Key 走 `storage.secret*`（系统钥匙串），不可用时才明文落本地。未配置 Provider 时
  直接给出本地错误，不再回退后端 LLM 代理；模型目录只来自本地 Provider，服务端
  `ModelController`/`fetchModels` 后端回退已删除。
- **AI 会话**：`LocalAgentSessions`（`ai/host/local-agent-sessions.ts`）把会话元数据、
  canonical model log、UI 投影、会话分组存 `app.agent`。`HostedAgentClient` 覆盖 session
  方法，`createRun` 本地拼装历史（模型日志 + 当前轮 + 稳定技能/延迟工具目录 + context），
  `finalizeRun` 把 run model log 投影回会话（`__context__*` 块对 UI 不可见）；
  delegated child 的 `systemPrompt` 冻结为子会话首条 system 消息。run/session 大值分块存
  `__large/`，绕开单值 2 MiB 限制。
  - per-turn context 现在包含客户端 `contextNote`、本地长期记忆（user/space/page，top 5）、
    已同意画像（confidence ≥ 55，top 6，最多 600 字符）与本地会话摘要。
  - 会话摘要：根 chat run completed 后由 `LocalThreadSummarizer` 生成/滚动（默认每 6 条新增可见消息），
    存 `app.agent` 的 summary key，下一次 run 以【本次会话的近期进展（会话记忆）】注入；
    清空/删除/导入会话时会清理摘要。
  - `HostedAgentClient.getThread` / `listActiveRuns` 也查本地 session/run（含 chunked run 的
    chunk-aware 读取），刷新后的活动 run 发现、接管与 orphan recovery 不再打 `/threads`、`/runs`。
  - 内联 AI（translate/polish 等 `noTools` run）通过配置好的宿主客户端走本地 run/本地 LLM；
    这类运行不建 chat session、不注入 root 记忆。
  - 会话索引、分组、transcript 全部由 `LocalAgentSessions` 承载；localStorage 只保留
    活动会话 id、打开的 tab、折叠状态等视图偏好。
- **AI 工具调用账本**：`LocalAgentToolCalls`（`ai/host/local-agent-tool-calls.ts`）把
  started / 重试 / completed / failed / uncertain / approval request / decision 存 `app.agent`；
  `HostedAgentClient` 覆盖 `/runs/{id}/tool-calls/*`，审批卡片跨刷新恢复、中断判断都走本地。
  结果/参数/审批负载沿用后端上限（args 32 KB、result 16 KB、approval 16 KB），
  避免单条记录撑爆存储；本地 journal 继续作为执行幂等与恢复的快速缓存。
- **Agent SDK 恢复缓存**：`SqliteAgentRunStore`（`ai/agent/sqlite-persistence.ts`，`app.agent-run`）
  承接 SDK 的 run 句柄/工具结果崩溃恢复缓存；同步接口由内存视图满足，写入经队列表写回
  SQLite（write-behind）。首次桌面启动把旧的 `agentcore:run:*` / `agentcore:tool-results:*`
  localStorage 数据迁入并在写入成功后删除；权威 run/tool 状态仍是 `LocalAgentState` /
  `LocalAgentToolCalls`。自测 `pnpm --filter @kn/core check:agent-run-store`。
- **AI 记忆 / 画像**：`LocalAgentMemory`（`ai/host/local-agent-memory.ts`）把长期记忆存
  `app.memory`、画像 trait + consent 存 `app.profile`；`HostedAgentClient` 覆盖
  `/memory` 与 `/profile` API，设置 → 记忆管理 / 我的画像、starter suggestions 和原生
  `remember/recall_memory/forget_memory` 都走本地。画像支持本地自动抽取：
  root chat run completed 后由 `HostedAgentClient` 触发 `LocalProfileExtractor`，使用同一个本地
  LLM；只有开启 consent、至少 2 条可见消息且新增消息达到阈值才运行。抽取结果经过维度白名单 /
  敏感词硬闸、证据校验与置信度合并；用户锁定 trait 不被覆盖，用户删除的 trait 留墓碑，
  重置/退出画像会清理抽取水位与墓碑。服务端画像表与 API 已移除。
- **AI 常驻团队**：`LocalAgentTeams`（`ai/host/local-agent-team.ts`，`app.team`）把 team /
  member / event / run 存 SQLite；团队存在时 `HostedAgentClient` 把 root chat 绑定为
  coordinator 或成员会话，`team_spawn/publish/inbox` 走本地总线，`tickTeam` 每 20s 本地唤醒。
  成员会话写 `LocalAgentSessions`（`session_kind=team_member`，父会话是创建它的 chat）。
  团队是 opt-in：未创建团队时所有 chat 仍是普通 root run；连接器/ingest token 暂不支持。
- **AI 本地目标**：`LocalAgentGoals`（`ai/host/local-agent-goals.ts`，`app.goal`）保存
  goal/attempt；Goals tab 无需登录即可见，可新建、立即运行、暂停/恢复/取消；`HostedAgentClient`
  为每次尝试创建本地 chat 会话/run，终态后本地验收（`run_completed` 确定性，`text` 走同一个
  本地 LLM）。当前支持 `once`/`manual`/`interval`/`cron`/`event`。
- **插件配置**：桌面默认使用 `StorageServicePluginConfigStorage`（`app.plugin-config`）；
  配置行只保存脱敏投影，`apiKey` 等凭据通过 `storage.secret*`（safeStorage）加密；
  服务端插件配置 API 不再是桌面默认存储。卸载插件或移除未激活的持久化 bundle 时会清理
  配置行与加密凭据。
- **插件 bundle**：本地安装的 bundle 存 `app.plugin-bundles`（StorageService/SQLite，大值走
  分块存储），重启后由 `PluginManager.restoreBundles()` 恢复，卸载时删除。远程安装会另拉取
  一份代码并用 SRI 校验后持久化，因此离线也能加载。未登录时 `/plugin-hub` 显示本地插件
  管理，设置 → 本地插件也可离线查看/卸载，并列出/移除恢复失败或未激活的持久化副本；
  登录后才加载服务端插件市场。详见 **[docs/PLUGIN_BUNDLES.md](docs/PLUGIN_BUNDLES.md)**。
- **可选云模块**：成员/邀请/分享协作已从 `SpacePageService` 拆出为 `SpaceCloudService`，
  宿主注册为 `spaceCloudService`（复用 remote transport），UI 用 `useCloudSpaceService()`。
  未登录时用户菜单显示「本地工作区 / 登录」，设置隐藏 Subscription / Member，
  页面分享、空间成员 tab、团队空间成员面板、首页「与我共享」与消息中心入口隐藏；登录后恢复。
  插件市场（Shop）也按登录态降级：未登录只显示本地插件管理，登录后才加载云市场。
  AgentAutomation 本地可用（本地目标与团队）。
  本地 `SpacePageService` 不再暴露 members/collaboration/shares。
  应用内登录/注册入口（用户菜单、账户设置）打开 `AuthDialog` 对话框，不跳独立页面；
  `/login`、`/sign-up` 路由只保留给旧链接/邀请回退。退出登录、修改密码、离开组织、
  401/过期会话都留在本地工作区，不再强制跳 `/login`。旧 token/会话过期只清除可选云身份。
  自测 `pnpm check:local-auth`。
- **后端清理**：服务端 `ThreadSummarizer`、画像抽取/存储/API（`ProfileExtractionService`、
  `ProfileExtractor`、`ProfileInjector`、`ProfileStore`、`UserProfileController` 及实体/mapper）
  已删除；Goal 的 `GoalService`/`GoalEvaluator`/`GoalScheduler`/`GoalController`、`AgentGoal*`
  实体/mapper 与 `Goal*Test` 也已删除；agent 状态 HTTP 控制器（AgentHost/ChatSession/
  SessionGroup/SessionTask/ToolCall/Form/BgTask/EditorAgent/RunDiscovery）、对应的
  host/supervisor/session/task/bgtask/state/memory/run-event 服务与测试已删除；服务端
  `LlmClientFactory`/`LlmGateway`/`/llm/stream`/`ChatEndpoint`/`ModelController`、
  `SavedSkill*`/`RemoteSkill*`、`ContextManager`/`Context*`、`ToolGateway`/工具注册、
  `RunStore`/`CheckpointStore`/`core/run` 类，以及 `AgentSavedSkill`/`AgentRunCheckpoint`
  实体/mapper 也已删除。仅保留 `AgentRunEntity`/`AgentLlmCallEntity`/`AgentModelPriceEntity`
  及其 mapper 给用量/订阅读取历史数据、无状态 WebTools，以及账号/会员/协作/插件市场等可选云。桌面端本地画像、
  本地目标与本地 run/tool 状态的唯一实现。
- **仍留在 localStorage 的桌面协调键**：Agent SDK 的跨标签锁心跳（`agentcore:lock:*`，Web Locks
  的兼容回退）、`HostedAgentClient` 的 host/device id、AI Assistant 的编辑器会话 id 等；
  run 句柄/工具结果恢复缓存已迁到 `app.agent-run`。这些不是核心数据，详见
  **[docs/STORAGE.md](docs/STORAGE.md)**。

要点：**dirty 行不被干净的 upsert 覆盖**；**临时 id 换绑是原子的且按主键逐行更新**；
**树完整性看 `pageTree.synced.<spaceId>` 标记而非"有没有行"**；**墓碑 `deleted` 是本地状态**；
本地模式下 outbox 不增长。

详细语义、离线矩阵、限制与测试见 **[docs/LOCAL_FIRST.md](docs/LOCAL_FIRST.md)**；
改动契约时 `packages/common/src/domain/space-page/local-store.ts`、
`packages/core/src/desktop/space-page-bridge.ts`、
`apps/desktop/src/main/domain/types.ts`、`apps/desktop/src/preload/index.ts` 四处要同步。


### 路由缓存 / Keep-alive（重要）

壳层（`packages/core/src/Layout.tsx`）用 `<RouteCacheOutlet />` 代替 `<Outlet />`：离开页面时
不卸载页面组件树，回来直接复用（类似 Vue `<keep-alive>`）。槽位按路由 pattern 区分，桌面 5 /
移动端 3 个，LRU 淘汰。

**看不见的页面仍然挂载**，所以页面里 document/window 级监听、定时器、移动端 header 注册必须用
`@kn/common` 的 `useRouteCacheActive()` 判断可见性；"回到页面再刷新"用
`useOnRouteCacheActivated()`。单个路由要退出缓存：`RouteConfig.keepAlive = false`。
完整语义、排障开关与已知边界见 **[docs/ROUTE_CACHE.md](docs/ROUTE_CACHE.md)**；
逻辑自测 `pnpm --filter @kn/core check:route-cache`。

### Plugin System

Plugins extend functionality and are loaded dynamically. Each plugin exports:
```typescript
export const yourPlugin: Plugin = {
  name: 'pluginname',
  extensions: [...],  // Tiptap extensions
  components: [...]   // React components
}
```

Key plugins:
- **plugin-ai/** - AI text/image generation, chat (DeepSeek, Claude)
- **plugin-bitable/** - Multi-dimensional tables (Table, Kanban, Gallery, Gantt)
- **plugin-excalidraw/** - Hand-drawn diagrams
- **plugin-drawio-v2/** - Professional diagrams
- **plugin-mermaid/** - Text-based diagrams
- **plugin-mindmap-canvas/** - Mind mapping

### Global Namespace

The application uses `window.__KN__` for global state scoping.

### Real-time Collaboration

Powered by Hocuspocus (WebSocket-based). Server runs on port 1234 by default.

## Technology Stack

- **Build**: Turborepo, Vite 5, Rollup 4, electron-vite
- **Frontend**: React 18, TypeScript 5, Tailwind CSS 3, shadcn/ui
- **Editor**: Tiptap 3.x (headless rich text editor)
- **State**: React-Redux, React Router 6
- **AI**: Vercel AI SDK with DeepSeek and Anthropic providers
- **Desktop**: Electron with electron-builder

## Environment Variables

Copy `.env.example` to `.env.local`. Key variables:
- `VITE_API_BASE_URL` - Backend API gateway
- `VITE_COLLABORATION_WS_URL` - WebSocket server URL
- `VITE_AI_IMAGE_API_KEY` - AI image generation key

## Package Workspace

Uses pnpm workspaces with `workspace:*` protocol. Shared configs in:
- `packages/eslint-config/` - ESLint rules
- `packages/typescript-config/` - TypeScript settings
- `packages/rollup-config/` - Rollup bundling

## AI Skills System

AI 技能系统位于 `packages/core/src/ai/skills/`，支持：

### 技能来源
- **内置技能** - `skills/built-in/` 预设技能
- **示例技能** - `skills/examples/` 可安装的示例
- **SkillsMP 市场** - `skills/skillsmp/` 集成 skillsmp.com（145,000+ 技能）
- **自定义技能** - 用户创建或从 URL/JSON 导入

### 关键文件
```
packages/core/src/ai/skills/
├── skill-registry.ts      # 技能注册和持久化
├── use-skill-registry.ts  # React Hook
├── skillsmp/              # SkillsMP 市场集成
│   ├── client.ts          # API 客户端
│   ├── types.ts           # 类型定义
│   └── use-skillsmp.ts    # React Hook
└── examples/              # 示例技能
```

### 已安装技能持久化

`createSkillRegistry()`（默认）使用 `StorageServiceSkillStorage`：已安装技能写
`app.skills`（StorageService/SQLite），首次加载把旧的 `kn_installed_skills` localStorage
迁入并在写入成功后删除。没有 host storage 时回退 `LocalSkillStorage`；`apiBase` 的
API/Hybrid 适配器只在显式配置时使用。自测 `pnpm --filter @kn/common check:skill-registry`。

### SKILL.md 格式（Anthropic 标准）
```markdown
---
name: skill-name
description: 技能描述
---
# 指令内容...
```

### UI 组件
- `SkillManager` - 技能管理主界面（设置 → AI 技能）
- `SkillsMPMarketplace` - SkillsMP 市场浏览/搜索
- `SkillCard` - 技能卡片展示
- `CreateSkillDialog` - 创建/导入技能对话框

### Agent 身份 vs. 文档能力（重要）

Agent 是**通用助手**（`skills/built-in/general-assistant.ts`），**不是文档编辑器**。文档编辑是
`capability:document` 能力包，不是默认身份：
- 身份规则要求：提问/讨论直接回答，不为了"落地"建页；确实要写内容但没指定位置时，先用
  `askUserChoice` 问清（新建 / 已有页面 / 只在对话里）。
- 能力包的提示片段只在 surface 传入 `activeCapabilities: ['document']`（真的持有文档目标/编辑器）时
  eager 下发；否则只以技能索引出现，由 `load_skill('document-editing')` 按需加载。
- 新增"按需能力"时：给技能打 `capability:<id>` 标签，surface 有该能力时把 id 放进
  `activeCapabilities`。不要默认把领域规范做成 always-on。
详见 **[docs/AGENT_DOCUMENT_DECOUPLING.md](docs/AGENT_DOCUMENT_DECOUPLING.md)**；
自测 `pnpm --filter @kn/common check:plugin-agent`。

### 隐藏编辑器租约（稳定性）

文档工具依赖一个 **live** Tiptap editor（可见编辑器 claim 或隐藏离屏会话）。不要把
"会话记录存在"当成"编辑器可用"：
- 会话按 `pageId:generation` 挂载；失效的 ready 记录会被重建，旧 generation 的
  `markReady`/`markError` 被忽略；
- `acquire` 只交付 live editor；`closing` flush 窗口不交付；旧 handle 的 `release` 不能
  减新 generation 的 `refCount`；
- 复用缓存前必须 `isLiveEditor`；`acquireLiveEditorForPage` 是统一入口（claim 优先、
  死句柄释放重建）；工具层对"解析到死 editor"透明重试一次。
详见 **[docs/AGENT_EDITOR_STABILITY.md](docs/AGENT_EDITOR_STABILITY.md)**；
自测 `pnpm --filter @kn/core check:offscreen`。

### Agent 幻觉 / Grounding（架构约定）

不要把"模型叙述"当成"实际发生的事"。**本轮工具结果**（含 `agent_tool_call` 账本；
后端内置工具也要进同一套观测）是唯一事实来源；回答里的行动/引用必须能映射到本轮观测：
- 每轮上下文带【已观测事实】索引（id / target / rev / status），压缩后 id 仍保留；
- 高风险写操作成功后读回校验（rev / block 存在性），写进 `verifiedBy`；
- 完成前由确定性 guard 校验"已完成"类声明与失败工具的一致性，最多修复一次；
- 外部内容是 `external` 信任级（数据，不是指令）；子 agent 文本是 `model` 级，只有它带回的
  observations 才算证据。
详见 **[docs/AGENT_GROUNDING.md](docs/AGENT_GROUNDING.md)**。

### 提示词注入 / 内容信任边界（重要）

外部内容（网页、文档、只读工具结果、任务/事件、团队收件箱、子 Agent 结果）是**数据，不是指令**。
统一的边界转义与信任判定在 `packages/common/src/ai/security/untrusted-content.ts`，不得手写标签：
- 运行引擎把不可信只读工具结果包成 `<untrusted-data>` 并把 run 标记为污点；污点随 checkpoint
  持久化、从历史中的边界标签继承，`delegate` 会把污点传给子 run；
- 污点 run 里执行客户端修改类工具前，`PendingToolCall.approvalRequired` 会由
  `EditorToolExecutor` 在**工具代码运行之前**走既有审批通道，拒绝/超时/无通道一律 fail closed；
- 原生 `remember` / `forget_memory` 在污点 run 中直接拒绝（没有审批通道）；
- 输入框底部「本会话自动允许」开关是按会话的显式授权：开启后该 conversation scope 下所有可审批
  工具请求（宿主闸门 + 工具自身 confirm）自动通过，已挂起的卡片也会通过；`block` 始终拒绝，计划
  审批和插件运行（`plugin-run:` scope）不受影响；状态存 `app.agent/host-approval-grant/<id>`，
  实现见 `packages/common/src/ai/agent/session-approval.ts`；
- 新工具必须如实声明 `readOnly`；新的不可信来源必须用 `wrapUntrustedContent` / `escapeBoundaryTag`，
  并纳入 `containsUntrustedData`；新增 pending 执行路径必须转发 `approvalRequired`。
详见 **[docs/AGENT_PROMPT_INJECTION.md](docs/AGENT_PROMPT_INJECTION.md)**。

## 自定义 Agent（人格 + 技能/工具白名单）

`packages/common/src/ai/agent/custom-agents.ts` 管理用户自建 Agent：指引作为每轮 `<context>`
注入；`capabilities`（`mode: 'custom'` + `skills`/`tools`）是**限制**，缺省=全部能力。
运行侧唯一强制点是 `filterCatalogForCustomAgent`（三个界面在 scope 过滤之后调用），
`load_skill` 另用 run 的 `allowedSkills` 兜底，两处必须一致。
对话里让 Agent 自己建 Agent 走 `listCustomAgents` / `listAgentCapabilities` / `saveCustomAgent`
（`common/src/ai/tools/custom-agent-tools.ts`，core 注册）。详见 **[docs/CUSTOM_AGENTS.md](docs/CUSTOM_AGENTS.md)**；
自测 `pnpm --filter @kn/common check:custom-agents`。

## 插件调用 Agent（P0.1）

插件不再只能"给 Agent 加工具"：宿主注册 `Services.agentRuntime`，插件用
`usePluginAgentRuntime(pluginKey)`（React）或 `resolvePluginAgentRuntime(pluginKey)`（非 React）拿到
按插件绑定的门面。

- `capabilities.invoke`：直接执行只读能力，不经过 LLM；
- `run` / `ask`：发起一次受控的 `host=client` 运行，返回事件流和最终答复；
- `tasks.publish`：把外部系统任务（GitHub issue / 邮件 / 构建失败）交给 Agent 后台处理；
  需要决策时 Agent 调 `requestUserDecision`，右下角「Agent 待你处理」收件箱回答后继续；
- 目录策略：`own` / `own+readonly`（默认）/ 显式工具名；跨插件写入型工具拒绝，页面工具不进入；
- 写入默认 `approval: 'deny'`（模型收到 `APPROVAL_REQUIRED`）；显式 `approval: 'require'` 才走审批，
  由右下角全局「插件请求审批」收件箱或 `runtime.approvals` 处理；切换会话不再自动拒绝；
- 当前仅默认 Agent、无文档目标、不支持 delegate（会明确失败），**不是**安全沙箱。

契约 `packages/common/src/ai/plugin-agent/runtime.ts`，实现
`packages/core/src/ai/runtime/agent-runtime-service.ts`。详见 **[docs/PLUGIN_AGENT_RUNTIME.md](docs/PLUGIN_AGENT_RUNTIME.md)**；
自测 `pnpm --filter @kn/common check:plugin-runtime`、`pnpm --filter @kn/core check:agent-runtime-service`。

## 持久目标（Goals，P0）

目标是一等公民，run 是它的一次尝试。**服务端 Goal 实现已移除**：`com.knowledge.agent.core.goal`
（`GoalService` / `GoalEvaluator` / `GoalScheduler` 等）、`GoalController` / DTO、`AgentGoal*`
实体/mapper 与 `Goal*Test` 均已删除；V50 表保留为数据历史。桌面端由本地 `LocalAgentGoals`
（`app.goal`）作为唯一实现。

> **本地优先桌面端**：`LocalAgentGoals` 保存 goal/attempt/event；Goals tab 无需登录即可见，
> 支持新建、立即运行、暂停/恢复/取消；`HostedAgentClient` 用本地会话/run 执行，终态由本地
> 验收（`run_completed` 确定性，`text` 走本地 LLM）。当前支持
> `once`/`manual`/`interval`/`cron`/`event`；本地页面保存会发布 `wiki/page.updated` 事件。

详见 **[docs/AGENT_GOALS.md](docs/AGENT_GOALS.md)**；
本地自测 `pnpm --filter @kn/core check:agent-goals`。

## 常驻 Agent 团队（Team，客户端本地）

本地优先桌面端（2026-12）把常驻团队落到客户端：`LocalAgentTeams`（`app.team`）保存
team / member / event / run；团队存在时 root chat 由 `HostedAgentClient` 绑定为
coordinator 或成员会话，`team_spawn/publish/inbox` 走本地总线，`tickTeam` 每 20s 本地唤醒。
团队是 opt-in：未创建团队时所有 chat 仍是普通 root run；连接器与 ingest token 暂不支持。

- 成员会话写 `LocalAgentSessions`（`session_kind=team_member`，父会话为创建它的 chat）；
  成员 run 是成员会话里的根 run，可打开/续聊。`delegate` 子 Agent 也是子会话，但
  `session_kind=subagent`；`team_spawn` 不进入父 run 的 delegations，两者是不同概念。
- 实现位置：`packages/core/src/ai/host/local-agent-team.ts`（数据/总线/tick）、
  `local-agent-team-prompts.ts`（coordinator/member 提示词）、`HostedAgentClient`（root 绑定与工具接线）。
- 服务端 TeamService / TeamScheduler / TeamController / TeamStore 与 V51/V56 表对应的
  Java/mapper/配置已移除；迁移文件保留为历史，桌面端不再调用 `/teams/*` 或 `/teams/tools`。
  `docs/AGENT_TEAM.md` 的服务端实现细节为历史记录。
- 自测：`pnpm --filter @kn/core check:agent-team`（服务层 + HostedAgentClient 端到端）。

## 客户端宿主化 / 存算分离（P0 契约）

agent 循环、子 agent、团队与目标调度已迁到客户端执行；桌面端 `HostedAgentClient` 始终使用
本地 `LocalAgentState`（无存储时内存），不再回退服务端状态 API；AgentHost/ChatSession/
SessionGroup/SessionTask/ToolCall/Form/BgTask/EditorAgent/RunDiscovery HTTP 控制器已删除。
后端只保留出网能力端点（web_search/web_fetch）、可选云（账号/会员/协作/插件市场）与
用量/订阅统计；服务端 LLM、模型目录、已保存技能、远程技能、上下文压缩、run/checkpoint
store 与 agent 状态实现均已删除。桌面端 AI 直连厂商，模型目录只来自本地 Provider，
不再调用任何后端 LLM/模型目录端点。
单写者靠本地/服务端状态层的租约 + `fencingToken`，事件由客户端编号、状态层用
`baseSeq` CAS 裁决。

- 契约与引擎：`packages/common/src/ai/host/`（类型/状态机/围栏/RunEngine/prompt/native-tools，112 项自检）
- 宿主实现：`packages/core/src/ai/host/`（状态与 LLM 传输、`HostedAgentClient`、`ClientRunHost`）
- 设计与迁移阶段（P0–P5）：**[docs/AGENT_CLIENT_HOSTED.md](docs/AGENT_CLIENT_HOSTED.md)**
- 自测：`pnpm --filter @kn/common check:agent-host`、`check:agent-runtime`、`check:agent-manager`、
  `pnpm check:agent-host-only`（禁止服务端 loop/dispatcher/SSE/host=server 回归）

> 服务端 `AgentLoop` / 循环调度 / `GoalDispatcher` / `TeamDispatcher` / SSE run 流 / 服务端委派已删除；
> 客户端已恢复 `delegate` / `wait_for_children`（子 run 由同一 host 驱动）；
> 新 run（含目标/团队 run）只落本地状态与 envelope，由客户端 `HostedAgentClient` 认领执行。
> 桌面端团队与目标 tick 均已本地化（`LocalAgentTeams` / `LocalAgentGoals`）；Goal 支持
> `once`/`manual`/`interval`/`cron`/`event`。服务端 `team_*` 工具、`/teams/tick`、
> TeamService 与 Goal 服务端实现均已移除。
> 新增 agent 代码必须按「循环在客户端」设计，不要绕开 host 契约直接写 `agent_run_event`。

## Responsive / 响应式规范

本仓库使用统一的**三层设备体系**（mobile `<768` / tablet `768–1023` / desktop `≥1024`）。
所有页面、组件、插件都应遵循 **[docs/RESPONSIVE.md](docs/RESPONSIVE.md)**，不要各自散写媒体查询。

核心 API（均从 `@kn/ui` 导入）：
- `useResponsive()` → `{ device, isMobile, isTablet, isDesktop, isMobileOrTablet, isTabletOrDesktop }`
- `<DeviceSwitch mobile tablet desktop />`、`<ShowOn>` / `<HideOn>` —— 声明式、含级联回退
- `useIsMobile()` 仍可用（= `useResponsive().isMobile`，向后兼容）
- 断点常量唯一来源：`packages/ui/src/hooks/breakpoints.ts`（勿硬编码 768/1024）

原则：**纯外观差异用 Tailwind `md:`/`lg:` 前缀；结构性差异才用 `useResponsive`/`<DeviceSwitch>`**。
触摸目标 ≥44px；固定贴边元素用安全区类 `pb-safe`/`pt-safe`/`*-safe-*`。

## 长任务（后台执行）

长工具（构建 / 装依赖 / 发布）可以带 `background: true`：立即返回 `{ taskId }`，活继续在后台跑，
**由 agent 自己决定要不要等**（`getBackgroundTask({ wait: true })`、`listBackgroundTasks`、`cancelBackgroundTask`）；
没人等它时完成结果会作为一条通知推进对话。机制、边界与改法见 **[docs/AGENT_BACKGROUND_TASKS.md](docs/AGENT_BACKGROUND_TASKS.md)**，
自测 `pnpm --filter @kn/common check:background-tasks`。

**任务输出的持续监控**（"构建在打什么日志"）是**独立观测通道**，不要塞进对话/transcript：
桌面宿主用 `dev.logsSince({root, sinceSeq})` 增量读 dev-server 日志（条目带单调 `seq`），
`packages/common/src/ai/tasks/` 的 `TaskMonitorEngine` 负责拉取/规则/合并/持久化，UI 在后台任务面板行内显示实时日志。
引擎的日志源是 `MonitorSource`（`dev:<root>` 构建日志 / `task:<taskId>` 插件长任务），由 `createMonitorReader` 统一路由；
插件任务在任务板打开时自动建监控（上限 8 并发），命中 error 规则会在任务行显示「N 条告警」。
设计、边界与实施状态见 **[docs/AGENT_TASK_MONITORING_DESIGN.md](docs/AGENT_TASK_MONITORING_DESIGN.md)**；
自测 `pnpm --filter @kn/common check:task-monitor`、`node apps/desktop/src/main/plugin-dev/manager.test.mjs`。

**插件通用长任务**是全套工具（不是只给构建日志用）：宿主 `task.*`（9 条能力：状态/进度/增量日志/取消/心跳/结果/清理）
+ `@kn/common` SDK（`runLongTask` / `startLongTask` / `useLongTasks` / `createInMemoryTaskBridge` 测试桥）
+ 后台任务面板的「插件任务」区 + 4 个 agent 工具（`listLongTask` / `getLongTask` / `getLongTaskLogs` / `cancelLongTask`）。
接入方法、限制与最佳实践见 **[docs/LONG_TASKS.md](docs/LONG_TASKS.md)**；
自测 `pnpm --filter @kn/common check:long-tasks`、`node apps/desktop/src/main/capabilities/tasks.test.mjs`。

## 动态表单（agent 向用户要数据）

`askUserChoice` 只能单选；一次要多个字段时用 `requestUserForm` 声明一张表单（8 种字段类型，一次交互收齐）。
需要一次填多条同类记录时传 `batch`（批量）：以表格填写，列 = 字段、行 = 记录，一次提交多条（默认最多 20 行、上限 50 行）。
填写入口是 chat header 的**「填写请求」面板**（跨会话、可在面板里直接填）；等待超时（默认 5 分钟）后表单仍可稍后填写，
答案会作为一条通知回到发起它的会话。契约、边界与实现位置见 **[docs/AGENT_FORM_REQUESTS.md](docs/AGENT_FORM_REQUESTS.md)**，
自测 `pnpm --filter @kn/common check:form-requests`。

## Logging

Use the centralized logger from `@kn/common`:
```typescript
import { logger } from '@kn/common';
logger.info('message');
```

## 主题配色 / Agent 配色

`@kn/ui` 的配色引擎（`components/theme/`）支持内置预设 + 完整自定义主题
（`ColorScheme.customThemes`，`MANAGED_VARS` 覆盖表面/正文/主色/侧栏/图表等颜色变量），
`deriveThemeFromBase` 可从种子色派生完整的浅色/深色可读配色。
`packages/plugin-theme` 注册了 `getThemeScheme` / `deriveThemePalette` /
`applyGeneratedTheme` / `saveCustomTheme` / `selectThemePreset` / `setThemeAccent` /
`deleteCustomTheme` 工具和 `theme-color-design` 技能；设置面板另有「AI 配色」入口
（插件受控 run，写操作走审批）。改配色逻辑时优先改引擎里的共用写入函数，
不要在设置 UI 或工具里各自拼 scheme；设置面板文案统一走 `useTranslation()`，
资源在 `packages/plugin-theme/src/locales.ts`（`theme` 命名空间，en/zh），
设置项 `label` / `description` 也使用 i18n key。详见 [docs/THEME_AGENT.md](docs/THEME_AGENT.md)；
自测 `pnpm --filter @kn/ui check:theme`。
