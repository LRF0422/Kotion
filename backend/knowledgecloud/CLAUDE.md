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

- **Run（一次执行单元）**：状态机不变；**执行在客户端 `RunEngine`**（`packages/common/src/ai/host/engine`），
  服务端 `DefaultRunSupervisor` 只做「建档 + 冻结 envelope + 查询 + 记录取消」，
  **没有 loop、没有租约续期、没有 reconcile**。新 run 一律 `host=client`，由客户端 claim/执行/写事件。
- **状态 API（V52）**：`agent_host_lease` / `agent_run_envelope` / `agent_run_input` /
  `agent_run_event_batch` / `agent_run_terminal` / `agent_client`；端点
  `/runs/{id}/claim|heartbeat|release|events|checkpoint|finalize|inputs|todos|state`。
  事件由客户端编号、服务端用 `baseSeq` CAS 裁决；checkpoint 保留客户端 schema（含 `inputMessageCount`）。
- **LLM 网关（仅服务端内部）**：桌面端已直连模型厂商，`POST /api/agent/v1/llm/stream` 控制器与
  SSE bridge 已删除；`LlmGateway` 仅供服务端上下文压缩 / 已保存技能编译等内部调用。
- **断点恢复**：客户端事件写入 `agent_run_event`（batch 幂等），checkpoint 写 `agent_run_checkpoint`；
  崩溃/换页后另一 host 通过 claim 拿 checkpoint + 未消费 inputs 继续。`agent_run_terminal` 保证 finalize 只投影一次。
- **记忆三层**：工作记忆（checkpoint/工具）、会话记忆（桌面端 `LocalThreadSummarizer` + 本地
  `app.agent` 摘要；服务端 `ThreadSummarizer` 已删除）、长期记忆（桌面端 `LocalAgentMemory`；
  `agent_long_memory` 状态 API 保留）。执行工具已随 loop 删除，P3 在客户端恢复。
- **子 agent / 委派**：服务端 `Delegator` 已删除；客户端引擎已恢复 `delegate` / `wait_for_children`
  （子 run 由同一 host 驱动，父子关系仍用 `parent_run_id`，子 run 不投影进会话）。
- **Plan 模式**：客户端引擎已恢复 `present_plan` + 批准前只读门禁
  （`agent_run_input` 的 `plan_decision` 携带批准/拒绝）。
- **持久目标（V50）**：服务端 Goal 实现已删除（`com.knowledge.agent.core.goal`、`GoalController`、
  `AgentGoal*` 实体/mapper、`Goal*Test`、`agent.goal` 配置）。桌面端由 `LocalAgentGoals` 本地执行；
  V50 表保留为历史。
- **常驻 Agent 团队**：已完全本地化到桌面端 `LocalAgentTeams`（`app.team`）。服务端
  TeamService / TeamScheduler / TeamController / TeamStore 与 `/teams/*`、`/teams/tools` 已移除；
  V51/V56 迁移保留为历史。
- **API**：`/api/agent/v1/**` 保留会话/run 状态/表单/账本/记忆等端点 +
  web 工具端点；`/llm/stream`、`/teams/*`、`/goals/*` 与画像端点已删除；SSE run 事件流
  （`RunStreamer`）已删除，客户端用本地事件 channel。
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
  服务端 loop 已删除；`LlmGateway` 只被无状态代理复用并发闸门，模型调用由代理直接走
  `LlmClientFactory`（流式，转发给客户端）。
- **Multi-agent / Plan Mode**: 服务端实现已随 loop 删除；P3 在客户端 `RunEngine` 恢复
  （子 run 仍用 `parent_run_id`，计划审批走 `agent_run_input` 的 `plan_decision`）。
- **Session Persistence**: 客户端通过 `/runs/{id}/events` 写 `agent_run_event`
  （`batchId` 幂等 + `baseSeq` CAS），checkpoint 写 `agent_run_checkpoint`；服务端不再写 Redis ZSET，
  `DefaultRunEventLog` 只用于读取 lastSeq / 旧数据。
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
