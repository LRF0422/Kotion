# Local-first 重构路线（feat/local-first-rewrite）

## 产品决策（2026-12）

- **只做桌面端 Electron**；Web 端（`apps/vite`）已移除。
- 本地工作区：**不登录、不联网、所有数据存本机 SQLite**，不向云端同步。
- **账号 / 会员**保留，但只是可选云端模块；不登录也能完整使用本地工作区。
- **多人协作**（成员、邀请、分享、实时房间）保留为**可选纯云端模块**，不驱动本地工作区。
- AI：客户端直连模型厂商（用户自带 Key），不再经过后端 LLM 代理。
- 全新开始，不做旧云端数据导入。
- 插件：不再依赖服务端插件市场/安装列表，改为本地安装。

## 已完成（P1 见下）

1. 并入 `feat/localfirst-sqlite` 的领域数据层：
   - 独立 `domain.db`（schema v1–v3），与 KV 的 `app.db` / `plugins/*.db` 隔离；
   - `spacepage.*` 能力组、`SpacePageLocalStore`、本地优先 `SpacePageService`。
2. 应用装配为本地唯一权威：
   - `createLocalFirstSpacePageService({ localOnly: true, isSyncEnabled: () => false })`；
   - 本地模式不写 outbox；同步开关与会员门槛从应用路径移除；
   - 不登录启动：`pluginManager.init([])`，不再查服务端安装列表，不再重定向 `/login`；
   - 账号/组织变化不再清空本地库（本地库属于设备，不属于账号）。
3. 文档本地持久化：
   - 新建页面时种下本地文档（rev 1）；
   - 本地页面编辑器不连接协作房间，始终整文档 reconcile；
   - reconcile 写本地并返回本地 rev；`applyPageOperations` 在本地模式返回 `stale`，促使编辑器走 reconcile；
   - 本地历史/检查点与版本面板走 `page_history`。
4. 移除 Web 端及随它而生的脚本/依赖（`apps/vite`、`report-web-bundle-size` 等）。
5. 测试：`pnpm --filter @kn/core check:local-first`（152 项）、
   `pnpm --filter @kn/common check:desktop-capabilities`、`check:storage`、`check:space-page`。

## 待办（按优先级）

### P1 空间/页面域的剩余命名空间本地化（基本完成）
- [x] templates：页面模板/空间模板存 `sync_state` 的 `local.templates`；页面模板预览与
      `createPage(templateId)` 从本地模板读取文档；文档预览临时读取模板文档
- [x] tags：从 `pages.data.tags` 聚合，更新直接写页面行
- [x] comments：本地 `local.comments.<pageId>`；回复树、删除（连带回复）、resolve、
      reaction 全部本地；发 `page.comments.changed`
- [x] activity：订阅本地变更事件写 `local.activity.<spaceId>`（页面创建/编辑/移入回收站/恢复/
      置顶/评论），按时间分页；每空间保留最近 200 条
- [x] relations：文档保存时从顶层节点派生 `blocks` 索引；`queryPageRelations` / `getSpaceGraph`
      / `searchBlocks` / `reindexBlocks` 全部本地计算（扫描 `pageLinkNode`/`pageLink` mark/
      `blockLink`）；页面移入回收站清 blocks，恢复时重建；移动页面同步 spaceId 重写
- [x] 新建本地文档自动生成块 id；`localOnly` 下页面树视为完整；新工作区自动创建个人空间；
      `querySpaces` 在本地为空时返回空页而不是抛错
- [ ] 块搜索目前是 `LIKE` 子串匹配，不是 FTS（数据量上来以后再做 SQLite FTS）
- [ ] 成员/邀请/分享仍是云端模块（不在本 P1 范围）

### P2 文件本地化（基本完成）
- [x] 主进程本地文件库：独立 `files.db`（schema v1）+ `<storage root>/files/<id>` blob
- [x] `file.*` 能力组（18 个）：浏览/搜索/建文件夹/保存/读取/重命名/移动/复制/回收站/恢复/清空/
      永久删除/收藏/最近；目录递归操作与权限校验在存储层
- [x] `knfile://files/<id>` 自定义协议（注册为 privileged、支持 Range/206），
      `fileService.getDownloadUrl` / `getFileBlob` / `getFileAccessUrls` / `uploadFile` /
      `uploadToFileCenter` 在本地模式直接读写本机文件
- [x] 文件管理器插件无需改 UI：已在 `handleRequest` 层接入本地 API 拦截，把
      `FILE_CENTER_APIS` 的浏览/搜索/重命名/移动/复制/回收站/收藏/最近映射到 `file.*`
