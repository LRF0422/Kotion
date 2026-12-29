# 插件开发台（Plugin Studio）

在桌面客户端里开发、热更、打包插件——**而这个功能本身就是一个插件**。
更重要的是：**agent 可以独立完成"建工程 → 写代码 → 热更预览"，不需要你选目录。**

- 插件包：[`packages/plugin-plugin-studio`](../packages/plugin-plugin-studio)
- 桌面能力层：[`apps/desktop/src/main/plugin-dev`](../apps/desktop/src/main/plugin-dev)
- 能力契约（按域拆分）：[`packages/common/src/core/desktop/`](../packages/common/src/core/desktop)（`dev.ts` 是 `DevBridge`；`catalog.ts` 是能力目录，模块划分见 [DESKTOP_CAPABILITIES.md](./DESKTOP_CAPABILITIES.md#模块划分能力域--契约--主进程--门禁)）

## 为什么这么做

宿主本来就支持"从 URL 加载 UMD 插件"（`PluginScriptLoader` + `PluginManager.installPlugin`）。
开发台没有另起一套机制，而是把它接到**本地构建产物**上：

```
插件工程 (磁盘)                                      宿主窗口
┌────────────────┐   spawn(ELECTRON_RUN_AS_NODE)   ┌──────────────────────┐
│ src/index.tsx  │ ───────────────────────────────▶│ dev-server.mjs (子进程)│
│ package.json   │                                  │  esbuild + 文件监听    │
└────────────────┘                                  └──────────┬───────────┘
                                                               │ NDJSON(build/code)
                                                    ┌──────────▼───────────┐
                                                    │ DevSessionManager     │
                                                    │  (主进程)             │
                                                    └──────────┬───────────┘
                                        desktop:event:dev      │ dev.*
                                                    ┌──────────▼───────────┐
                                                    │ preload 固定能力白名单 │
                                                    └──────────┬───────────┘
                                          ┌────────────────────┴───────────────────┐
                                          │                                        │
                                 ┌────────▼────────┐                    ┌──────────▼─────────┐
                                 │ 开发台 UI（用户） │                    │ agent 工具（AI）    │
                                 └────────┬────────┘                    └──────────┬─────────┘
                                          └──────────────┬──────────────────────────┘
                                                         │ pluginHost.installBundle()
                                                  ┌──────▼───────┐
                                                  │ 宿主窗口热更   │
                                                  └──────────────┘
```

关键取舍：

| 决定 | 原因 |
| --- | --- |
| 构建跑在**子进程**，不是渲染进程 | 编译是 CPU 密集的；插件代码写坏了不能把整个知识库应用拖死（实测构建失败 1–2ms 内返回，会话存活） |
| 用 `ELECTRON_RUN_AS_NODE` 复用 Electron 自带的 Node | 用户机器上不需要单独装 Node |
| 产物通过 **Blob URL** 走 `installBundle()` | 不需要给插件产物找 HTTP 源；且复用与远程插件**完全相同**的激活路径（apiVersion 握手、`KPlugin` 提取、服务注册） |
| 工程默认放在 **`userData/plugin-projects`** | 该目录本来就在 fs 白名单里 → 建工程**不需要目录对话框**，agent 才能全自动完成；同时 esbuild 就在 app 旁边，更容易解析 |
| 开发台是普通插件 | 可卸载、可随市场分发；不往 core 里塞开发工具 |
| 工具层**依赖注入** | `studio-tools.ts` 运行时不依赖 `@kn/common`，测试不需要加载整棵 React 树 |

## 用法

### 人：图形界面

`pnpm desktop:dev` → **侧边菜单 → 插件开发台**：

- **新建工程**：输入包名、选一个**工程模板**即可，**不弹目录选择器**，工程建在内置目录里。
- **添加已有目录**：想开发磁盘上已有的工程时才用（这时才需要选目录）。
- 列表自动显示内置目录里的所有工程（包括 **agent 创建的那些**）。
- **开始监听** → 保存文件即自动热更；**构建一次 / 热更到当前窗口 / 停止监听**。
  停止监听 = **解绑 + 把窗口里的开发版一并卸载**（磁盘文件保留，再点开始监听/热更即可装回）：
  开发会话结束了却还把半成品留在窗口里，读起来就是"停止没生效"——菜单/面板/路由都还在。
- **删除工程**：确认后先停止监听、卸载仍在窗口里的热更版本，再把工程目录**连同磁盘文件一起删除**（不可恢复，宿主拒绝删除不是插件工程的目录）。内置目录与已添加目录都可删除；只想停止跟踪而不删文件时仍可用「移除」。
- **生成图标**（调色板按钮）：按工程名/用途生成 `assets/icon.svg` 并把栏位图标换成同一字形——和 agent 用的是**同一个确定性生成器**，生成后按钮下方直接显示这张图。选中工程时，页头会直接显示它**当前**清单里的图标（文件或 URL），不需要先重新生成。
- **AI 生成图标**（星标按钮）：填一句设计要求（可留空），由宿主 AI 模型（`streamKnowledgeText`，与插件其它 AI 功能同一通道）流式设计 512×512 的 SVG。对话框会显示「设计 → 校验 → 修复」阶段、轮次与已接收大小，随时可以取消（取消会中断后端 run）。
  - **生成结果先作为草稿展示**（160px 预览），此时工程文件一个都没动；点「使用这张图标」才写入，也可以「重新生成」。落盘仍是 `assets/icon.svg` + `knPluginStudio.icon` 同一套契约（预览、发布、市场上传全不变），栏位图标不参与。
  - 草稿先过**严格校验**：手写 XML 良构扫描（标签配对、属性必须带引号且不重复、属性值里不能有 `<`、字符引用/实体必须在 XML 合法范围内、无 DOCTYPE/PI、命名空间前缀必须声明）；禁止 `<script>/<style>/<foreignObject>/<image>` 等标签、禁止 `on*` 事件处理属性、禁止非 `#id` 的 `href`/`url()`（含 `http/file/data`、协议相对与相对路径）；引用检查在**解码后**执行：`href` 只做 XML 实体解码（它是 URL 不是 CSS），`fill/style` 等 CSS 值额外解码反斜杠转义（`u&#114;l(`、`&#x75;rl(`、CSS `u\72l(` 都按 `url(` 处理）；描述性文本（`<desc>`/`aria-label`）与注释里的 `<?`/`url(…)` 不算引用；命名空间前缀必须在使用它的元素或其祖先上声明。另限定大小与根元素真实 `xmlns`/`viewBox`（或宽高，`data-*` 不算）。**不合法或含不安全内容的文档绝不写入**：具体问题会交回模型，最多两轮修复。
  - 整轮 120s 超时；失败按原因分类给出可执行提示（未登录 / 断网 / 超时 / 服务错误 / 模型输出不合法），并提供**「改用离线生成」**按钮，确定性生成器始终可离线兜底。
  - 写入后结果卡提供「查看文件」（跳到「文件」页签打开 `assets/icon.svg`）和「撤销」（把上一张图标文件与清单指针恢复回去；首次生成、上一张是 URL/data、或上一张是另一个工程内文件时，会删掉本次生成的 `assets/icon.svg`（非规范拼写如 `./assets/icon.svg` 视为同一个文件）；若上一张文件读不出来，会明确提示“指针已恢复、内容无法写回”）。写入失败会自动回滚到快照，不会出现“文件被覆盖但清单没更新”的半成品。
- 页面显示当前工程的构建状态与日志；下方**「文件」页签**可直接浏览工程源码与静态资源（含生成的 `assets/icon.svg`）——目录树 + 带回行号、**带语法高亮**的只读查看器（`dev.files` 枚举、`dev.readFile` 读取，跳过 node_modules/dist）。高亮走包内自带的轻量 tokenizer（`src/files/highlight.ts`：TS/TSX、JSON、CSS、HTML/SVG、Markdown、YAML、shell、Python；其余按纯文本），不引第三方高亮库；配色按亮/暗主题取两套固定色板（`src/files/CodeView.tsx` 内联样式），不依赖宿主 Tailwind 产物。
- 下方**「数据」页签**：列出当前工程 `plugin.<pluginKey>` 命名空间里的键（大小 / rev / 更新时间），展开看 JSON，可删单键或清空整个命名空间；标题栏显示后端（`sqlite`，或数据库不可用时的 `memory · session`）。插件侧统一用 `@kn/common` 的 `usePluginStorage(pluginKey)` 写入，调试时不用再自己写导出逻辑。

### 人：工程模板

新建时选择工程从哪个贡献点起步（`dev.scaffold({ template })`）。五个模板**都能直接构建通过**，模板只决定起点，不决定能否工作：

| 模板 | 起点 | 生成后改哪里 |
| --- | --- | --- |
| `panel`（默认） | 侧边停靠面板（`dockPanels`） | `src/DevPanel.tsx` |
| `page` | 整页渲染器（`pageTypes`） | `src/CanvasPage.tsx` |
| `settings` | 宿主设置对话框里的面板（`settings`） | `src/SettingsPanel.tsx` |
| `command` | 编辑器 “/” 斜杠命令（`editorExtension`） | `src/slash-command.ts` |
| `blank` | 能装上的空插件 | `src/index.tsx` 里自己加贡献点 |

模板会写进 `package.json` 的 `knPluginStudio.template`（仅作记录）。未知模板会被拒绝，不会静默退回 `panel`。

> 没有「Tiptap 节点」模板：`@tiptap/core` 不是宿主注入模块，插件自带一份会注册到**另一个 ProseMirror schema 实例**上，编辑器会拒绝。`command` 模板因此只贡献斜杠菜单项（`extendsion: []`）。

### agent：工具驱动

插件向 agent 注册了 27 个工具（顶层 `tools`，见 `PluginManager.resolveAgentCapabilities`）：

| 工具 | 作用 |
| --- | --- |
| `listPluginProjects` | 列出内置目录里的工程（含 pluginKey / 入口 / 是否在监听） |
| `createPluginProject` | 在**内置目录**按模板（`panel`/`page`/`settings`/`command`/`blank`）创建工程，**不需要选目录** |
| `writePluginProjectFile` | 写工程文件（自动建父目录），用于改源码 |
| `readPluginProjectFile` | 读工程文件（带行号；编辑前必须先读，宿主强制）。按**序列化字符预算**分页（单页约 9k，便于模型消费），返回 `truncated` / `hasMore` / `nextOffset`——还有后续行时用 `nextOffset` 续读，不要重复读同一段；单行超长会裁剪并标记 `lineTruncated`。上下文压缩器不会改写工具结果原文 |
| `editPluginProjectFile` | 精确替换（`oldString`→`newString`，唯一性校验；改代码优先用它） |
| `listPluginProjectFiles` | 列出工程内源码文件（跳过 node_modules/dist） |
| `searchPluginProject` | 在工程源码里按**子串**搜索（大小写不敏感；返回文件+行号）。日常定位符号用下面的 grep |
| `grepPluginProject` | 在工程源码里按**正则**检索：`pattern`（JS RegExp）+ `include`（glob 或子串，如 `*.tsx`、`src/**`）+ `ignoreCase` / `context`（0–5 行上下文）/ `outputMode`（`content` / `files_with_matches` / `count`）。结果有界（默认 80 条、上限 200；跳过 node_modules/dist 与 >400KB 文件；约 2.5s 时限），返回 `scanned` / `skippedLarge` / `truncated` / `timedOut` —— **截断或超时不得当成「没有更多匹配」** |
| `runPluginProject` | 开始监听 + 把首个构建热更进当前窗口（**实时预览**入口）；可传 `externals` / `focus` / `background`。热更被拒绝时返回 `reloadRejected`（正在运行的版本保留） |
| `buildPluginProject` | 一次性构建 + 热更；可传 `externals`（与会话不同时会重启会话）/ `focus` / `background`；同样会返回 `reloadRejected` |
| `stopPluginProject` | 停止监听、回收子进程，并**卸载窗口里的开发版本**（磁盘文件保留；返回 `uninstalled`） |
| `deletePluginProject` | 停止监听、卸载窗口里的开发版本、**删除工程目录及磁盘文件**（不可恢复；宿主拒绝非工程目录） |
| `deletePluginProjectFile` | **删除工程里的单个文件**（如遗留的旧组件）。只能删工程内的文件，拒绝 `package.json` 与入口文件；必须先 `readPluginProjectFile` 读过；返回被删正文，误删可粘回 |
| `pluginProjectLogs` | 构建日志，用于排查编译错误 |
| `listPluginServices` | **列出已注册的 service 及其提供者**（core=宿主 / 某个已安装插件，插件条目带 `ownerKey`=pluginKey）；`owner` 传 pluginKey 或插件名过滤，`query` 匹配服务名**和成员名**（命中的成员在 `matchedMembers`）。开发时"要调用谁的能力"先查它 |
| `getPluginService` | **一次拿全某个/某几个 service 怎么用**（`names`，1–8 个）：`members`（运行中实例的真实方法/属性/访问器，只读描述符、不执行 getter、不列 `_` 前缀成员）、`type` / `doc`（`@kn/common` 的 `Services` 接口里的类型与说明）、`declarations`（从宿主源码内联的 TS 声明）、`call`（可照抄的取用写法）、`readMore`。`registered: false` = 契约里有但当前宿主没注册；`declared: false` = 别的插件提供的服务，宿主包里没有类型，此时附 `typing`（按真实成员生成的 `declare module '@kn/common'` 骨架）。读不到宿主源码时返回 `sourceError`，`members` 照常给出 |
| `listAgentTargets` | **查看宿主的「当前操作对象」provider 与实时解析结果**（页面/文件/表格/图表/选区…，kind 开放）。插件用 `registerAgentOperationTargetProvider` / `useAgentOperationTargetProvider` 注册后，用它确认是否生效、kind/id/operations 是否正确；可传 `includeTargets:false` 只看 provider。agent 侧查询用内置 `getCurrentTarget` |
| `listPluginIcons` | **查宿主真实存在的图标名**（`@kn/icon` 里的组件），返回 import + 可直接粘的栏位图标代码，以及按用途关键词的 emoji 建议。栏位图标别凭记忆拼名字 |
| `listUiComponents` | **查宿主真实提供的 `@kn/ui` 组件**（写界面前先查它，有对应组件就不手写原生控件 / inline style）。`query` 按名字或用途搜（**中文可用**，如「下拉 选择」「确认 弹窗」；子组件名如 `DialogFooter` 也能找到所属条目），`family`（`form`/`layout`/`overlay`/`navigation`/`feedback`/`data`/`chart`/`utility`）收窄，`limit` 默认 24。每条回 `{ name, family, summary, parts, importLine, snippet, notes, at, available, readMore }`：`importLine` 与 `snippet` 可直接粘，`readMore` 是一条现成的 `readHostApiFile` 调用（props 以源码为准），`available: false` 表示目录里有、这台宿主没导出。另返回 `rules`（必须遵守的 UI 规则）、`families` 与 `uncatalogued`（宿主导出但目录没写说明的名字，带 `query` 时按名字匹配）——导出名取自运行中宿主的 `__KN__.ui`，目录（`src/ui/ui-catalog.ts`）只负责解释 |
| `generatePluginIcon` | **给工程生成图标**：按插件名/关键词选字形配色，离线渲染 SVG 写进 `assets/icon.svg`，把 `knPluginStudio.icon` 指向它，并尽量把源码里那个 emoji 栏位图标换成同一字形 |
| `listHostGlobals` | 列出宿主通过 `window.__KN__` 暴露的全局模块（写 `externals` 前先查它） |
| `listDesktopCapabilities` | **按意图发现桌面能力**（要用桌面能力时先查它）：`query` 是意图/关键词（**中文可用**，如「文件」「截屏」「ssh 隧道」「通知」，空格分隔多个词时要求全部命中），可传 `group`（`system`/`dialog`/`fs`/`window`/`app`/`capture`/`http`/`net`/`shell`/`secrets`/`storage`/`notification`/`background`/`ssh`/`dev`）收窄，`detail: 'summary'` 每条回 `{ name, summary, guards, call, available }`。返回 `groups`（能力目录分组，带标题/摘要/门禁）、`typedGroups`（`desktop.net` / `.browser` / `.secrets` / `.notifications` / `.background` / `.storage` / `.ssh` / `.dev` 的方法）、`uncatalogued`（宿主有、本版本不认识）与 `unavailable`（目录里有、宿主没暴露）——**清单不是绝对真相**。服务注册表只显示服务名 `desktop`，看不到下面的能力面 |
| `getDesktopCapability` | **一次拿全某几个能力的契约**：`{ names: [...] }`（1–12 个，如 `['fs.readFile', 'ssh.exec']`）回 `call`（可直接照抄的调用式）、`params` / `result`（类型表达式）、`guards`（门禁）、`example`、`available`、`typesAt`（源码位置），并把 `declarations`（params/result 的**真实 TS 声明**，按需截断）内联进来——**优先用它替代读整个契约文件**；没找到的名字在 `missing` 里，需要更细的声明按 `readMore` 用 `readHostApiFile` 的 `symbol` 精读 |
| `listHostApiPackages` | 列出可查阅的标准宿主包与类型入口 |
| `searchHostApi` | 在标准包源码里按名字搜索类型/接口（返回文件+行号） |
| `readHostApiFile` | 读取标准包里的一个源码文件，查看真实接口定义；可选 `symbol`（如 `{ package, path, symbol }`）只返回该声明（`export interface/type/const/enum <symbol>`）与行号范围，不再读整文件（`getDesktopCapability` 的 `readMore` 就是这种用法） |
| `installPluginDependencies` | 安装第三方 npm 包（调用 npm/pnpm/yarn 并写入 package.json）；可传 `background` |
| `listMyPlugins` | 列出我在市场上的提交/已上架插件（拿 pluginId、审核状态） |
| `publishPluginProject` | 构建并上传产物，然后上架（提交审核）或发布新版本；**图标默认自动上传**（读清单里的 `knPluginStudio.icon`）；可传 `background` |
| `upgradePluginVersion` | 把已安装插件升级到市场里的目标版本 |

#### 宿主能力发现（推荐顺序）

插件只能用宿主 `desktop` 服务提供的桌面能力，而能力面**不在**服务注册表里（那里只有一个服务名 `desktop`）。按三步走：

1. **按意图找能力**：`listDesktopCapabilities({ query: '截屏' })` —— 中文关键词可搜，空格分隔多个词要求全部命中；可用 `group` 收窄到一个能力组，`detail: 'summary'` 看一句话摘要 + 门禁 + 调用式。`uncatalogued` / `unavailable` 说明清单**不是绝对真相**（宿主更新或更旧都可能出现），最终以 `available` 与 `desktop.has()` 为准。
2. **一次拿全契约**：`getDesktopCapability({ names: ['fs.readFile', 'ssh.exec'] })` 给 `call` / `params` / `result` / `guards` / `example`，并把真实 TS 声明内联进 `declarations`——**不需要**再读整个契约文件。确实要看声明之外的内容时，按返回的 `readMore` 用 `readHostApiFile({ package, path, symbol })` 只取那一个声明。
3. **写代码（特性检测 + 降级）**：`useOptionalService('desktop')`（组件里）/ `resolveOptionalService('desktop')`（非 React），先 `desktop?.has('<能力名>')` 或 `desktop?.ssh` 判断；Web 端与旧构建缺能力时降级不抛。消费能力**不需要**写进插件 config 的 `services`（那是给“对外提供”用的）。

`getDesktopCapability` 返回的 `guards` 是门禁字典，写错误处理/UI 时逐条对照：
`net-policy`（出网一律过网络策略，私网/LAN/元数据地址默认拒绝）、
`user-confirm`（本次运行内首次连接新主机/打开新来源弹系统确认，用户可能拒绝）、
`fs-allowlist`（路径必须落在 fs 白名单内）、`keychain`（依赖系统钥匙串，可能不可用）、
`window-scope`（会话/任务归当前窗口）、`user-interaction`（会弹原生 UI，可能被取消）、
`sensitive`（返回敏感值，别顺手读）、`destructive`（不可逆）、`developer`（只有开发台这类工具插件需要）。

能力目录与完整清单：`packages/common/src/core/desktop/catalog.ts`（`groups` 的标题/摘要/门禁来自这里；契约按域拆在 `packages/common/src/core/desktop/*`，不再是一个总表文件）。
通用能力组（net / shell / secrets / notification / background）见 [`DESKTOP_CAPABILITIES.md`](./DESKTOP_CAPABILITIES.md)，SSH 的信任模型见 [`SSH.md`](./SSH.md)。

所以你可以直接说：

> 「给我做一个插件：侧边栏显示当前页面的字数统计。」

agent 会：`createPluginProject({ name, template: 'panel' })` → `writePluginProjectFile` 写 `src/index.tsx` 和面板组件 →
`runPluginProject` 热更 → 你立刻能看到效果 → 不满意就继续说，agent 改完重新 `runPluginProject` / `buildPluginProject` 热更
（开发台页面打开时，保存文件会自动重建并热更）→
`buildPluginProject({ writeToDisk: true })` 出 `dist/index.js`，可直接上传插件市场。
试错用的工程用 `deletePluginProject` 清掉，不会在磁盘上留垃圾。

### 长任务：让 agent 自己决定要不要等

构建、装依赖、发布都可能跑很久（`installPluginDependencies` 联网装包、
`publishPluginProject` 构建+上传+提交审核）。上面这四个工具都支持 `background: true`：

```
buildPluginProject({ root, background: true })
  → { background: true, taskId: "bg-3", status: "running", hint: "…" }   // 立即返回

getBackgroundTask({ taskId: "bg-3", wait: true, timeoutMs: 120000 })     // 要等就明确地等
listBackgroundTasks()                                                    // 还有谁在跑
cancelBackgroundTask({ taskId: "bg-3" })                                 // 不再等（不是杀进程）
```

- 不传 `background` = 原来的阻塞行为；传了之后**要不要等由 agent 判断**（可以先写代码再回来查）。
- 等待超时（`timedOut: true`）不是失败，任务还在跑。
- agent 没有在等它时，任务完成会由系统作为一条通知推进对话；正在等就不会重复通知。
- 语义边界（取消不等于中断、刷新后列表清空等）见 **[AGENT_BACKGROUND_TASKS.md](AGENT_BACKGROUND_TASKS.md)**。

### 工程约定

```jsonc
// package.json
{
  "name": "my-kn-plugin",
  "knPluginStudio": {
    "pluginKey": "my-kn-plugin",   // 宿主注册表的键
    "entry": "src/index.tsx",      // 可选，默认按 src/index.ts / index.tsx 查找
    "displayName": "My Plugin",    // 可选
    "template": "panel"            // 可选，仅记录脚手架用的模板
  }
}
```

```tsx
// src/index.tsx —— 默认导出一个 KPlugin 实例即可
import { KPlugin, PluginConfig } from '@kn/common'
import React from 'react'
import { DevPanel } from './DevPanel'

class MyPlugin extends KPlugin<PluginConfig> {}

export const myPlugin = new MyPlugin({
  name: 'My Plugin',
  status: 'ACTIVE',
  dockPanels: [{ id: 'my-panel', title: 'My', icon: React.createElement('span', null, '🛠'), component: DevPanel }],
})
```

**由宿主注入、不要打包进产物的依赖**：`react`、`react-dom`、`@kn/common`、`@kn/core`、
`@kn/ui`、`@kn/icon`、`@kn/editor`、`@kn/plugin-api`。
需要额外的**宿主全局**时用 `externals` 声明（见下）。

> 自动 JSX 运行时（`react/jsx-runtime`、`react/jsx-dev-runtime`）同样由宿主注入，
> 并且解析到宿主**真实的运行时模块**（`__KN__.jsxRuntime` / `__KN__.jsxDevRuntime`），不是 `React` 本体 ——
> React 18 的 `React.jsx` 是 `undefined`，把子路径指到 `React` 会让所有用自动运行时编译的第三方库
> 在渲染时抛 `jsx is not a function`。所以第三方 React 组件库可以直接用，不必自带 React。
>
> 边界：这两个全局是**本次新增**的，比它更旧的桌面客户端不发布它们（那时这条路径本来就是坏的，
> 因为 `jsx` 根本取不到），所以「插件里用自动运行时的第三方库」要求较新的宿主。
> 这正是缺少「最低宿主版本声明」会带来的那类问题，见
> [PLUGIN_STUDIO_GAP_ANALYSIS.md](./PLUGIN_STUDIO_GAP_ANALYSIS.md) 的 B6 / C3。

## 宿主全局与 `externals`

`externals` 声明「这个 import 名不打进产物，运行时去宿主全局里取」：

- 查找顺序：`window.__KN__[名字]` → `window[名字]`；名字取**包名去掉 scope**（`@scope/pkg` → `pkg`，`@kn/chart` → `chart`）。
- 先调 `listHostGlobals` 看宿主到底暴露了什么。`react`、`react-dom`、`@kn/*` 由宿主**始终注入**，不需要声明。
- 声明了宿主机上没有的模块，`runPluginProject` / `buildPluginProject` **会直接报错**（同一窗口内检测，结论可信），
  而不是产出一个运行时才静默变成 `{}` 的产物。构建器里的兜底路径也会 `console.warn` 出缺失的模块名。
- 第三方 npm 包**不是** `externals`：用 `installPluginDependencies` 装进工程，打包时会被打进产物。

```ts
// 例：宿主把 svelte 暴露成 window.__KN__.svelte
await runPluginProject({ root, externals: ['svelte'] })
```

> 注意：子进程的 externals 在 spawn 时固定，所以语义按「声明的生命周期」定：
> `runPluginProject` / `buildPluginProject` **省略** `externals` 表示沿用该工程上一次的声明（点「监听」也不会把 agent 之前的声明弄丢），
> 传 `[]` 才是清空；`buildPluginProject` 传一个与当前会话不同的列表会**重启该会话**（保持原有监听开关）后生效。

## 产物（artifact）适配

开发台接入了内核的产物体系（`@kn/common` 的 `AgentArtifact` + `agent.toolRenderers` /
`artifactRenderers` / 工具的 `artifactFromResult`），所以「agent 建的插件」在会话里是一件
**可打开、可聚焦的产物**，而不是一段 JSON：

```
工具返回 ──artifactFromResult──▶ AgentArtifact ──┬─▶ 产物架（ArtifactsShelf，按 kind:id 去重）
                                                ├─▶ 会话卡片（toolRenderers，带「预览」按钮）
                                                └─▶ 当前工作目标（agent-pane 侧栏预览）
```

| 产物 kind | 谁产生 | id | 侧栏预览 |
| --- | --- | --- | --- |
| `plugin-build` | `runPluginProject` / `buildPluginProject` / `publishPluginProject` | 工程根目录 | **实时渲染插件贡献的 UI** + 构建信息 |
| `plugin-project` | `createPluginProject` | 工程根目录 | 同上（插件还没热更时显示"尚未运行"） |
| `plugin-icon` | `generatePluginIcon` | 工程根目录 | 生成的图标本身 + 字形/配色/清单指向 + 栏位图标片段 |

### 你做的插件怎么产出自己的产物（重要）

上面那套是**内核能力，不是开发台专属**：任何插件都能让自己的结果变成产物。
通道只有三条，**必须同时具备**，否则会出现"没人能点开 / 点开显示「没有这个类型的预览器」"：

```
1. 工具声明   artifactFromResult(result, args) ──▶ AgentArtifact { kind, id, title?, subtitle?, data? }
2. 插件贡献   agent.artifactRenderers: [{ kind, render }]        ← 侧栏预览（按 kind）
3. 插件贡献   agent.toolRenderers:     [{ tool, render }]        ← 会话卡片（按工具名，含「预览」按钮）
```

以「点了工具去触发 Jenkins 构建，想打开这次构建」为例（契约类型都在 `@kn/plugin-api`）：

```tsx
// 1) 数据半：工具结果 → 产物（id 稳定：同一个 job+build 永远一个槽）
const artifactFromResult = (result: any) => result?.buildId
    ? { kind: 'jenkins-build', id: `${result.job}#${result.buildNumber}`, title: `${result.job} #${result.buildNumber}`, data: { status: result.status } }
    : null

// 2) UI 半：按 kind 注册侧栏预览；artifact.data 只是摘要，缺数据时要能按 id 自己取
const JenkinsBuildPane: React.FC<AgentArtifactProps> = ({ artifact }) => <BuildView ref={artifact} />

// 3) 会话卡片：给这次调用一个可点的入口
const JenkinsBuildCard: React.FC<AgentToolResultProps> = ({ artifact, openArtifact }) =>
    artifact ? <button onClick={() => openArtifact(artifact)}>预览构建</button> : null

export const jenkins = new KPlugin({
    name: 'Jenkins', status: '',
    tools: [{ name: 'triggerJenkinsJob', description: '…', inputSchema: {…}, scope: 'any', artifactFromResult, create: … }],
    agent: {
        artifactRenderers: [{ kind: 'jenkins-build', render: JenkinsBuildPane }],
        toolRenderers: [{ tool: 'triggerJenkinsJob', render: JenkinsBuildCard }],
    },
})
```

- **插件自己的 UI 要打开产物**（面板里的「查看」按钮、编辑器节点）：`openAgentArtifact(artifact, conversationId?)`（来自 `@kn/common`）；不带 conversationId 时进入当前会话的侧栏。
- **agent 想再次聚焦某件产物**：宿主工具 `focusArtifact({ kind, id })`——它**只传 kind+id、不带 data**，所以 renderer 不能假设 `data` 存在（开发台的预览就是这样按 `root` 现拉开发会话的）。
- **只映射产物、没登记 renderer** 时，侧栏只会显示一句「没有这个类型的预览器」（`agentPane.noRenderer`）。
- **`data` 要小且可序列化**（跟着会话记录走）：存 id + 摘要，细节让 renderer 现取。
- **长任务**（一次构建几分钟）用 `background: true`：把产物挂到后台任务上（`artifact` 回调按 `running/succeeded/failed` 各返回一次），运行期间它就已经是会话的工作目标。见 [AGENT_BACKGROUND_TASKS.md](AGENT_BACKGROUND_TASKS.md#任务的产物)。
- 契约类型清单：[`packages/plugin-api/src/index.ts`](../packages/plugin-api/src/index.ts)（`AgentArtifact` / `AgentArtifactProps` / `AgentToolResultProps` / 两个 renderer 贡献类型）。
- 这条链路有回归测试：[`plugin-tools.check.ts`](../packages/common/src/core/plugin-tools.check.ts) 里 `checkPluginArtifactsReachTheKernel` 用一个「Jenkins 插件」跑完「声明 → 解析 → 映射 → 产物架 key」全程。

### 预览：插件到底做了什么

侧栏的主内容不是构建元数据，而是**把这个插件真正贡献的组件渲染出来**——数据来自
`usePluginState().plugins`（宿主里活的插件实例），所以热更一次就刷新一次：

| 贡献点 | 预览方式 |
| --- | --- |
| `dockPanels[].component` | 放在固定高度的框里**真实挂载**（左右栏都会找） |
| `pageTypes[].renderer`（`type: 'component'`） | 用一份只读的 stub page 挂载；`editor-component` 只能列出来（需要真实页面数据） |
| `settings.component` | 用插件自己的 registry key 挂载 |
| `editorExtensions` | 列出斜杠命令 / 工具栏 / 气泡菜单 / 页脚 / 浮动窗口 |
| `tools` / `skills` / `menus` / `routes` / `desktopOnly` | 列出名字，回答"它到底做了啥" |

三个让它"真"而不是"像"的细节：

- **CSS 作用域对齐**：每个实时组件外面套 `<div data-kn-plugin="<pluginKey>">`，和宿主的 DockHost 用同一个属性——
  否则插件由 dev-server 注入的、按 pluginKey 限定作用域的样式表不会命中，预览会是一堆没样式的裸 DOM。
- **每个组件独立错误边界**：预览的对象**就是**开发中的代码；某个组件抛错只会变成一个红色的坏框，
  不会把会话/侧栏整棵树带崩（侧栏宿主本身并没有包 boundary）。
- **热更即刷新**：`usePluginState` 在每次插件变更时重渲染，所以 agent 改代码 → watcher 重建 →
  开发台热更 → 预览自动换成新组件。**真正的面板**（不是这个预览）也走同一条路，
  且换的是实现、不是组件身份——见下一节。
- **agent 的能力目录也走这条路**：`useCapabilityProviders` 订阅 `pluginManager` 的 registry
  version，**不是** `PLUGIN_CHANGED`（dev 构建故意不发它，否则每次保存都要重建路由/重挂窗口）。
  所以热更后插件新加/改过的 `tools`、`skills` 会在**下一轮**对话进入 capability catalog；被改名或
  删掉的 skill 同轮从 catalog 移除（`ai/providers/plugin-skill-sync`，不会再和替代者一起出现）。
  不需要重启应用，也不需要"切一下页面"来触发重绑。

关键取舍：

- **id 是工程根目录，不是构建号**：同一个工程反复构建只占产物架里的一格并更新它——
  这才是「这次会话在做的那个插件」；构建号作为 `subtitle`（`#3`）与 payload 存在。
- **失败的构建不产生产物**（没有东西可打开），但会话卡片仍会把编译错误渲染出来。
- **只有"产出东西"的工具才有 mapper**：`list*` / `read*` / `search*` 是检索不是目标，
  映射它们只会把产物架塞满噪音。
- **预览是实时的**：侧栏按 artifact id 去 `dev.status` / `dev.logs` 拉当前会话，并订阅构建事件；
  所以即使模型只调了宿主的 `focusArtifact({ kind: 'plugin-build', id: <root> })`（这种路径**不带 payload**），
  预览照样有内容。预览区在上面（插件做了什么），构建信息在下面（怎么build出来的）。
- **构建成功会自动聚焦**：`runPluginProject` / `buildPluginProject` 成功后把该产物设为当前工作目标，
  右侧立刻能看到它（内核会把目标写进每轮的 `contextNote`）；传 `focus: false` 可以只构建不打扰。
  宿主没挂载侧栏时 `openAgentArtifact` 返回 false，是一次静默 no-op，绝不会让成功的构建变成失败的调用。
- **预览只读**：会拉起/停掉子进程的动作留在「插件开发台」页面里，会话卡片与预览都不会触发它们。

样式注意：卡片与预览渲染在内核会话里（**不在** `[data-kn-plugin="PluginStudio"]` 作用域内），
所以只用宿主已有的 Tailwind 工具类与 `@kn/ui` 组件，跟 `plugin-main` 的 `PageArtifactCard` 一致。

## 真正的热更：一个身份、一次提交、一条绑定

热更走过三版，把结论先放这儿：**它不是「安装」的一个选项，而是注册表的一种状态变化**。
把这句话落实，前面所有的补丁（`replace` 旗标、按名字找目标、`onRejected` 回调）就都不需要了。

### 旧的病灶（都改掉了）

| 病灶 | 后果 |
| --- | --- |
| **身份二元**：注册表/元数据/服务归属按 `name` 索引，而稳定身份是 `pluginKey` | 产物把 `name` 做了 i18n（`name: tt('API 客户端')` → 英文下 `'API Client'`），开发台按清单 `displayName` 找「在不在跑 / 换谁」→ 找不到 → 退化成全新安装 → 撞上已上架的同一插件 → **整个工程一次都没热更成功，且没有任何提示** |
| **没有单一提交点**：install/reload/init/uninstall 各自改 5 处状态 | 半提交态（插件在册、服务被丢）只能靠人肉避免 |
| **槽位包装散在 3 个 `resolve*()` 里** | agent 卡片渲染器、编辑器扩展的组件位**没被覆盖**，纯属"忘了包" |
| **宿主不知道哪个 dev 会话拥有哪个注册项** | 自动热更被绑死在「开发台页面必须开着」，去重/校验/错误文案全在 UI 层 |
| **CSS 由产物在求值时注入** | 一次被拒绝的热更会留下新版样式（面板被"没跑过的代码"重新排版） |

### 现在的结构

```
                    ┌── 身份：pluginKey（唯一注册键；name 只是展示名）──┐
插件工程 ─构建─▶ bundle ─▶ PluginManager.installBundle()                  │
                              │                                          │
                              │  ① 加载 + 校验（注册表还没动）             │
                              │  ② KPlugin.mapComponents() 一次性认领组件身份
                              │  ③ _planEntries()：服务冲突先判、可拒绝    │
                              │  ④ _commit()：列表/索引/元数据/服务/缓存/版本/监听器
                              ▼                                          │
        ┌──────────── PluginDevHostService（宿主持有）────────────┐        │
        │  订阅 desktop:event:dev，把「这个工程的构建」绑到        │        │
        │  「那个 pluginKey 的注册项」上——**与页面是否打开无关**   │        │
        └──────────────────────────────────────────────────────────┘        │
                              ▼                                          │
   resolveDockPanels/PageTypes/Settings/…（纯投影，不再包装）◀──────────────┘
```

**四条不变量**（回归测试逐条断言，见下）：

1. **身份只有 `pluginKey`**。注册表、服务归属（`PluginServiceOwner.pluginKey`）、组件槽位、dev 会话绑定全用它；
   `name` 是展示名，可以随语言、随构建变化。公开 API 仍接受名字（`getPlugin('PluginMain')`、`uninstall(name)`），
   内部先解析成 key。
2. **只有 `_commit()` 改注册表**。install / reload / init / uninstall 都是「构造候选条目 → plan → commit」：
   服务冲突在 plan 阶段判定（**拒绝整个安装**，而不是"装上了但服务没了"），失败一律不改变现状。
3. **组件身份在激活期认领一次**。`KPlugin.mapComponents()` 是**唯一**知道"配置里哪些字段是组件"的地方
   （dockPanels、pageTypes、settings、agent 卡片/侧栏渲染器、编辑器扩展的 bubble/floating/footer/menu/slash）；
   新增贡献点只加一行，热更身份、错误隔离、状态保留自动覆盖。`resolve*()` 因此回到纯投影——
   配置里的组件 **就是** React 拿到的那个函数（预览、dock、管理器三边不会漂移）。
4. **CSS 与代码同一次提交**。产物自带的 CSS 仍随 UMD 发布（必须自包含），宿主另外在提交时写入同一份；
   被拒绝时回滚到上一版样式。
5. **一个插件永远不会变成两个注册项**，而**同一个插件的新构建永远是"替换"而不是"重复"**。
   plan 阶段按「同一声明名 **或** 同一 pluginKey」判定重复：同名/同键的候选只留一个
   （渲染顺序在先者胜：宿主 → 开发版 → 服务器列表），落选者带原因上报；
   而开发版在提交前会先按「注册键 → 工程根 → 宽松身份（名字/pluginKey 归一化）」找到**自己那个旧注册项**并替换它
   ——所以老记录（没有 `pluginKey`）留下的名字派生键不会把热更挡在门外。
   这条正是在修一个真实事故：一个插件先以「名字派生的键」装上（老记录没有 `pluginKey`），后来服务器
   记录带上了 `pluginKey` → **两个注册项、侧边栏菜单两份**，而 `uninstall(名字)` 只会命中其中一个 →
   "卸载没反应、菜单还在"。同时**查找变得宽松**：`uninstallPlugin()` / `getPlugin()` / `hasPlugin()`
   接受注册键、运行时名字、artifact key，并按 loader 那套归一化（`@scope/plugin-api-client` ≡
   `api-client`），所以「用市场记录里的名字去卸载」也能命中正在运行的那个。

### 身份、遮蔽与命名

- **宿主自带的插件不会再从服务器列表装第二份**。开发（和公开分享）启动会打包源码插件，而同一账号的市场里
  可能也装过同一插件：服务器用后端 slug 做键（`bitable`，发布校验 `^[a-z0-9-]+$`），宿主插件用展示名做键
  （`Bitable`），精确比较认不出二者是同一个。过去这条 installed 记录会在 plan 阶段判成冲突并计入
  `failedPlugins`，shell 于是报「插件加载失败」——**开发模式直接起不来**（报错原文
  `Plugin bitable will not activate: it is the same plugin as "Bitable"`）。现在 `init()` 在**下载脚本之前**
  按归一化身份跳过宿主已提供的 installed 记录（日志 `already provided by the host`），宿主打包的那份继续跑；
  `installPlugin()` 远程安装同一插件也直接拒绝，而不是先下载执行再被 plan 拒。这条只针对「宿主已提供」：
  两个第三方插件之间同名/同键仍按上面的 plan 规则只留一个并上报。
- **改名不再是卸载+安装**：runtime 名字变了？注册键没变，那就是同一个条目的一次 reload
  （面板身份、状态都保住）。
- **开发版遮蔽同 pluginKey 的已安装版本**；若清单的 pluginKey 被改过，还会按**工程根目录**（`sourceLabel`）
  找到自己的旧条目，而不是与它并存。按**名字**遮蔽也保留（已发布版本不能和开发者手上那个打架）。
- 卸载会释放该插件的槽位，所以「删了再装」是全新挂载（状态理应重来）。

### 一条绑定，与页面无关

`createPluginDevHost()`（`packages/common/src/core/plugin-dev-host.ts`，由 `App.tsx` 注册成核心服务
`pluginDevHost`）在宿主启动时订阅整个 `desktop:event:dev`：

- 开发台页面 / agent 工具只做**驱动**（start/stop 会话、显式 build 一次）与**读取**结果，不再自己安装；
- 绑定按 build **身份**（`buildCount@updatedAt`）去重——同一个构建会经由「`dev.build` 的返回值」和
  「广播的 build 事件」到达两次，而**会话重启后 build 号会从 1 重来**，所以不能拿 `>` 比大小；
- 每个工程一条串行队列，避免两次到达并发安装同一构建；
- 渲染层重载（dev 下刷新窗口）会把**仍在监听的会话重新绑定并装回**，开发版不会因为刷新而消失；
- 失败原因按工程记在绑定上，页面与 agent 都读同一个字段。

于是「必须开着开发台页面才会自动热更」这条边界**没有了**。

### 调用方按身份寻址

开发台页面、插件管理器、agent 工具与卸载相关的调用**一律传 `pluginKey`**（`pluginRuntimeIdentity(record)`），
而不是记录里的 `name`：`name` 是标签，可能随语言、随发布记录变化，而注册项的身份是键。
宿主侧的宽松查找是兜底（老调用方仍然只传名字），不是让新代码继续传标签的理由。

### 失败一定要说明白

`installBundle()` 返回**类型化结果**：

```ts
{ ok: true,  mode: 'installed' | 'reloaded', key, name, version?, shadowed? }
{ ok: false, key, reason }   // 宿主自己的原话：抛了什么 / API 要几 / 服务被谁占 / 没注册自己
```

- 拒绝发生在**提交之前**，所以「返回失败」= 什么都没变（旧版本、服务、样式都在）；
- 求值期抛错的原文由 loader 捕获（**脚本抛错仍会触发 `load` 事件**，只听 `load` 只知道"没注册"）；
- 开发台页面直接显示这句话；agent 工具落到 `reloadRejected` + `reloadNote`；被拒绝的构建**不会**被记成"已安装"。

### 什么东西会重挂（状态不保）

| 情况 | 行为 |
| --- | --- |
| 组件的 **hook 形状变了**（中间加了 `useState`、挪了 hook） | React 抛「more hooks than during the previous render」。每个贡献点外层有独立错误边界，会**自动重挂一次**（丢掉该项状态，新代码立刻可见），不会炸面板也不会死循环 |
| 贡献的是 **class 组件 / `memo` / `forwardRef`** | 走 `createElement`（不能内联调用），实例重建：看得到新实现，状态不保 |
| 面板**卸载后重装**（停止会话 + 删除工程、换 pluginKey 且无工程根可匹配） | 槽位已释放，全新挂载——这是对的 |
| 编辑器扩展 | 组件位现在**也被包装**；但编辑器本身会随插件变更重配置，所以仍以重挂为主 |
| 路由（`routes[]`） | 组件身份**也保住了**（包装装在 element 的 `type` 上），而且路由**按注册表实时解析**，新增路由不需要重建路由器：见「路由：注册与热更」 |

## 外壳贡献点也是订阅来的

热更本身没问题、但**侧边栏菜单不出现**——同一类 bug 的最后一处：外壳（菜单、设置面板、新手引导、
翻译资源）原来是从 `pluginManager.plugins` 读一次、或在全局 `PLUGIN_CHANGED` 上重读一次。
而开发台热更**故意不发**这个事件（发了就会重建路由器、每次保存都重挂窗口），所以开发版插件的
外壳贡献点永远不出现——尽管它的面板早就随热更刷新了。

现在这四个都改成**读注册表的响应式投影**（`use-plugin-contributions.ts`）：

| 贡献点 | 钩子 | 原来的读法 |
| --- | --- | --- |
| `menus[]` | `usePluginMenus()` | `pluginManager.resolveMenus()` + `PLUGIN_CHANGED`（`SiderMenu`） |
| `settings` | `usePluginSettings()` | memo 依赖 `pluginManager?.plugins`（设置对话框） |
| `tours[]` | `usePluginTours()` | `resolveTours()` + `PLUGIN_INIT_SUCCESS`（TourHost） |
| `locales` | `usePluginLocales()` | 在路由 effect 里（App，同样只被 `PLUGIN_CHANGED` 触发） |

三条实现细节值得记下来（都是实测踩出来的）：

- **订阅必须用 `useSyncExternalStore`，不能是 `useState + useEffect`**。后者的写法在「首次渲染」与
  「effect 里注册监听」之间有一个窗口：落在这个窗口里的那次提交**永远丢失**（没有任何东西会再读一次
  version）。现象就是——开发版在窗口挂载期间装好，侧边栏保持首帧那份菜单列表，插件的入口**整个会话都
  不再出现**（除非之后恰好又有别的提交把它带起来）。`usePluginState()` 现在用 `useSyncExternalStore`
  订阅注册表的 `version`/`onChange`：后者在订阅后会再核对一次快照，窗口不存在了。
  随之而来的不变量是：**任何生命周期操作都必须经 `_commit()` 提交**（它负责 bump version + 通知），
  这条现在有专门的回归断言。
- **插件的翻译在渲染期注册，且要等 i18n 就绪**。实测 i18next 的 `addResourceBundle` **不触发任何事件**，
  所以晚一步注册的文案永远不会触发重渲染；而宿主的 `i18n.init()` 在 effect 里调用、且是异步落地的，
  首帧 `isInitialized` 还是 false——只看 locales 的话，那一次注册就是**永不重试的 no-op**，
  于是所有插件文案都渲染成 key（页头的 `pluginStudio.title`）。现在用 `useI18nInitialized()` 把关。
- 判定标准：**任何"读注册表的 UI"都必须通过订阅它的 hook**（`usePluginState()` 及其派生 hook）；
  直接读 `pluginManager.*` 或依赖全局事件，都会漏掉开发版热更。
- **而"拥有注册表的那一层"必须用显式的 manager，不能用自己提供的 context**。`App` 建了
  `PluginManager`，然后 **提供** `AppContext`——React 里组件看不到自己 provider 的值，所以
  `App` 内部调 `usePluginLocales()` 拿到的是默认值 `undefined`，`pluginLocales` 恒为 `{}`：
  **插件翻译一条都没注册**，所有插件文案渲染成 key（页头 `pluginStudio.title` 就是这么来的）。
  现在 `App` 用 `useRegistryVersion(pluginManager)` + 直接 `resolveLocales()`，且每个
  (语言, 命名空间) 用 `addResourceBundle(lng, ns, bundle)` 注册**裸 bundle**——之前传的是
  `{ translation: {...} }` 整个包装层，实际写进了 `en.translation.translation.*`，只是碰巧因为
  `merge(resources, ...)` 原地改了 i18next 持有引用的那个对象才"看起来正常"。
  这条有**结构性回归断言**（`plugin-hot-swap.check` 里直接读 `App.tsx` 源码，校验它不再调用
  自己提供的 context hooks、且翻译按命名空间注册）。

## 路由：注册与热更

路由是这个体系里唯一**不在 React 渲染树里按 render 解析**的贡献点——它要进路由器。
原本的做法是「启动时把 `resolveRoutes()` 的结果`createBrowserRouter` 进去」，只在 `PLUGIN_CHANGED`
时重建。两个后果（都是实测踩到的）：

- **开发版的路由永远不会注册**：开发台热更走 `pluginManager.installBundle()`，**不发** `PLUGIN_CHANGED`
  （故意的：每保存一次就重建路由器＝整个窗口重挂）。于是侧边栏菜单出来了，点进去 404 / 错误页。
- 同理，任何"启动之后才活跃"的插件（安装、启用）在路由上也只等到下一次远程变更才生效。

现在的结构是两条路并存：

```
路由器（启动时建一次，保持稳定）
└─ "/" 外壳路由
   ├─ 启动时活跃的插件路由（烘焙进树；element 的 type 带稳定身份 → 热更就地更新，不重挂）
   └─ path="*" → <LivePluginRoutes/>   ← 实时解析：usePluginRoutes() + useRoutes()
        ├─ 命中：现在活跃的插件路由（新出现的路由立刻可用，不需要重建路由器）
        └─ 未命中：pluginsReady 之前是 Loading，之后是 ErrorPage
```

- 静态路径永远优先于 `*`，所以烘焙过的路由匹配不变，实时出口只处理树里没有的路径。
- **路由元素也参与组件身份**：`KPlugin.mapComponents()` 把稳定包装装到 element 的 `type` 上
  （只对函数组件；宿主标签/Fragment/Context Provider 原样保留），所以热更时页面**就地更新、不重挂**；
  同一个组件挂多条路由时共享一个身份（API 客户端就把两个 path 指向同一个页面）。
- `resolveRoutes()` 现在**校验并去重**：没有合法 `path` 的路由、以及别人已注册的同名路径，都会被跳过并告警，
  而不是交给路由器去静默遮蔽。

## 探知已安装插件的能力：service

插件之间、插件与宿主之间**唯一正式的互调通道是 service**。所以开发插件时要复用现成能力（文件、上传、页面、AI、桌面能力…），
第一步是知道**有哪些服务、分别由谁提供**，第二步是知道**某个服务怎么调**——开发台把这两件事都做成了只读的发现能力：

```
ServiceRegistry（App.tsx 绑定） ──getBoundServiceRegistry()──┬─▶ listPluginServices（agent 工具）：名字 + 提供者
                                                            ├─▶ getPluginService（agent 工具）：运行时成员 ─┐
                                                            ├─▶ 侧栏「可调用的服务」：名字 + 提供者（实时）   │ 合成一份
                                                            └─▶ 插件预览「提供的服务」                       │「怎么用」
@kn/common 源码 ──dev.hostApi──▶ Services 接口的类型/说明 + 它引用的声明 ─────────────────────────────────┘
```

- **agent · 找服务**：`listPluginServices({ owner?, query? })` 返回 `services`（名字 + 提供者 + 提供者类型，插件条目带 `ownerKey`）、
  `byPlugin`（插件名 → 它提供的服务名，直接回答「这个插件有什么 service」）、`coreServices`，
  外加 `callPattern` 与契约位置提示。`owner` 认 pluginKey 也认展示名（注册表的身份是 pluginKey）；
  `query` 在服务名之外还匹配成员名，所以按意图搜 `upload` 能找到带 `upload` 方法的服务。
- **agent · 拿契约**：`getPluginService({ names })` 把两个来源合成一份答案——
  - **运行时成员**（`members`）：沿原型链读属性描述符得到的方法（带 `arity`）/ 属性 / 访问器。只读描述符，**不执行 getter**；
    `_` 前缀成员与 `constructor` 不列。它回答的是「这个实例上真的有什么」。
  - **宿主契约**（`type` / `optional` / `doc` / `declarations`）：`Services` 接口里这个名字的类型表达式与文档注释，
    以及类型里引用到的声明原文（如 `FileService`）。签名以它为准。
  - `call` 是可照抄的 import 与取用写法；`readMore` 是一条现成的 `readHostApiFile` 调用。
- **两种「不完整」要分清**：
  - `registered: false`：契约里声明了，但当前宿主没注册（Web 端没有 `desktop`、提供它的插件没装）。照样能写调用，运行时会走判空分支。
  - `declared: false`：别的插件提供的服务。它的类型由提供方用模块扩充声明，**宿主包里查不到**，所以只有 `members`；
    结果附 `typing`——按真实成员名生成的 `declare module '@kn/common' { interface Services { … } }` 骨架（签名是 `unknown` 占位，要作者补），
    放进自己工程后就能不带 `as any` 地调用。
  - 读不到宿主源码（Web 端 / 旧桌面端没有 `dev.hostApi`）时返回 `sourceError`，不给 `declared`、也不生成 `typing`
    （不知道契约就不对「宿主有没有声明」下结论），`members` 照常给出。
- **人**：侧栏预览下半部分「可调用的服务」按提供者分组列出全部服务名，插件热更/装卸时自动刷新；
  插件预览里则显示**这个插件对外提供了哪些服务**。
- **调用方式**：非 React 代码 `resolveOptionalService('name')`（可能为空，要判空）/ `resolveService('name')`（不存在即抛）；
  组件里用 `useOptionalService` / `useService`。
- **契约**：每个宿主服务名的 TS 签名在 `@kn/common` 的 `src/core/types.ts` 的 `Services` 接口里——
  `getPluginService` 已经把它读出来了，不必再手动 `searchHostApi` / `readHostApiFile`。服务名必须在该接口里声明才能带类型使用；
  运行时不校验名字，但 typecheck 与补全依赖它。
- **所有权**：插件不能覆盖宿主或别的插件已注册的服务（`ServiceRegistry` 会拒绝重名注册）。
  自己对外提供服务写在插件 config 的 `services` 字段里。

> 边界要说清：开发台现在**只读地**探知能力（服务名、提供者、成员与契约），**不做注册表管理**——
> 安装/卸载别的插件仍然只能通过插件管理器，`agent.tools` 里没有、也不会有卸载别人插件的工具。

## 当前操作对象（AgentOperationTarget）

agent 的「当前操作对象」不是页面专用，而是一个 **kind 开放**的通用模型：页面、文件、空间、多维表格的行、图表、思维导图节点、正文选区……都可以是当前对象。
核心只内置一个 `page` provider（当前可见页 / 会话编辑目标）；其他类型由插件自己描述，agent 通过内置工具 `getCurrentTarget` 查询。

插件注册 provider（React surface 用 hook，卸载自动清理）：

```ts
import { useAgentOperationTargetProvider } from '@kn/common'

useAgentOperationTargetProvider({
  id: 'my-plugin.current-file',
  label: '文件管理器当前文件',
  priority: 90, // 压过可见页(60)/会话编辑目标(80)
  getTargets: () => selected ? {
    kind: 'plugin:my-plugin/file',
    label: '文件',
    id: selected.id,
    title: selected.name,
    summary: '文件管理器中选中的文件',
    capabilities: ['file.read'],
    operations: [
      { tool: 'myPluginReadFile', description: '读取文件内容', args: { fileId: selected.id } },
    ],
  } : null,
})
```

规则：

- `getTargets(context)` 必须**同步、廉价**，不做 I/O；按 `context.conversationId` 隔离，一个会话的目标不能出现在另一个会话里。
- `kind` 用命名空间（`plugin:<plugin>/<object>`）；`operations[].tool` 必须是**真实工具名**，可预填 `args`。
- 同一 `kind:id` 由多个 provider 描述时按 priority 合并，capabilities/operations 取并集。
- 分栏 `AgentArtifact` 已由 `useAgentArtifactTargetProvider` 自动映射，不需要重复写。
- 类型在 `@kn/plugin-api` 的 `AgentOperationTarget` / `AgentOperationTargetProvider`；实现与示例见 `@kn/common` 的 `src/ai/agent-operation-target.tsx`。
- 开发期用 `listAgentTargets` 验证注册；agent 运行时用 `getCurrentTarget` 查询。不要假设当前对象一定是页面，也不要把页面工具套到文件/表格上。

## 图标：两种，别混

插件有两张图标，用途不同、形态不同，**不能互相替代**：

| 图标 | 落在哪 | 形态 | 谁负责 |
| --- | --- | --- | --- |
| 应用里的**栏位图标** | `dockPanels[].icon` / `menus[].icon` | 源码里的 ReactNode | `listPluginIcons` 给出真实存在的图标名 + 可直接粘的代码 |
| 清单/**市场图标** | `package.json` → `knPluginStudio.icon` | 工程内的**图片文件** | `generatePluginIcon` 生成 `assets/icon.svg` |

为什么必须分开：市场列表用 `<img src={resolvePath(icon)}>` 渲染，emoji 字符串会直接变成坏图；
而栏位图标是组件，磁盘上的图片文件在浏览器里拿不到（`assets/icon.svg` 不是可访问的 URL）。

### 生成规则（确定性、离线、可测）

- **字形**：显式 `glyph` → 用途关键词（`chart`→📊、`music`→🎵、`translate`→🌐…约 90 个）→ 插件名里包含的关键词 → 首字符兜底。
- **配色**：显式 `color` → 插件名的稳定哈希 → 9 组调色板。**同一个插件永远得到同一张图**（可 diff、可评审）。
- **产物**：512×512 圆角 + 渐变 + 居中字形的**自包含 SVG**——无外链、无字体文件、无 `<image>`，
  因为市场是通过 `<img>` 加载它的，文档外的东西一个都解析不了。
- **栏位同步**：生成时会顺手把源码里脚手架那个 emoji 栏位图标换成同一字形；
  如果作者已经自己写好了图标（匹配不到那个模式），**绝不改**，只返回片段让人自己粘。
- **零依赖**：不需要网络、不需要 API key、不需要图像编码器（仓库里唯一的 AI 出图在 plugin-ai 内部，
  不是 service，这里刻意不复制它）。

### 从生成到上架

```
generatePluginIcon({ root, keywords: ['chart'] })
  ├─ assets/icon.svg                  ← 自包含 SVG（可在预览里看到）
  ├─ package.json: knPluginStudio.icon = "assets/icon.svg"
  └─ src/index.tsx: 栏位 emoji → 同一字形（或返回片段）
publishPluginProject({ root, version })
  └─ 自动读清单里的 icon 文件 → uploadArtifact(image/svg+xml) → submit({ icon: resourcePath })
```

- 生成结果本身是一件产物（`plugin-icon`，id=工程根目录）：重新生成只更新产物架里的那一格，
  侧栏会直接把图画出来（不传 payload 时按清单回读文件）。
- 已经有设计好的图？把 `knPluginStudio.icon` 直接指向那个文件即可，发布时同样会自动上传；
  已经手工上传过的也可以用 `publishPluginProject({ icon: '<已上传路径>' })` 显式指定。

### 升版也能换图标

图标不是"上架时定死"的：**发布新版本可以换图标**，链路上四段都改了。

| 层 | 改动 |
| --- | --- |
| 后端 | `PluginVersionPublishDTO` 增加 `icon`（可选，≤512，走与上架相同的对象路径校验）；`createVersionInternal` 把**生效图标**记在候选版本上（省略 = 继承插件当前图标）；审批通过时把版本的图标提升到插件（`icon`/`iconMd`/`iconLg`/`iconXl` 四个槽位）——**版本审核通过前市场看到的仍是旧图标** |
| 契约 | `PluginVersionInput` 增加 `icon?`（`@kn/common`） |
| 宿主 UI | "发布新版本"对话框新增图标选择（PNG/JPEG、≤2 MB、正方形、≥120×120），显示"当前 vs 待替换"并可一键恢复；`openPublisher` 的 prefill 会把调用方已上传的图标带进去 |
| 开发台 | `publishPluginProject` 升版模式同样上传并下发图标（清单没有图标就**不带该字段**，绝不凭空造）；开发台页面上的发布也会先把工程图标上传好再交给向导 |

顺带修掉一个错：`uploadArtifact` 以前把**所有**上传都强制标成 `text/javascript`，
图标（`image/svg+xml`）会被错误标记；现在沿用调用方 Blob 的类型。

## 打包分发

开发台的构建产物就是标准插件 UMD 包：

```
dist/index.js   ← 自带 __KN__.definePlugin 注册代码与 apiVersion 2.2.0
```

把它上传到插件市场即可安装（与仓库里其他插件完全同一条链路）。

## 测试

```bash
# 无需 Electron
pnpm test:plugin-dev

# 真实 Electron：preload 白名单 + IPC + 子进程 + 事件推送 + 路径白名单
pnpm test:plugin-dev:electron
```

| 测试 | 数量 | 覆盖 |
| --- | --- | --- |
| `bundler.test.mjs` | 54 | 清单解析、esbuild 打包、宿主模块 shim、注册代码、构建错误上报、**五个模板逐个构建并注册**、**externals 解析（命名空间 / window 兜底 / 缺失告警）**、**`react/jsx-runtime` 走宿主真实运行时（假运行时路由 + 真 React 元素）** |
| `dev-server.test.mjs` | 10 | NDJSON 协议、文件监听重建、stdin 手动构建、错误隔离、干净退出 |
| `manager.test.mjs` | 35 | **失败重建**立即释放等待、错误上报、会话存活、恢复；防回归「卡 30s」；**子进程启动即崩（缺 esbuild 那种）被判为 failed、快速失败、并把 stderr 原文带进 error 与日志**；**删除工程（拒绝非工程 / 拒绝标准目录 / 停止会话并删文件）**；**externals 的沿用与清空语义**；**删单个文件（越界 / manifest / 入口 / 目录 / 不存在全部拒绝，并回显正文）** |
| `host-api.test.mjs` | 14 | 标准包枚举/搜索/读取、越界与未知包拒绝 |
| `project-files.test.mjs` | 33 | 工程文件枚举/搜索/过滤、跳过 node_modules、截断上报；**`.svg` 静态资源可见**；**grep（正则、交替、大小写、glob 与子串 include、上下文行、三种输出模式、匹配上限、非法正则、扫描量上报）**、glob 编译、IPC 参数类型校验 |
| `package-install.test.mjs` | 20 | 包名/版本校验、管理器探测、argv 构造、假 spawn 安装 |
| `tailwind.test.mjs` | 12 | 用宿主配置编译插件工具类、去除 @keyframes、空工程 |
| `packaged-studio-deps.test.mjs` | 28 | **打包布局回归**：用真实 `afterPack` 钩子物化依赖，然后在**没有源码树**的前提下跑子进程——入口 `.mjs` 与 esbuild 都在 asar 外且可解析、平台二进制可 spawn、tailwind/postcss 与宿主配置就位并**真的编译出插件 CSS**、宿主标准包可读、**manager 从 `Resources/` 解析运行时且解析出的路径不含 `app.asar`** |
| `studio-tools.test.mjs` | 314 | **agent 工具面**：名称/描述/schema、create→write→run→build→list→stop 的每次能力调用、**模板与 externals 透传和校验**、**删除工程与自卸载**、**删单个文件与「未读不许删」**、**service 发现（提供者归属/按 pluginKey 与名字过滤/成员名匹配/无注册表兜底）**、**service 契约（`getPluginService`：运行时成员不含私有成员且不执行 getter、对真实 `Services` 接口逐成员解析、声明内联与 `readMore`、已声明未注册、别的插件的服务与模块扩充骨架、无 `dev.hostApi` / 读源码失败时的降级）**、**产物聚焦（含 focus:false 与坏预览不拖垮构建）**、失败装订、缺能力提示、失败不装旧产物、**只读发现可以、注册表管理不在**、**宿主能力发现（意图搜索/摘要视图/能力目录注入与旧宿主降级、`getDesktopCapability` 的声明内联与 `readMore`）**、**当前操作对象 provider 的列表/解析/旧宿主降级** |
| `surface.test.mjs` | 31 | **产物声明**：mapper 与工具面一致、kind 与预览一致、构建/发布/工程/图标的 payload、失败不产生产物、id 稳定（同工程重建/重生成只占一格）、`focusArtifact` 无 payload 路径、垃圾输入不抛 |
| `files/highlight.test.mjs` | 78 | **文件页签高亮**（包内 `pnpm --filter @kn/plugin-plugin-studio test` 也跑）：扩展名→扫描器映射、行数/正文不丢、TS 关键字/字符串/注释/数字/模板字面量跨行、块注释跨行、未闭合字符串止于行尾、JSX 标签与属性、JSON/YAML/CSS（at-rule、十六进制色、自定义属性）、markup 标签与跨行注释、markdown 标题/列表/行内代码/链接/围栏、shell 变量与关键字、Python 三引号、纯文本、垃圾输入不抛错、2000 行 <400ms |
| `icon-art.test.mjs` | 53 | **图标**：同插件同图、关键词/显式字形/首字母兜底、配色哈希与显式色、SVG 自包含与转义、栏位片段、只改该改的文件（不动手写图标、兼容 legacy `knPlugin` 块）、清单读取与 mime/可上传判断；**撤销**（读取当前图标、恢复文件+清单指针、首次生成的删除、URL/data 指针、缺 `deleteFile` 的降级、`./assets/icon.svg` / 反斜杠 / 大小写这类非规范指针按同一文件处理（大小写不敏感卷上不会误删）、旧内容读不出时明确上报） |
| `icon-ai.test.mjs` | 99 | **AI 图标校验器与设计循环**：提示词/修复提示词、从围栏/散文里抽取 SVG、XML 良构扫描（未闭合/不匹配/裸 `&`/非法实体与字符引用/字面控制字符/重复属性/命名空间前缀作用域、QName、保留前缀绑定、声明名校验，注释/CDATA 里的控制字符/嵌套引号/DOCTYPE/真实 PI（注释与 CDATA 里的 `<?` 不算））、根属性边界（`data-xmlns`/`data-viewBox` 不算真实声明）、sanitize（补 `xmlns`、转义裸 `&`、去 XML 声明）、安全拒绝（script/style/foreignObject/image/事件属性/非 `#id` 的 href 与 url()/javascript:/@import，含实体与 CSS 转义编码的 `url()`/`href`）、设计循环（首轮成功、修复后成功、修复预算耗尽、超长、超时、外部取消、进度阶段、错误分类） |
| `icon-pipeline.test.mjs` | 20 | **AI 图标落盘闭环**：模型回复 → 抽取/sanitize/校验 → 写真实临时工程（`assets/icon.svg` + 清单指针）→ 读回撤销快照 → 确定性图标被 AI 覆盖后撤销还原 → 首次生成撤销删文件/删指针 → 恶意回复在写入前被拒绝 |
| `studio.smoke.mjs` | 63 | 真实 `PluginManager.installPluginFromSource` + Blob URL + 真实 loader；热更替换、单实例、坏代码不中断、恢复；**热更保身份（同一 dock 面板组件跨两次重建仍是同一个函数）、换实现可见（同一身份渲染出 `panel-v3`）、求值即抛的产物被拒绝、不动正在运行的版本、且拒绝原因里带着产物抛出的原文（`boom at eval`）**；**内置目录建工程、五个模板都能构建、删除工程、工程内删文件**；**产物管线（mapper 按工具名注册、卡片/预览贡献、产物架从 transcript 派生）**、**把活的插件面板真的渲染成 markup**、**真实 ServiceRegistry 把服务归属到插件** |
| `electron.smoke.mjs` | 36 | 真实 preload 能力白名单、`dev.*` IPC（含 `dev.remove` / `dev.deleteFile`）、`ELECTRON_RUN_AS_NODE` 子进程、`desktop:event:dev` 推送、**无对话框 scaffold + 模板 + list + 读写/删除文件**、越界路径拒绝 |

`pnpm test:plugin-dev` 合计 778 项检查。

热更机制自己还有一组纯 Node 断言（`packages/common`，`pnpm check` 的一部分，不进 `test:plugin-dev`）：

| 检查 | 数量 | 覆盖 |
| --- | --- | --- |
| `plugin-hot-swap.check.ts` | 145 | **稳定身份**（重新解析拿到同一个函数、同一实现不计数、换实现只 +1、按 pluginKey 归档、release 后重新挂载、非组件贡献原样透传）、**内联调用**（host 直接调用返回实现的值，而不是一个 element）、**hooks 归属**（带 `useState` 的实现经稳定包装能正常渲染；class 组件走 React 实例化）、**钩子形状判决**（只重挂一次、普通错误只报不重挂）、**已挂载面板重解析**（换贡献→用新的、消失→留快照、无变化→数组不变）、**manager 原子性**（身份跨 reload 不变 + 渲染出新实现、只留一个实例、服务不丢、求值抛错 / 从未注册自己 / API 不匹配一律回滚、改 displayName 换名不留双份、卸载释放槽位）、**一个插件不会变成两个注册项**（同名或同 pluginKey 只留一个、菜单只贡献一次、按记录的 label 也能卸载、重复安装不叠加、老记录用名字派生键时开发版是"替换"而不是被当成重复拒绝）、**路由**（插件一活跃即可解析、element 的 type 是稳定身份且两条同组件的路由共享它、热更后同一身份渲染出新页面、重复路径只留一条）、**外壳贡献点即时可见**（菜单/设置面板/引导/翻译在开发版装好后即可解析，且下一次构建全部跟着换新）、**每次变更都可观测**（init/安装/热更/卸载/remove 都 bump version 并通知监听器；被拒绝的安装不动 version；取消订阅后不再回调）、**CSS 事务**（首次提交应用样式、产物求值后抛错/被 plan 拒绝都回滚上一版、空 CSS 清规则、卸载移除）、**App 接线**（不得调用自己提供的 context hooks、翻译按命名空间注册）、**宿主插件不可被顶替**（名字归一化后与宿主插件同名的开发版必须"并列"而不是替换宿主）、**拒绝时说明原因**（loader 抛错原文 / 没注册自己 / API 版本双方 / 名字已被占用，逐条断言措辞）、**同 pluginKey 的已安装版本被遮蔽**（名字不同也认得出、只留一个、身份不变） |
| `plugin-dev-host.check.ts` | 26 | **宿主侧 dev 绑定**：watch 立刻装当前构建、后续构建**无需任何页面**自动安装、同一构建的两次到达（`dev.build` 返回值 + 广播事件）只装一次、失败重建不安装、被拒绝的构建记录原因并可在下一次恢复、unwatch 后不再安装、会话重启后 build 号从 1 重来仍会安装、显式 build 转发 writeToDisk/externals 且只装一次、渲染层重载会重新绑定仍在监听的会话、没有桌面 dev 能力时是惰性的 |

后端（`backend/knowledgecloud`）：`mvn -o -pl knowledge-service/knowledge-wiki -am -Dtest=PluginApplicationTest test` —— 20 项，覆盖「升版带新图标记在版本上 / 不带则继承 / 审批通过后提升到插件」。
；`pnpm test:plugin-dev:electron` 另有 36 项（需要先构建出 `out/preload/index.js`）。

## 能力清单（`desktop.dev.*`）

| 能力 | 作用 |
| --- | --- |
| `dev.start` | 启动/重启工程会话（子进程 + 监听），返回首个构建 |
| `dev.build` | 一次性构建，等到新构建落地再返回；`externals` 变化会重启会话 |
| `dev.stop` | 停止监听、回收子进程 |
| `dev.status` | 单个或全部会话状态 |
| `dev.logs` | 会话日志尾部 |
| `dev.scaffold` | 按 `template` 写模板工程；**省略 `parentDir` 即用内置目录**，返回 `managed: true` |
| `dev.list` | 枚举工程目录 |
| `dev.readFile` / `dev.writeFile` | 读写工程文件（agent 改源码用） |
| `dev.hostApi` | 只读标准宿主包源码：列出包（无参）/ 搜索（`query`）/ 读文件（`package`+`path`）/ **只取一个声明**（`package`+`path`+`symbol`）/ **按名字解析声明**（`symbols`，跨模块返回 file:line）/ **只取接口成员**（`package`+`path`+`members`，如契约里的某条能力） |
| `dev.files` | 枚举/搜索/grep 一个工程的源码文件：列出（无 `query`/`pattern`）/ 子串搜索（`query`）/ 正则检索（`pattern` + `include`/`ignoreCase`/`context`/`outputMode`），带 `scanned`/`truncated`/`timedOut` 完整性上报 |
| `dev.installDependencies` | 在工程目录里安装第三方 npm 包（自动识别 npm/pnpm/yarn，校验包名） |
| `dev.remove` | 停止会话并**删除工程目录**；拒绝没有可读 `package.json` 的目录与用户标准目录（Documents/Downloads/Desktop/temp/userData） |
| `dev.deleteFile` | **删除工程内的单个文件**（`root` + `path`）：`realpath` 限定在工程内，拒绝 `package.json`、入口文件、目录与不存在的文件；返回被删正文（≤200 KB）供撤销 |

配套宿主服务（都在 `packages/core/src/App.tsx` 注册，插件用 `useOptionalService(...)` 取）：

| 服务 | 作用 |
| --- | --- |
| `pluginHost` / `pluginManagement` | 注册表视图与生命周期。**`installBundle(bundle) → PluginInstallOutcome`** 是热更入口（类型化：`mode` 说明这是首次安装还是热替换、`reason` 说明为什么被拒绝）；`installFromSource()` 是它的布尔前身，保留兼容 |
| `pluginDevHost` | **dev 会话绑定**：宿主订阅 `desktop:event:dev`，把「某个工程的构建」绑到「某个 pluginKey 的注册项」。开发台页面与 agent 工具只驱动它（watch / unwatch / build）并读结果——所以**关掉开发台页面也会继续热更** |

热更与「卸载自己刚热更进去的那个开发版本」是开发台唯一会**改动**注册表的操作：
能力**发现**是只读的（`listPluginServices` / `getPluginService` + 侧栏服务目录），但
**开发台不安装/卸载别人的插件**——那是插件管理器的职责，
agent 工具面因此没有 `listInstalledPlugins` / `uninstallInstalledPlugin` 这类管理工具。
删除工程仍走同一个路径白名单（内置工程目录位于 `userData`，已添加目录经文件夹对话框授权），
但会**拒绝**不是插件工程的目录，避免「删工程」变成「删用户目录」。

删单个文件（`dev.deleteFile`）比通用的 `fs.remove` **刻意更窄**：`realpath` 之后必须落在工程目录内，
并且拒绝 `package.json`、入口文件和目录。通用删除能力（能删白名单内任意路径，含 `~/Documents`）
**不**通过开发台暴露给 agent——需要它时应该由调用方自己去 `desktop.invoke('fs.remove')`，
而不是让模型拿着它删磁盘。

## 第三方依赖、宿主全局与 Tailwind

- **第三方 npm 包**：用 `installPluginDependencies({ root, packages })`（或设置面板外的手动 `npm install`）装到工程目录。
  打包时第三方包会被打进产物；`react`、`react-dom`、`@kn/*` 仍由宿主注入。插件运行在浏览器环境，
  不能用 Node 内置模块；带原生二进制的包不支持。安装需要网络，并会执行包管理器（可信开发机使用）。
  想让某个库**共享宿主那一份**而不是打进产物，用 `externals`（见「宿主全局与 `externals`」）。
- **Tailwind**：直接在源码里写工具类即可。构建时 dev-server 会用宿主的 `@kn/ui/tailwind.config` 把你的类
  编译成 CSS，并用一个按 pluginKey 命名的 `<style>` 注入到宿主窗口（热更时替换，不会堆叠）。
  无需自己写 `@tailwind` 指令；宿主已注入的 `react`/`@kn/*` 依赖不要重复安装。
  打包后的 app 没有 `@kn/ui` 可解析，所以那份配置由 `afterPack` 随包发出、并透过
  `KN_TAILWIND_CONFIG` 传给子进程（见「打包后的运行时依赖」）。
- **样式隔离**：插件用的是宿主的 Tailwind 配置，类名与宿主一致；如果把这些全局类规则直接注入，就会在加载时
  覆盖宿主自己的样式。因此编译产物会被限定在 `[data-kn-plugin="<pluginKey>"]` 作用域内，宿主渲染插件的
  侧边面板时会打上对应属性，插件样式只影响自己的 DOM，不会改到宿主。
  （注意：通过 `createPortal` 渲染到 `document.body` 的内容在作用域之外，只能用宿主已有的工具类。）
## 已知边界

- **Node 测试覆盖不到渲染层**：`check:*` 直接在 Node 里驱动真实的 `PluginManager`（注册表、身份、
  提交、回滚、CSS 事务、通知流都是真断言），但**侧边栏真的渲染出几条、`LivePluginRoutes` 的出口、
  边界重挂**都需要真实 DOM。因此 `App` 与注册表的接线改用**结构性断言**兜底（直接读 `App.tsx`
  源码校验），其余部分靠"开发台自报窗口内状态"来一眼定位故障层，而不是靠猜。


1. **主进程代码不能热更**：热更只覆盖窗口内的插件模块；改了 `apps/desktop/src/main/**` 仍需重启。
2. **hook 形状变了会丢掉那一个组件的 state**：给组件中间加/挪 hook，React 无法复用旧 hook 列表，
   边界会**自动重挂一次**（新代码立刻可见，状态从零开始）——与 React Fast Refresh 的处理相同。
   class 组件 / `memo` / `forwardRef` 贡献同理：能看到新实现，但实例会重建。
3. **会话本身不跨应用重启**：宿主绑定是内存态（重新启动客户端要重新「开始监听」）。
   但**渲染层重载**（dev 下刷新窗口）会重新绑定仍在监听的会话并装回开发版。
4. **一个插件不能发布别人已占用的 service**：这种情况下它**不会被激活**（宿主拒绝半提交），
   原因会回给调用方；宿主自带的插件冲突也按同一条规则处理（在 `failedPlugins` 里报出来）。
5. **插件是可信代码**：本地构建产物在宿主窗口内执行，拥有与宿主相同的权限。只在开发机上使用。
6. **文件路径白名单**：`dev.*` 的每个路径都经过与 `fs.*` 相同的 allowlist（标准用户目录 +
   对话框授予的目录）。内置工程目录位于 `userData`，本来就在白名单内。
7. **只读发现 ≠ 注册表管理**：开发台会**读**已安装插件的能力（服务名与提供者、贡献点），
   但只**改**自己构建的产物——热更，以及卸载「自己刚热更进去的那个开发版本」（删除工程时顺带清掉）。
   安装/卸载其他已安装插件属于插件管理器的能力，不通过开发台的工具暴露给 agent。
8. **托管外的东西不猜**：`externals` 只能声明宿主已暴露的全局模块（先 `listHostGlobals`），
   声明错的模块会**在构建前报错**；`@tiptap/core` 不在宿主注入清单里，
   所以没有「自带 Tiptap 节点」的模板——插件自带一份会注册到另一个 ProseMirror schema 实例上。

## 打包后的运行时依赖（build 完也要能用）

开发台的编译能力跑在**子进程**里，需要的东西都不在 `out/**` 里，而 electron-builder 的
`files` 只含 `out/**`（并排除 node_modules）。所以 `afterPack` 钩子
[`apps/desktop/scripts/prepare-studio-deps.cjs`](../apps/desktop/scripts/prepare-studio-deps.cjs)
会在打包时把运行时装到 **`Contents/Resources/kn-studio-runtime/`**（一个**普通目录**，
不是 `app.asar.unpacked`）：

| 装什么 | 谁用 | 缺了会怎样 |
| --- | --- | --- |
| 子进程入口 `dev-server.mjs` / `bundler.mjs` / `tailwind.mjs` | `ELECTRON_RUN_AS_NODE` 子进程 | manager 找不到随包发的那份就回退到 asar 内，子进程一加载就 `MODULE_NOT_FOUND` |
| `esbuild` + 目标平台二进制 | 编译插件源码（`bundler.mjs`） | 一构建就失败 —— 开发台**完全不可用** |
| `tailwindcss` / `postcss` / 宿主 `tailwind.config` | 编译插件 CSS（`tailwind.mjs`） | 面板/页面**没有样式**（裸 DOM） |
| 宿主标准包源码（`common`/`core`/`ui`/`icon`/`editor`/`plugin-api`） | agent 的 `searchHostApi` / `readHostApiFile` | AI 写插件时查不到真实接口（回归测试同时断言**候选路径能在打包布局里找到这棵树**——曾经只复制文件、却指向一个不存在的旧目录） |

三条硬约束（都是实测踩出来的，改这里前先读）：

1. **子进程要读的东西必须物理落在 asar 外**。不只是原生二进制——asar 里的 `.mjs`
   在打包运行时 `existsSync` 判定为「不存在」（实测对 asar 内那份返回 true、
   对 `app.asar.unpacked` 下的那份返回 false），于是 manager 会回退去 asar 里取，
   子进程在真正的 Node 里一加载就 `MODULE_NOT_FOUND`。
2. **运行时要放在一个「不用反推」的普通目录里**。前两版都栽在这里：
   先是用 `..` 层数反推 `app.asar.unpacked`（层数随 bundle 深度变化，差一层就去找
   `out/main/dev-server.mjs`），改成重写 `app.asar` 段之后，打包主进程里
   `existsSync` 仍然对那个位置返回 false。现在直接放 `Resources/kn-studio-runtime/`，
   manager 用 **`process.resourcesPath`** 定位——既天然在 asar 外，也不需要任何路径反推。
3. **不能用 `NODE_PATH` 兜底**。ESM 解析器不认它（对 `import()` 无效），所以依赖必须放在
   *从 `dev-server.mjs` 所在目录向上查找就能命中* 的位置——也就是它同层的 `node_modules/`。
   `manager.mjs` 通过 `KN_TAILWIND_CONFIG` 把随包发出的宿主 Tailwind 配置传给子进程。

依赖按**真实 Node 解析结果**物化（每个包用它真实目录上的 resolver 解析自己的 dependencies），
同名不同版本各自落在自己父包的解析范围内。**去重只能按解析范围做**：把某个包挪到别处复用会让它
自己的依赖跟着失效（曾因此让 `@tailwindcss/typography` 的 `postcss-selector-parser` 找不到
`cssesc`，宿主 Tailwind 配置直接加载失败）。

回归测试：`packages/...` 之外，`pnpm test:plugin-dev` 里的
[`packaged-studio-deps.test.mjs`](../apps/desktop/src/main/plugin-dev/packaged-studio-deps.test.mjs)
会用真实钩子物化一份打包布局，然后在**没有源码树**的前提下把子进程跑起来，断言构建成功、CSS 编译出来、
宿主标准包可读。跳过本机制：`KN_SKIP_STUDIO_DEPS=1`（打包仍成功，但开发台编译能力不可用）。

子进程崩溃时会**快速失败并带上 stderr 原文**（例如缺 esbuild 的完整报错），不会被当成
「已停止」而在页面上只显示一句 `dev-server exited with code 1`。
