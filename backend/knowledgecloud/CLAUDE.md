# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Knowledge Cloud is a Java-based knowledge management system with AI Agent capabilities, built on Spring Cloud microservices architecture.

## Build Commands

```bash
# Build all modules
make build
# or: mvn clean package

# Build without tests (faster)
make build-fast
# or: mvn clean package -DskipTests

# Build specific module
make build-module MODULE=knowledge-gateway

# Run all tests
make test
# or: mvn test

# Run tests for specific module
make test-module MODULE=knowledge-gateway

# Clean build artifacts
make clean
# or: mvn clean
```

## Service Ports

| Service      | Port |
|--------------|------|
| gateway      | 1889 |
| auth         | 8100 |
| system       | 8106 |
| wiki         | 7778 |
| file-center  | 7004 |
| resource     | 8010 |
| widget-hub   | 6667 |

## Architecture

### Module Structure

- **knowledge-gateway**: API Gateway (Spring Cloud Gateway)
- **knowledge-auth**: Authentication service
- **knowledge-service**: Core business services
  - `knowledge-agent-skills`: AI Agent with skills (DeepSeek integration, annotation-driven skills/tools)
  - `knowledge-system`: System management
  - `knowledge-wiki`: Wiki knowledge management
  - `knowledge-file-center`: File management
  - `knowledge-message`: Messaging
  - `knowledge-log`: Logging
- **knowledge-service-api**: API definitions (interfaces, DTOs, enums)
  > `knowledge-agent-api`: ChatMessage/ChatCompletionRequest 等消息 DTO（被 AgentCore 复用）。
- **knowledge-tool**: Core frameworks and utilities
  - `knowledge-core-agent`: Agent SDK — 其它微服务用 `@AgentSkill` 注册远程技能（保留）；agent 侧消费端已重写为 `com.knowledge.agent.core.skill.*`
  - `knowledge-core-boot`: Spring Boot extensions
  - `knowledge-core-common`: Common utilities
  - `knowledge-core-mybatis`: MyBatis extensions
  - `knowledge-core-secure`: Security utilities
  - Other core modules (feign, loadbalancer, oss, permission, etc.)
- **knowledge-ops**: Operations services (admin, swagger, resource, develop, report)
- **knowledge-common**: Shared common code

### AgentCore（从 0 重设计，替代 V1/V2/V3）

`knowledge-service/knowledge-agent-skills` 内新包 `com.knowledge.agent.core.*`（位于应用扫描基包
`com.knowledge.agent` 之内，由应用自带组件扫描注册，**无 spring.factories、无额外 @ComponentScan**）；旧包
`com.knowledge.agent.{channel,core,config,observability,registry,store,tool,controller,v2,v3}` 已删除
（仅保留 `com.knowledge.agent.llm.*` 的 LlmClientFactory 基础设施）。设计文档：
仓库根 `docs/agent-redesign.md`。

> 注意：不要修改 knowledge-core-* 基础架构模块（组件扫描等机制由平台自行管理）；
> agent 模块对平台安全栈的依赖只有一个 `@ConditionalOnMissingBean` 的
> `JwtTokenProvider` 兜底 Bean（见 `AgentCoreAutoConfiguration`），绝不覆盖平台注册。
> 另有只读启动自检 `AgentXssSkipCheck`（读 `knowledge.xss`/`knowledge.request` 配置，
> 只打日志）——它不注册、不覆盖任何 Bean，用来暴露「agent body 没跳过 XSS 过滤」的部署问题
> （见 `docs/agent-redesign.md` §15.1）。

- **Run（一次执行单元）**：状态机 QUEUED→RUNNING⇄WAITING_TOOLS/SUSPENDED→COMPLETED|FAILED|CANCELLED；
  supervisor 负责生命周期/租约/配额，loop（同步驱动、每 run 一线程）负责执行。
- **断点恢复**：事件先落 Redis ZSET 再推流（Redis 失败时同步写 MySQL 冷层兜底，保证"先落盘"）；
  MySQL `agent_run_event` 异步镜像 + `event.retention-days` 保留清理；`agent_run_checkpoint` 每轮推理前落快照，
  hot/cold 取较新者；租约过期后 reconcile 从快照+事件日志重建 loop。