- [x] 本地模式不再注册 resumable `uploadTaskService`（上传直接落盘；`UploadTaskHost` 可选）；
      file-manager 上传绕过远端任务队列
- [x] 下载直接走本地协议，不再先请求 file-center
- [ ] PDF/Office 缩略图仍没有本地生成（`getFileThumbnail` 暂返回原始字节）；预览本身走
      `renderOfficePreview` 本地渲染
- [ ] 旧文件中心数据不迁移（符合“全新开始”决策）

### P3 AI 本地化（进行中）
- [x] 本地 agent run 账本：`LocalAgentState` 实现完整 `AgentHostStateApi`
      （run/envelope、事件流、lease+fencing、batch 幂等、baseSeq CAS、checkpoint、
      inputs、todos、create 幂等），落在 `StorageService` 的 `app.agent` 命名空间（桌面=SQLite）
- [x] `HostedAgentClient` 在有本地存储时改用本地账本；无存储时才回退 HTTP 状态接口
- [x] AI 客户端直连模型厂商：OpenAI-compatible `/chat/completions` 与
      Anthropic Messages `/v1/messages` 两种流式客户端
      （文本/reasoning/tool_call/usage/finish 归一化）；Provider 配置存 `app.ai`，
      API Key 优先存系统钥匙串（`storage.secret*`），仅在不可用时降级为本地 SQLite；
      设置 → 账号 → AI 模型 可添加 Provider / Base URL / Key / 模型 ID
- [x] 本地模型目录：`fetchModels` 只读本地 Provider 列表；未配置或失败时返回空列表，不再请求服务端 `/api/v1/models`
- [x] 本地 chat session：`LocalAgentSessions` 把会话元数据、canonical model log、
      UI 投影和会话分组存进 `app.agent`（桌面 SQLite）。`HostedAgentClient` 覆盖
      session 方法；`chat-session-api`、会话审计工具与 AI 面板改用配置好的本地客户端。
- [x] 本地历史拼装：每次 create 把上轮模型日志、当前用户轮、稳定技能/延迟工具目录、
      per-turn context 拼进 run envelope（等价于原服务端的 session projector），并在
      finalize 时把 run 的 model log 投影回 session；delegated child 的 system prompt
      冻结在该子会话的 model log 里。
- [x] 超大 run/session 值按 UTF-8 安全分块存 `__large/...`，绕开 `StorageService`
      单值 2 MiB 限制（长对话不会因为历史变长而写入失败）。
- [x] 桌面端不再回退后端 LLM 流式代理：未配置 Provider 时直接给出本地错误；
      模型目录只来自本地 Provider（空列表，不再请求 `/api/v1/models`）。
      后端 `/llm/stream` 控制器、SSE bridge、请求 DTO 与对应契约测试已删除；服务端
      `LlmGateway`/`LlmClientFactory`/上下文压缩/已保存技能编译也已删除。
- [x] Anthropic Messages 协议：system、多模态 image、tool_use/tool_result、
      thinking → reasoning、input_json_delta → tool_call.delta、usage 缓存命中与
      stop_reason 归一化；设置面板可按 Provider 选择协议（旧配置默认 OpenAI-compatible）。
- [x] 本地 Memory / Profile：`LocalAgentMemory` 把长期记忆存 `app.memory`、画像 trait
      与 consent 存 `app.profile`；`HostedAgentClient` 覆盖 `/memory` 与 `/profile` API，
      设置面板、starter suggestions、原生 `remember/recall_memory/forget_memory` 都走本地。
      root run 的 per-turn context 注入本地长期记忆（user/space/page，top 5）与已同意画像
      （confidence ≥ 55，top 6，最多 600 字符）。
- [x] 本地画像抽取：root chat run completed 后由 `HostedAgentClient` 触发
      `LocalProfileExtractor`，使用同一个本地 LLM；维度白名单 + 敏感词硬闸 + 证据校验 +
      置信度合并；用户锁定 trait 不被覆盖、删除留墓碑、consent 关闭或重置清理数据与水位。
- [x] 内联 AI（translate / polish / 文本生成等 noTools run）通过配置好的
      `HostedAgentClient` 走本地 run + 本地 LLM；这类运行不创建 chat session，
      也不注入 root 记忆上下文。
- [x] 会话恢复：`HostedAgentClient.getThread` / `listActiveRuns` 改查本地
      session + run 账本（chunked run 也按 chunk-aware 方式读取），刷新/崩溃后的
      活动 run 发现、接管和 orphan recovery 不再依赖 `/threads` 与 `/runs`。
