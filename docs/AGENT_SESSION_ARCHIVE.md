# AI 会话归档（Session Archive）

> **2026-12 本地优先更新**：桌面端会话/归档元数据由 `LocalAgentSessions`（`app.agent`）承载，
> localStorage 中的会话索引缓存已移除；只有折叠等视图偏好仍在 localStorage。本文的
> MySQL `agent_chat_session` / 服务端 PUT 描述保留为 historical（旧客户端/旧数据）。

## 一句话

会话可以「归档」而不删除：归档后从主列表（分组 + 时间分组）收起，进入侧栏底部的**已归档**区，
内容、标题、所属分组、工作目标全部保留，可随时打开或**恢复**。归档状态同步到后端
（`agent_chat_session.archived_at`），多设备一致；折叠状态是纯本机视图偏好。

## 交互

- 会话行悬停出现两个新动作：`归档`（归档图标）与原有的删除。归档不弹确认框——它不是删除。
- 侧栏底部（未分组列表之后）出现一条 `已归档 · N` 折叠行：`chevron + 归档图标 + 数量`，点击折叠 / 展开；
  默认折叠，折叠状态按设备记在 localStorage。
- 已归档行以降低透明度渲染，行内动作变为 `恢复`（归档图标反向）与删除；它只是历史，不是工作集。
- 点击已归档行仍可打开该会话（标签页会打开、内容只读/可继续），此时已归档区会自动展开并滚动到该行。
- 在已归档会话里**继续发消息会自动恢复**：用户刚写进去的对话不应继续藏在列表外。
- dock（侧边栏聊天）的「全部对话」下拉同样列出已归档区，行内直接提供恢复；主列表只显示活跃会话。
- 归档当前打开的会话会关闭它的标签页；若它是唯一标签页，会像关闭标签页一样新建一个空会话。
  归档前会先停止该会话正在运行的一轮（与关闭标签页一致），不会把后端 run 留在等前端工具结果的状态。

## 数据模型

| 层 | 载体 | 谁写 |
|----|------|------|
| 归档状态 | `LocalAgentSessions`（`app.agent`）的会话元数据；服务端 legacy 列为 `agent_chat_session.archived_at` | 本地引擎/客户端 UI |
| 视图偏好 | localStorage 中活动会话 id、打开 tab、折叠状态 | 浏览器/渲染进程，仅本机 |

- `archivedAt` 是 epoch millis：NULL / 0 / 缺失 = 活跃，时间戳 = 归档。
- **归档不推进 `updatedAt` / `update_time`**：该列决定「今天 / 昨天 / 更早」的时间分组，
  收起一个会话不应在恢复时把它顶到「今天」。已归档区改用 `archivedAt` 从新到旧排序。
- **归档不改变分组归属**：`groupId` 原样保留，恢复后回到原分组；只是已归档行不提供「移入分组」操作。
- **归档不是删除**：transcript、标题、@-page 绑定、工作目标、未完成任务都保留；
  删除仍然走原来的 `DELETE /sessions/{id}`（同时清会话记忆与任务行）。
- 会话索引不再有 localStorage 额度；本地引擎按会话存储，归档不会挤掉活跃会话。

## REST API

无需新端点：归档复用既有的会话元数据 PUT（与 `groupId` 相同的「显式 null 清空」契约）。

```
PUT /api/agent/v1/sessions/{sessionId}
{ title?, targetPage?, boundPage?, groupId?, archivedAt?, createdAt?, updatedAt? }
```

- `archivedAt`: 时间戳 = 归档；`null`（或缺省）= 恢复；服务端把 `<= 0` 归一到 NULL。
- `GET /sessions` 的每一项新增 `archivedAt`（缺省表示活跃）；索引查询
  `ORDER BY (archived_at IS NOT NULL) ASC, update_time DESC`，**活跃会话优先**，
  避免大量归档把最近的会话挤出 limit 窗口。
- 引擎写 transcript 的路径不触碰 `archived_at`（插入默认 NULL，更新保留现值）。
- **部署顺序**：先执行 `V49__agent_session_archive.sql` 再发前端。列表/详情查询会 SELECT `archived_at`，
  旧库缺列会让整个会话列表读取失败（与 V46 加 `group_id` 时相同）；迁移是纯增列，可先上库。

## 同步与合并

- 远端 / 本地元数据合并（`chat-session-merge.ts`，纯函数）：更新时间较新者胜；**时间戳完全相等**时，
  `groupId` 与 `archivedAt` 这类「不推进 updatedAt 的客户端字段」以本地为准——
  否则刚归档 / 刚恢复的会话在刷新后会退回旧状态。远端时间更新（别的设备先改过）仍以远端为准。
- 旧后端（无 `archivedAt` 字段）时读回 `undefined`，会话按活跃处理；客户端 PUT 仍会带上该字段，
  后端不认识时忽略，不影响其它元数据。