- **记忆三层**：工作记忆（checkpoint 内 scratchpad + 工具）、会话记忆（`agent_thread` 摘要，
  ThreadSummarizer 完成时异步生成）、长期记忆（`agent_long_memory`，页面/空间/用户分级 scope，
  KeywordMemoryRetriever 打分，MemoryRetriever 接口预留 embedding）。
- **子 agent**：`delegate` 工具 → 子 run（parent_run_id 关联、独立预算/事件日志；继承父系统提示/技能片段/记忆/采样参数，
  受租户配额与 `run.max-children-per-run` 上限）；子 run 在独立执行器上自驱，前端 `SubRunWorker` 直接流式并执行其前端工具
  （支持嵌套孙 run）；父日志只有 sub.spawned/sub.completed/sub.failed；取消递归级联。
  **委派异步化（不阻塞主 agent）**：`delegate` 立即回执 `{status:"running", subRunId}`，父 loop 继续自己的步骤；
  子 run 终态后结果以「后台通知」（user 消息，仅入模型上下文、不投影进规范会话日志）注入，或由
  `wait_for_children{subRunIds?, timeoutSec?}` 显式等待并作为工具结果返回。父 loop 仅在真正需要等待时挂起
  （status=SUSPENDED、suspendReason=`children`）：显式等待，或本轮回答写完但子 agent 结果未交付（挂起→注入→再推理）。
  子 run 超时在每步边界检查；checkpoint 的 `delegations`/`pendingChildWaits` 支持崩溃后补偿等待。
- **Plan 模式**：read-only 工具门禁 + `present_plan` 拦截 → plan.proposed + suspend(plan_approval)。
- **持久目标（P0，V50）**：`agent_goal` / `agent_goal_run` / `agent_goal_event` +
  `com.knowledge.agent.core.goal`：`GoalDispatcher` 每 5s 条件抢占 `active→dispatching`，
  用 `supervisor.create` 起一个**只带后端工具**的 run（`host=server`，不依赖客户端）；
  run 终态由调度器轮询验收（`run_completed` / `text`），未过退避重试，上限/超时/超 deadline → `blocked`。
  **事件驱动**：`POST /api/agent/v1/goals/events` → source/type + `eventFilterJson` 匹配 →
  `agent_goal_event` 收件箱 → 目标内顺序派发；事件失败只关事件、不退订。
  API `/api/agent/v1/goals`，`agent.goal.enabled` 开关；goal run `cancelActive=false`，
  绝不取消用户进行中的对话。详见 `docs/AGENT_GOALS.md`。
- **常驻 Agent 团队（V51）**：`agent_team` / `agent_team_member` / `agent_team_event` /
  `agent_team_run` / `agent_team_connector` + `com.knowledge.agent.core.team`。每用户一个团队；
  `TeamDispatcher` 每 3s 在团队空闲时用 `supervisor.create/createChild` 起有限 run（主 Agent 根 run
  投影到会话，成员 run 不投影）；团队工具 `team_spawn` / `team_publish` / `team_inbox` 通过
  `agent_team_run` 按 runId 反查团队身份。**事件源由第三方插件实现**：宿主只存非敏感连接器配置
  （`agent_team_connector`）并接收标准化事件（`POST /api/agent/v1/teams/{id}/events`，`X-Team-Token`）；
  没有内置邮件/GitHub/IMAP 适配器，凭证不落服务端。详见 `docs/AGENT_TEAM.md`。
- **API**：`/api/agent/v1/**`（EditorAgentController，SSE 事件协议 {seq,type,...}）；管理端
  `/admin/ai/**` 用量聚合改读 `agent_run`；模型列表 `/api/v1/models` 不变；远程技能注册
  `/api/v1/skills/*` 契约不变（RemoteSkillController）。
- **DB 迁移 V7**（`script/migration/V7__agentcore.sql`）：agent_run / agent_run_event /
  agent_run_checkpoint / agent_long_memory / agent_thread。旧表保留数据不删。