- [x] 本地常驻团队：`LocalAgentTeams`（`app.team`）保存 team / member / event / run；
      团队存在时 root chat 由 `HostedAgentClient` 绑定为 coordinator 或成员会话，
      `team_spawn/publish/inbox` 走本地总线，`tickTeam` 本地唤醒，成员会话写
      `LocalAgentSessions`（`session_kind=team_member`）。未创建团队时 chat 仍是普通 root run。
      AgentAutomation 未登录可用（本地目标与团队）。
      服务端 TeamService / TeamScheduler / TeamController / TeamStore 与 V51/V56 表代码已移除。
- [x] 本地会话摘要：根 chat run completed 后由 `LocalThreadSummarizer` 生成/滚动摘要
      （默认每 6 条新增可见消息），存 `app.agent`；下一次 run 注入 per-turn context。
      清空/删除/导入会话会清理摘要。
- [x] 清理服务端已无调用方的 AI 旁路代码：`ThreadSummarizer`、`ProfileExtractionService`、
      `ProfileExtractor` 删除；会话标题工具抽到 `SessionTitle`，服务端不再注入线程摘要。
      服务端画像 API（`UserProfileController`）、`ProfileInjector`、`ProfileStore` 及画像实体/mapper
      也已删除；桌面端本地画像为唯一实现。
- [x] 本地 Goal：`LocalAgentGoals`（`app.goal`）保存 goal/attempt；Goals tab 无需登录可见，
      可新建、立即运行、暂停/恢复/取消；`HostedAgentClient` 用本地会话/run 执行，终态本地验收
      （`run_completed` 确定性，`text` 走本地 LLM）。支持 once/manual/interval/cron/event；
      本地页面保存会作为 `wiki/page.updated` 事件发布给事件目标。
- [x] 服务端 Goal 实现已删除：`com.knowledge.agent.core.goal`、`GoalController`/DTO、
      `AgentGoal*` 实体/mapper、`Goal*Test` 与 `agent.goal` 配置；V50 表保留为历史。
- [x] 本地前端工具调用账本：`LocalAgentToolCalls` 存 `app.agent`（started / 重试计数 /
      completed / failed / uncertain / approval request / decision / list，含与后端一致
      的 args/result/approval 大小上限）；`HostedAgentClient` 覆盖 `/runs/{id}/tool-calls/*`，
      审批卡片跨刷新恢复和本地 journal 的离线判断不再依赖服务端。
- [x] chat session 的 localStorage 首屏索引/分组/transcript 缓存已移除：会话与消息由
      `LocalAgentSessions`（`app.agent`）承载，localStorage 只保留活动会话 id、打开 tab、
      折叠状态等视图偏好。旧 pre-engine localStorage 聊天不再作为导入源。
- [x] Agent SDK 的 `agentcore:run:*` / `agentcore:tool-results:*` 恢复缓存已由
      `SqliteAgentRunStore` write-behind 迁到 `app.agent-run`（旧键迁移后删除；权威 run/tool
      状态仍在 `LocalAgentState` / `LocalAgentToolCalls`）。RunLock 的 Web Locks/localStorage
      心跳仍是临时协调，不是核心数据。
- 后端 LLM 代理 HTTP 端点、`LlmGateway`/`LlmClientFactory`/模型目录/已保存/远程技能与上下文压缩已删除

> 文件本地化的实现位置：`apps/desktop/src/main/files/`（store/schema/protocol）、
> `packages/common/src/core/desktop/files.ts`（能力契约）、
> `packages/core/src/services/file/local-file-api.ts`（file-center API 适配）、
> `packages/core/src/services/file/file-service.ts`（本地 blob 读写）。

### P4 插件本地化
- [x] 插件配置改用 `StorageService`（`app.plugin-config`，桌面 SQLite），敏感字段走
      `storage.secret*`（safeStorage）加密；服务端插件配置 API 不再作为桌面默认。
      旧的 localStorage/服务端副本不会被自动回填到新库；卸载/移除持久化 bundle 时清理配置与凭据。
- [x] 本地安装的插件 bundle 持久化：`app.plugin-bundles`（StorageService/SQLite，大值分块）；
      `installBundle` 自动保存、`restoreBundles` 启动恢复、卸载删除；远程安装另拉取并校验
      SRI 后保存；本地管理可列出/移除恢复失败或未激活的持久化副本。详见
      [PLUGIN_BUNDLES.md](PLUGIN_BUNDLES.md)。
- [x] 插件市场/Shop 降级为可选云：未登录时 `/plugin-hub` 和侧栏插件入口显示本地插件管理，
      设置 → 本地插件可离线查看/卸载；登录后才挂载服务端市场。