- 启动 hydrate 时不仅比较 `updatedAt`，也通过 `sameSessionClientFields` 比较 `groupId` / `archivedAt`：
  时间戳相同但客户端字段不同，说明那次元数据写入没到服务端（离线 / 失败），会补传一次——
  否则本机会一直「本地胜出」而其它设备永远看不到归档。
- 归档状态与分组是两个独立字段，可同时存在：归档的会话可以属于某个分组，恢复后仍在组内。

## 边界与已知限制

- **归档会话仍可被打开并继续对话**；继续发送消息会自动取消归档（同步到后端）。
- **归档不取消后端的未完成任务 / 后台任务索引**：这些列表按会话 id 记录，归档只影响会话列表的展示。
- **归档没有自动清理**：没有「N 天后删除已归档」策略，归档的终点仍是显式的恢复或删除。
- **上限**：后端列表 200 条、本机活跃 50 + 已归档 100；超出后最早归档的记录只存在于后端，
  下次联网 hydrate 会重新出现（离线启动时不在缓存里）。
- **归档当前运行中的会话会先停止该轮**（`useSessionActions` 先 cancel 再归档），这是有意的：
  一个不在列表里的会话不应该还在后台继续跑。

## 验证

```bash
# 纯逻辑：归档拆分、排序、坏时间戳、分组归属保留
pnpm --filter @kn/plugin-ai check:sessions

# 合并规则：时间戳相等时本地归档 / 恢复胜出
pnpm --filter @kn/plugin-ai check:session-merge

# 后端：视图映射、请求字段、索引与 upsert 是否带上 archived_at
cd backend/knowledgecloud && mvn -o -pl knowledge-service/knowledge-agent-skills -am \
  test -Dtest=ChatSessionArchiveTest+ChatSessionControllerMappingTest \
  -Dsurefire.failIfNoSpecifiedTests=false
```

手工回归（打开 `/ai` 全页会话列）：

1. 悬停一个会话 → 归档 → 它从时间分组 / 分组里消失，出现在底部「已归档」；刷新后仍在。
2. 展开已归档 → 行变淡、动作是「恢复」→ 恢复 → 回到原来的时间分组（原分组归属保留）。
3. 归档当前打开的会话 → 标签页关闭、焦点落到相邻会话；若是最后一个标签页则新建空会话。
4. 打开一个已归档会话并发送消息 → 自动恢复，出现在主列表顶部，已归档区少一条。
5. dock 的「全部对话」下拉：主列表不含已归档；已归档区可直接恢复。
6. 断网归档 / 恢复 → 本地立即生效；恢复网络后刷新，后端状态一致。
7. 删除一个已归档会话 → 与普通删除一致（会话、transcript、任务索引一起清理）。

## 涉及文件

前端：

- `packages/plugin-ai/src/ai/menu/chat-sessions.ts` — `ChatSessionMeta.archivedAt` 类型与折叠/视图状态
- `packages/plugin-ai/src/ai/menu/chat/session-list.ts` — `isSessionArchived` / `splitArchivedSessions`（纯函数）
- `packages/plugin-ai/src/ai/menu/chat/session-list.check.ts` — 归档拆分 / 排序 / 坏时间戳自测
- `packages/plugin-ai/src/ai/menu/chat-session-merge.ts` — 相等时间戳下归档字段的 tie-break
- `packages/plugin-ai/src/ai/menu/chat-session-merge.check.ts` — 合并规则自测
- `packages/plugin-ai/src/ai/menu/chat-session-api.ts` — `archivedAt` 读写适配
- `packages/plugin-ai/src/ai/menu/useChatSessions.ts` — `archiveSession` / `restoreSession`、活动选中、自动恢复
- `packages/plugin-ai/src/ai/menu/use-session-actions.ts` — 归档前停止运行、归属校验
- `packages/plugin-ai/src/ai/menu/chat/SessionSidebar.tsx` — 行内归档 / 恢复、已归档折叠区
- `packages/plugin-ai/src/ai/menu/chat/SessionSwitcher.tsx` — dock 历史菜单的归档 / 恢复
- `packages/plugin-ai/src/ai/menu/chat/ChatHeader{,Actions}.tsx` — 透传动作
- `packages/plugin-ai/src/ai/menu/Chat.tsx`、`packages/plugin-ai/src/ai/home/KernelHomePage.tsx` — 两个界面接线
- `packages/plugin-ai/src/index.tsx` — en / zh 文案
- `packages/common/src/ai/agent/types.ts` — `AgentChatSession.archivedAt` / `SaveAgentChatSessionInput.archivedAt`

后端（`knowledge-service/knowledge-agent-skills`）：

- `script/migration/V49__agent_session_archive.sql`（仓库根 `backend/knowledgecloud/`）
- `entity/AgentChatSessionEntity.java`、`mapper/AgentChatSessionMapper.java`
- `web/ChatSessionController.java`、`web/dto/{ChatSessionView,SaveChatSessionRequest}.java`
- `src/test/java/com/knowledge/agent/core/web/ChatSessionArchiveTest.java`