- **会话日志 + 投影（V26–V28）**：`agent_chat_session.model_messages_json` 是引擎维护的
  **规范会话日志**（`SessionTranscriptProjector` 跨 run 累积），**是模型上下文的唯一来源** —— 客户端只发本轮
  用户消息，不再回传历史；`messages_json` 是由规范日志纯推导的 UI 投影缓存。事实来源仍是 run 日志
  （`agent_run_checkpoint` + `agent_run_event`）。`ChatSessionController` 对客户端只读 transcript，
  PUT 仅 UI 元数据，`/import` 迁移、`DELETE /transcript` 清空。与 `agent_thread`（运行时摘要）职责分离。
  详见 `docs/AGENT_CHAT_SESSION_PERSISTENCE.md`。

### Key Patterns

- **远程技能注册**: 其它微服务用 knowledge-core-agent SDK 的 `@AgentSkill` 注解注册；
  agent 侧 `RemoteSkillRegistry` Redis 持久化 + 启动恢复 + 心跳保鲜。心跳按 **skillId**
  匹配（一个 skill 多个 tool），SDK 每 300s 周期重注册兜底；运维见
  `knowledge-service/knowledge-agent-skills/REMOTE_SKILLS.md`。
- **LLM Abstraction**: `LlmClient`/`LlmClientFactory`（OpenAI 兼容 provider，`agent.providers.*` 配置）；
  base-url/chat-path 归一化在 `llm/ChatEndpoint`（第三方厂家 base-url 已带 `/v1` 时不会拼出
  `/v1/v1/...` 而 404），模型别名/额外 header/404 排查见 `doc/LLM_PROVIDERS.md`；
  AgentCore 的 `LlmGateway` 是唯一调用入口（同步驱动 + 流式工具调用累积）。
- **Multi-agent**: `delegate` 工具创建子 run 并立即回执（异步后台执行，父 loop 继续自己的步骤）；
  子 run 结果以后台通知注入，或由 `wait_for_children` 显式等待后聚合返回。
- **Plan Mode**: mode=plan 时工具门禁只读；`present_plan` 由 loop 拦截为计划审批挂起；
  `POST /runs/{id}/resume` 携带 {action: approve_plan, planDecision}。
- **Session Persistence**: 事件溯源（Redis ZSET 热 + MySQL 冷）+ `agent_run_checkpoint` 快照；
  不再使用旧 `agent_message`/`agent_task_event`（旧表保留备查）。
- **业务报错国际化 + 业务码（knowledge-wiki）**: `WikiException(code, i18n key, 中文兜底)`，`getMessage()`
  按请求语言解析（`WikiMessages` + `i18n/messages*.properties`；前端 request 层注入 `Accept-Language`）。
  新增业务异常必须给 key + 中文兜底，不要再把文案直接写进 `newException("…")`（现有硬编码文案会缺少翻译）。
  平台侧：`BusinessException`（core-tool，`Assert#newException()` 的产物）由 `KnowledgeRestExceptionTranslator`
  的 `@ExceptionHandler(BusinessException.class)` 统一返回 **HTTP 400 + 原始业务码 + 已本地化 msg**
  —— 此前它会落到 `Throwable` 分支变成 500 且业务码丢失。前端按 `msg` 展示、按 `code` 分支
  （权益码 40301/40302 在 400 分支也会弹升级提示，见 `packages/common/src/utils/request.tsx`）。

### Technology Stack

- Java 1.8
- Spring Boot 2.7.1
- Spring Cloud 2021.0.3
- MyBatis
- Nacos (service discovery/config)
- MapStruct (bean mapping)
- Lombok

### Important Notes

- MapStruct annotation processor is configured - rebuild after adding/changing mappers
- Use `mvn clean package` when MapStruct changes don't reflect
- **构建 JDK 17 / 运行 JDK 8**：主代码编译用 `--release 8`（根 pom 的
  maven-compiler-plugin，测试用 `testRelease 17`），因此**主代码里禁止 JDK 9+ API**
  （`Stream.toList()`、`List.of()`、`Map.of()`、`String.repeat()`…）。以前用
  `source/target 8` 时这些能编过，但服务是 Java 8 跑的，运行期直接
  `NoSuchMethodError`（AgentCore 就因为 `load_skill` 回退分支里一个
  `Stream.toList()` 静默杀死了 loop 线程，整轮卡在 WAITING_TOOLS）。
  需要新 API 时用 Java 8 等价写法（`collect(Collectors.toList())`、
  `Collections.emptyList()` 等）。