- [ ] （保留为可选云）`pluginMarketplace` 服务、`/plugin-hub` 云市场、发布/审核后端调用：
      只要云市场继续存在，这些服务端代码就仍被登录用户使用；如需彻底移除市场再整体清理。

### P5 可选云模块（进行中）
- [x] 未登录时隐藏账号/会员/协作入口：用户菜单显示「本地工作区 / 登录」，设置隐藏
      Subscription / Member，页面分享按钮、空间成员 tab、团队空间成员面板、首页「与我共享」
      与消息中心入口隐藏；AgentAutomation 仍显示（本地目标与团队）
- [x] 登录/会员只影响云模块；本地工作区始终无需登录
- [x] 云模块的数据不落到本地 `domain.db`（members/collaboration/shares 仍委派 remote，不写本地表）
- [x] 成员/邀请/分享/协作从 `SpacePageService` 拆出为 `SpaceCloudService`：
      宿主注册 `spaceCloudService`（复用 remote transport），UI 通过 `useCloudSpaceService()` 使用；
      本地 `SpacePageService` 不再暴露这些命名空间。
- [x] 桌面端不向云端同步本地数据；`SyncEngine` 不装配，本地页面不连接协作房间

### P6 后端清理与验证
- [x] 删除桌面端不再使用的后端 `/llm/stream` 控制器、SSE bridge、请求 DTO、工具参数索引器与 `LlmProxyContractTest`
- [x] 删除服务端 agent 状态 HTTP 控制器：`AgentHostController`、`ChatSessionController`、
      `SessionGroupController`、`SessionTaskController`、`AgentToolCallController`、
      `AgentFormController`、`BgTaskController`、`EditorAgentController`、
      `AgentRunDiscoveryController` 及其映射测试。桌面端 `HostedAgentClient` 始终使用本地
      `LocalAgentState`（无存储时内存），不再回退 HTTP state API；服务端只保留无状态 web
      能力、用量/订阅统计与可选云模块。
- [x] 可选云登录不再强制且不离开本地工作区：用户菜单/账户设置的登录、注册入口打开
      `AuthDialog`（登录/注册在对话框内切换）；退出登录、修改密码、离开组织、401/过期会话
      只清除云端身份并留在本地工作区。独立 `/login`、`/sign-up` 路由仅保留给旧链接/邀请回退。
      自测 `pnpm check:local-auth`。
- [x] AI 已安装技能迁到 StorageService：`StorageServiceSkillStorage` 写 `app.skills`
      （StorageService/SQLite），旧 `kn_installed_skills` 首次加载迁移后删除；无 storage 时
      回退 `LocalSkillStorage`，API/Hybrid 适配器仅在显式 `apiBase` 时使用。
- [x] 清理已无消费方的服务端状态实现：`core/host`、`core/supervisor`、`core/session`、
      `core/task`、`core/bgtask`、`core/state` 状态存储、`core/memory`、`core/event` 及其
      实体/mapper/测试已删除（仅保留 WebTools 身份校验用的 `AgentStateException`）。
- [x] 清理服务端 AI 执行/模型/技能代码：`core/llm`、`core/context`、`core/savedskill`、
      `core/skill`（RemoteSkill）、`core/tool`、`core/checkpoint`、`core/run`、`llm`（ChatEndpoint/
      LlmClientFactory/ModelConfig）、`ModelController`、`SavedSkillController`；仅保留
      `AgentRun`/`AgentLlmCall`/`AgentModelPrice` 历史表读模型给用量/订阅接口。桌面端
      `fetchModels` 不再回退服务端模型目录。
      无状态 `WebToolsController` 与用量/订阅接口仍在；模型/已保存技能/远程技能已删除。
- [ ] 文件中心/插件市场等可选云控制器保留（登录后使用）；不再有 AI 核心状态 HTTP API、
      服务端 LLM/模型目录/已保存技能。
- 更新 CLAUDE.md / docs/LOCAL_FIRST.md / README，删除 “Web 端”、“云同步开关” 的过时描述
- 端到端验证：无网络启动、新建空间/页面、编辑/保存/重启、附件、搜索、AI、插件重启后仍存在
- 测试：`check:local-first`、`check:agent-memory`、`check:agent-profile`、`check:agent-summary`、`check:agent-team`、`check:agent-goals`、`check:agent-run-store`、`check:plugin-boot`、`check:plugin-hub`、`check:plugin-bundle-store`、`check:plugin-bundle-persistence`、`check:plugin-secrets`、`check:models`、`check:local-auth`、`check:skill-registry`、`check:session-cache`、`check:session-merge`、`check:storage`、`check:desktop-capabilities`、`test:storage:electron`
