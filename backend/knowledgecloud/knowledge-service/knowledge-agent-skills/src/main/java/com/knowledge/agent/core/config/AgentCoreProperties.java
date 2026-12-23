package com.knowledge.agent.core.config;

import lombok.Data;
import org.springframework.boot.context.properties.ConfigurationProperties;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * AgentCore runtime configuration — the fresh, single source of truth for the
 * redesigned agent (prefix {@code agent}, replaces the deleted V2
 * {@code AgentProperties}; shares the prefix with {@code LlmClientFactory},
 * which owns {@code agent.providers / default-provider / default-model}).
 *
 * <pre>
 * agent:
 *   run:
 *     max-steps: 100
 *     max-delegate-depth: 2
 *     delegate-timeout-seconds: 600
 *     waiting-tools-timeout-seconds: 180
 *   llm:
 *     timeout-seconds: 120
 *     idle-timeout-seconds: 30
 *   tool:
 *     timeout-seconds: 180
 *     max-parallel: 5
 *   context:
 *     max-context-tokens: 60000
 *     compaction-threshold: 0.75
 *     keep-recent-messages: 16
 *     tool-result-max-chars: 12000
 *     client-tool-payload-max-chars: 48000
 *   checkpoint:
 *     enabled: true
 *   event:
 *     ttl-hours: 24
 *     retention-days: 30
 *     max-events-per-run: 2000
 *   memory:
 *     enabled: true
 *     top-k: 5
 *     hot-ttl-days: 7
 *   saved-skills:
 *     enabled: true
 *     top-k: 3
 *     min-score: 0.30
 *     merge-score: 0.55
 *   remote-skill:
 *     enabled: true
 *     stale-ms: 90000
 *     call-timeout-seconds: 30
 *   quota:
 *     enabled: true
 *     create-per-minute: 30
 *     max-concurrent-per-tenant: 0
 *   lease:
 *     ttl-seconds: 30
 *   skill:
 *     web-search: {...}
 *     web-fetch: {...}
 *   session-tasks:
 *     backfill-enabled: true
 *     backfill-limit: 500
 *     backfill-batch-size: 50
 * </pre>
 */
@Data
@ConfigurationProperties(prefix = "agent")
public class AgentCoreProperties {

    private Run run = new Run();
    private Llm llm = new Llm();
    private Tool tool = new Tool();
    private Context context = new Context();
    private Checkpoint checkpoint = new Checkpoint();
    private Event event = new Event();
    private Memory memory = new Memory();
    private SavedSkills savedSkills = new SavedSkills();
    private RemoteSkill remoteSkill = new RemoteSkill();
    private Quota quota = new Quota();
    private Lease lease = new Lease();
    private Skill skill = new Skill();
    private Profile profile = new Profile();
    private SessionTasks sessionTasks = new SessionTasks();
    private BgTask bgTask = new BgTask();
    private Goal goal = new Goal();
    private Team team = new Team();
    private Host host = new Host();

    /** Run loop / task lifecycle settings. */
    @Data
    public static class Run {
        /** Maximum steps (LLM turns) per run before budget suspension. */
        private int maxSteps = 100;
        /**
         * Absolute safety ceiling, independent of the interactive step budget.
         * The client engine fails a run with {@code run_step_limit} at this
         * point so headless goals/teams/plugin tasks cannot loop forever.
         */
        private int safetyMaxSteps = 5000;
        /** Maximum sub-agent delegation depth. */
        private int maxDelegateDepth = 2;
        /** Maximum child runs a single parent may create (0 = unlimited). */
        private int maxChildrenPerRun = 16;
        /** Timeout for a delegated sub-agent run (seconds). */
        private int delegateTimeoutSeconds = 600;
        /**
         * How long a run waits for frontend tool results before the client is
         * presumed detached (seconds). Past this window the run is parked as
         * {@code SUSPENDED/client_detached} — pending calls stay in the
         * checkpoint and a later attach + resume can apply them — rather than
         * failed.
         */
        private int waitingToolsTimeoutSeconds = 180;
        /** Min interval between hot-state flushes carrying assistantText (ms). */
        private long assistantFlushIntervalMs = 1000;
    }

    /** LLM inference settings (provider endpoints live in LlmClientFactory). */
    @Data
    public static class Llm {
        /** Timeout for one LLM inference call (seconds). */
        private int timeoutSeconds = 120;
        /** Idle timeout — max silence before considering a stream dead (seconds). */
        private int idleTimeoutSeconds = 30;
        /** Temperature for planning/summarization calls (deterministic). */
        private double planningTemperature = 0.0;
        /**
         * Global cap on concurrent provider calls across all runs (0 = no cap).
         *
         * <p>Without it, N delegated agents each open a provider stream, the
         * provider throttles every one of them, and the whole conversation looks
         * like "everything times out". One slot is a provider connection held for
         * the duration of one inference, so this is a connection cap, not a
         * request-rate cap.
         */
        private int maxConcurrentCalls = 12;
        /**
         * Per-provider overrides of {@link #maxConcurrentCalls} (provider name →
         * cap, e.g. {@code {deepseek: 8}}). Empty = the global cap only.
         */
        private Map<String, Integer> providerMaxConcurrent = new LinkedHashMap<>();
        /**
         * How long one inference may wait for a free provider slot before it
         * fails with a busy error instead of queueing forever (seconds).
         */
        private int acquireTimeoutSeconds = 180;
        /** Total attempts for one inference, including the first (1 = no retry). */
        private int maxAttempts = 3;
        /** Base / cap for exponential retry backoff on 429/5xx/network errors (ms). */
        private long retryBaseDelayMs = 500;
        private long retryMaxDelayMs = 10_000;
        /**
         * Resume a stream that broke AFTER it started answering by asking the
         * model to continue from the break, instead of failing the run. The
         * partial text is never replayed, so the transcript stays continuous.
         * Disabled automatically for a half-built tool call.
         */
        private boolean resumePartialStream = true;
    }

    /** Tool execution settings. */
    @Data
    public static class Tool {
        /** Per-tool execution timeout (seconds). */
        private int timeoutSeconds = 180;
        /** Maximum parallel backend-tool executions within one step. */
        private int maxParallel = 5;
    }

    /** Context window management. */
    @Data
    public static class Context {
        /** Hard budget for the model context window (prompt tokens). */
        private int maxContextTokens = 60000;
        /** Compaction triggers when estimated tokens exceed max * threshold. */
        private double compactionThreshold = 0.75;
        /** Number of most recent messages always kept verbatim. */
        private int keepRecentMessages = 16;
        /** Tool results longer than this (chars) are truncated. */
        private int toolResultMaxChars = 12000;
        /**
         * Budget for a client-tool DISCOVERY payload — a frontend tool result that
         * hands back tool specs under {@code activateTools} (see
         * {@code ClientToolActivation}).
         *
         * <p>These payloads are indivisible: a head/tail cut leaves invalid JSON
         * and silently drops whole schemas, and a schema that is half present is
         * worth less than none — the model cannot call the tool either way. So
         * they get their own, larger budget instead of
         * {@link #toolResultMaxChars}. One skill's bundle measures tens of KB
         * (a 38-tool skill is ~20k chars), and it is read once per load, not per
         * step; a payload that still does not fit is answered with its tool names
         * plus a note rather than cut.
         */
        private int clientToolPayloadMaxChars = 48000;
        /**
         * How many trailing messages of a finished run feed the conversation
         * (thread) summary. The summary is the only thing carried across runs, so
         * a window too small — or one that ends mid-tool-call — describes the
         * middle of the work instead of its outcome.
         */
        private int threadSummaryTailMessages = 24;
        /** Max characters of one message inside the thread summary prompt. */
        private int threadSummaryMessageMaxChars = 1200;
        /** Model used for L2 summarization; empty = follow the run model. */
        private String compactionModel = "";
        /** Max output tokens for one L2 summarization call. */
        private int summaryMaxTokens = 1024;
        /** Max rendered middle-segment characters sent to the L2 summarizer. */
        private int summaryPromptMaxChars = 20000;
        /**
         * Max characters of one deferred tool's description in the injected
         * directory (0 = omit descriptions, keeping only name + signature).
         * The directory is a constant prefix on every request. It measured
         * ~35k chars for 132 tools, ~200 of which were description text that is
         * already covered by the skill fragments — so 0 is the default.
         */
        private int deferredToolDescLimit = 0;
        /** Max parameters rendered per deferred-tool signature. */
        private int deferredToolParamLimit = 8;
        /**
         * Keep the provider {@code tools} array byte-stable for the whole
         * conversation: a skill-owned (deferred) tool is NEVER merged into
         * {@code tools} after its first call. Merging changes the rendered
         * prefix, which invalidates the provider context cache for every
         * earlier step (the prefix is matched before the messages). The tool is
         * still callable — its directory entry advertises the name/signature and
         * its full schema is returned with the first result.
         *
         * <p>Set false only if a provider rejects a historical {@code tool_calls}
         * whose function is not in {@code tools} (then promotion is required and
         * one prefix invalidation per newly used tool is unavoidable).
         */
        private boolean freezeDeferredTools = true;
    }

    /** Checkpoint (断点) settings. */
    @Data
    public static class Checkpoint {
        /** Whether checkpoints are persisted (recovery requires this). */
        private boolean enabled = true;
    }

    /** Event log settings. */
    @Data
    public static class Event {
        /** Redis hot-tier event TTL (hours). */
        private long ttlHours = 24;
        /** MySQL cold-tier retention (days; 0 = keep forever). */
        private int retentionDays = 30;
        /** Safety cap on events per run (oldest hot events trimmed). */
        private int maxEventsPerRun = 2000;
        /**
         * Rows per cold-tier mirror INSERT. A streaming run emits one event per
         * token, so batching turns one round trip per token into one per batch.
         * Kept modest because a tool.completed payload can be large.
         */
        private int mirrorBatchSize = 100;
        /** Max time an event may sit in the mirror queue before a flush (ms). */
        private long mirrorFlushIntervalMs = 200;
    }

    /** Long-term memory settings. */
    @Data
    public static class Memory {
        /** Whether the memory subsystem is enabled. */
        private boolean enabled = true;
        /** Top-k long-term memories injected at run start. */
        private int topK = 5;
        /** Redis hot-tier memory TTL (days). */
        private long hotTtlDays = 7;
    }

    /** Conversation-derived personal skill settings. */
    @Data
    public static class SavedSkills {
        /** Whether saved-skill creation and automatic retrieval are enabled. */
        private boolean enabled = true;
        /** Maximum saved skills injected into one root run. */
        private int topK = 3;
        /** Minimum deterministic relevance score (0-1). */
        private double minScore = 0.30;
        /**
         * Continuous update: a trusted save request whose best-matching
         * enabled skill scores at least this value merges into that skill
         * (version + 1) instead of creating a duplicate. 1.0 disables merging.
         */
        private double mergeScore = 0.55;
        /** Maximum enabled rows scored for one run. */
        private int candidateLimit = 100;
        /** Maximum saved skills owned by one tenant/user pair. */
        private int maxSkillsPerUser = 100;
        /** Maximum canonical transcript characters sent to the compiler. */
        private int maxTranscriptChars = 24000;
        /** Maximum visible characters retained from one conversation message. */
        private int maxMessageChars = 4000;
        /** Maximum characters retained from one tool result. */
        private int maxToolOutputChars = 1500;
        /** Maximum characters in one generated skill prompt fragment. */
        private int maxFragmentChars = 4000;
        /** Maximum total saved-skill prompt characters injected into a run. */
        private int maxPromptChars = 6000;
        /** Maximum required and optional tool names stored in one skill. */
        private int maxToolNamesPerSkill = 16;
        /** Maximum compiler response tokens. */
        private int compileMaxTokens = 1200;
        /** Optional compiler model override; empty follows the source run model. */
        private String compileModel = "";
    }

    /** Remote (microservice-registered) skill settings. */
    @Data
    public static class RemoteSkill {
        /** Whether remote skills are registered/exposed to the model at all. */
        private boolean enabled = true;
        /**
         * A registering microservice is considered dead after this many
         * milliseconds without a heartbeat and its tools are pruned.
         */
        private long staleMs = 90_000;
        /** Timeout for one remote skill HTTP invocation (seconds). */
        private int callTimeoutSeconds = 30;
        /** Periodic “registered N remote skill(s)” debug log interval (minutes). */
        private int statsLogMinutes = 10;
        /**
         * Remote tool names the agent must never see or call. The registering
         * microservice may keep its own handler; the tool simply stops being
         * registered here.
         *
         * <p>{@code write_page} (knowledge-wiki) is excluded by default: it
         * rebuilds a whole page document from plain text / Markdown
         * ({@code convertToPageDocument} + {@code reconcileTrusted}), which
         * silently replaces a page's block structure. The client-side document
         * tools (`editPage` + `applyEdits` / `insertAtBlockId` /
         * `replaceBlockById` / `deleteBlocks`) are the supported way to edit an
         * existing page; a second, lossier writer with an overlapping
         * description only invites the model to pick the wrong one.
         *
         * <p>Names are matched case-insensitively.
         */
        private List<String> excludedTools = new ArrayList<>(
                Collections.singletonList("write_page"));
    }

    /** Tenant quota settings. */
    @Data
    public static class Quota {
        /** Whether quotas are enforced. */
        private boolean enabled = true;
        /** Max run creations per minute per tenant (sliding window). */
        private int createPerMinute = 30;
        /** Max concurrent active runs per tenant. 0 = unlimited. */
        private int maxConcurrentPerTenant = 0;
        /**
         * What to do when Redis/DB quota state is unreadable. Default false =
         * fail closed (reject the create) so an outage cannot silently lift the
         * rate/concurrency limits; set true only if availability beats spend.
         */
        private boolean failOpen = false;
    }

    /** Distributed run lease (multi-instance fencing). */
    @Data
    public static class Lease {
        /** Lease TTL (seconds); renewed every step. */
        private int ttlSeconds = 30;
    }

    /** Builtin web tools configuration. */
    @Data
    public static class Skill {
        private WebSearch webSearch = new WebSearch();
        private WebFetch webFetch = new WebFetch();

        @Data
        public static class WebSearch {
            private boolean enabled = true;
            private String provider = "tavily";
            private String apiUrl = "https://api.tavily.com/search";
            private String apiKey = "";
            private int timeoutSeconds = 10;
            private int defaultMaxResults = 5;
            private int maxResultsLimit = 20;
        }

        @Data
        public static class WebFetch {
            private int timeoutSeconds = 15;
            private int maxContentLength = 50000;
        }
    }

    /**
     * Derived low-sensitivity user profile settings. Disabled by default so the
     * feature ships behind an opt-in; when off, no extraction or injection
     * happens and existing behaviour is unchanged.
     */
    @Data
    public static class Profile {
        /** Master switch. False = no derivation and no injection at all. */
        private boolean enabled = false;
        /** Extraction model; empty = follow the triggering run's model. */
        private String model = "";
        /** Max characters of redacted transcript sent to the model. */
        private int maxTranscriptChars = 24000;
        /** Max output tokens for one extraction call. */
        private int maxOutputTokens = 1024;
        /** Do not re-extract a session until this many new messages arrived. */
        private int minNewMessages = 8;
        /** Minimum confidence for a trait to be injected into agent context. */
        private int injectMinConfidence = 55;
        /** Maximum traits injected into one run. */
        private int injectTopK = 6;
        /** Maximum characters of the injected profile block. */
        private int injectMaxChars = 600;
        /** Age after which redacted evidence rows are purged. */
        private int evidenceRetentionDays = 90;
        /** Cron for the (P1) daily decay/reap task. */
        private String decayCron = "0 30 3 * * ?";
        /** Hard cap on active traits per user. */
        private int maxTraitsPerUser = 200;
        /** Evidence rows kept per trait. */
        private int maxEvidencePerTrait = 20;
        /** Sessions processed per backfill batch (P1). */
        private int backfillBatchSize = 50;
    }

    /**
     * Cross-session task index ({@code agent_session_task}) settings.
     *
     * <p>Writes are immediate from {@code update_todos} on; this section only
     * controls the ONE-TIME startup backfill of sessions that predate the index
     * (their last task list is mined from {@code agent_chat_session.messages_json}).
     */
    @Data
    public static class SessionTasks {
        /** Master switch for the one-time historical backfill (default on). */
        private boolean backfillEnabled = true;
        /** Max session rows the backfill processes per boot (0 = skip). */
        private int backfillLimit = 500;
        /** Rows read per batch; bounds one query's payload. */
        private int backfillBatchSize = 50;
    }

    /**
     * Background tasks (client executes, server stores).
     *
     * <p>See {@code docs/AGENT_TASK_SERVER.md}. The switch defaults to off so a
     * deployment can ship the code before running V47; turn it on after the
     * migration. Reads stay available when disabled so the UI can still show
     * historical rows.
     */
    @Data
    public static class BgTask {
        private boolean enabled = false;
        /** Heartbeat when the client does not specify one. */
        private int defaultHeartbeatMs = 15000;
        private int minHeartbeatMs = 5000;
        private int maxHeartbeatMs = 300000;
        /** lease TTL = heartbeat * leaseMultiplier. */
        private int leaseMultiplier = 3;
        /** How long a cancelling task may wait for the client to acknowledge. */
        private long cancelGraceMs = 60000;
        /** Tasks in running/cancelling per owner (0 = unlimited). */
        private int maxActivePerUser = 50;
        /** All retained tasks per owner (0 = unlimited). */
        private int maxRetainedPerUser = 500;
        private int maxResultBytes = 16 * 1024;
        private int maxMetaBytes = 32 * 1024;
        private int maxCheckpointBytes = 32 * 1024;
        private int maxProgressBytes = 8 * 1024;
        private int maxErrorChars = 4000;
        private int maxLogsPerBatch = 200;
        private int maxLogLineChars = 2000;
        private int maxLogLinesPerTask = 5000;
        private int maxListLimit = 200;
        /** Rows examined per sweep tick (bounds one scheduler run). */
        private int sweepLimit = 100;
    }

    /**
     * Resident agent team (one per user): the coordinator identity, its
     * members, and the event bus that wakes them. See
     * {@code docs/AGENT_TEAM.md}. Off by default until V51 is applied.
     */
    @Data
    public static class Team {
        private boolean enabled = false;
        /** Dispatcher tick. */
        private long sweepMs = 3000;
        /** Teams examined per tick. */
        private int batchSize = 20;
        /** Events delivered in one coordinator/member wake-up. */
        private int maxEventsPerRun = 10;
        /** Members allowed per team (coordinator included). */
        private int maxMembers = 50;
        /** Delivery attempts per event before it is marked failed. */
        private int maxEventAttempts = 5;
        /** Retry backoff base: attempt N waits N * base seconds. */
        private long eventRetryBackoffSeconds = 15;
        /** Max characters of one inbound event payload. */
        private int maxEventPayloadChars = 32000;
        /** Step budget for a coordinator run. */
        private int coordinatorMaxSteps = 60;
        /** Step budget for a member run. */
        private int memberMaxSteps = 50;
        /** A member/coordinator run suspended longer than this is cancelled and settled. */
        private long suspendTimeoutSeconds = 600;
        /** Stale dispatching claim reclaim window. */
        private long staleClaimSeconds = 120;
        /** Pending events kept per team before ingestion is rejected (0 = unlimited). */
        private int maxPendingEvents = 500;
    }

    /**
     * Durable goals (server-scheduled autonomous runs).
     *
     * <p>See {@code docs/SUPER_AGENT_ROADMAP.md}. P0 dispatches only
     * {@code host=server} goals: the run gets backend tools (web/memory/
     * delegate) and no client catalog, so it needs no open window. The switch
     * exists so a deployment can ship code before applying V50.
     */
    @Data
    public static class Goal {
        /**
         * Master switch for the dispatcher. Off by default: a deployment must
         * apply V50 before turning it on, or every tick would query a missing
         * table.
         */
        private boolean enabled = false;
        /** Dispatcher tick. */
        private long sweepMs = 5000;
        /** Goals examined per tick (dispatch + settle each). */
        private int batchSize = 20;
        /** Non-terminal goals per user (0 = unlimited). */
        private int maxActivePerUser = 20;
        /** Default attempts per trigger when the request omits it. */
        private int defaultMaxAttempts = 3;
        /** Default step budget for a goal run. */
        private int defaultMaxSteps = 100;
        /** A run suspended longer than this is treated as blocked (needs a human). */
        private long suspendTimeoutSeconds = 600;
        /** A dispatcher/settler claim older than this is reclaimed after a crash. */
        private long staleClaimSeconds = 180;
        /** Judge model for {@code text} criteria; empty = the goal/run model. */
        private String judgeModel = "";
        /** Max output tokens for one judge call. */
        private int judgeMaxTokens = 400;
        /** Retry backoff base: attempt N waits N * base seconds. */
        private long retryBackoffSeconds = 30;
        /** Delay before the first run when the caller does not set nextRunAt. */
        private long initialDelaySeconds = 5;
        /** Max characters accepted for one goal's objective. */
        private int maxObjectiveChars = 8000;
        /** Max characters accepted for criteria JSON. */
        private int maxCriteriaChars = 8000;
        /** Pending events kept per goal before new ones are rejected (0 = unlimited). */
        private int maxPendingEventsPerGoal = 50;
        /** Max characters of one event payload (it goes into the prompt). */
        private int maxEventPayloadChars = 16000;
        /** Max goals one ingested event may fan out to (bounds one HTTP call). */
        private int maxEventFanoutGoals = 50;
    }

    /**
     * Client-hosted run state API (V52): lease TTL / claim cooldown and the
     * bounds of the append path. The defaults mirror
     * {@code packages/common/src/ai/host/lease.ts} (TTL 30s, heartbeat TTL/3,
     * cooldown 2s) so both sides of the wire agree without configuration.
     */
    @Data
    public static class Host {
        /**
         * Master switch for the client-state endpoints. Off means claim/heartbeat
         * /events answer "disabled" — useful while V52 has not been applied to a
         * given environment.
         */
        private boolean enabled = true;
        /** Lease TTL granted to a claiming host (ms). */
        private long ttlMs = 30_000;
        /**
         * Extra wait after a lease expires before another host may take it (ms).
         * Covers the window where the old host was only throttled and still
         * believes it is alive: the fence stops its writes, but a side effect it
         * already started would be duplicated.
         */
        private long cooldownMs = 2_000;
        /** Protocol revision echoed by claim; a host must refuse an unknown one. */
        private int protocolVersion = 1;
        /** Maximum events accepted in one append batch. */
        private int maxEventsPerBatch = 500;
        /**
         * Maximum UTF-8 bytes of event payloads accepted in one append batch.
         * The client chunks at a lower ceiling (2.5 MB); this is the server's
         * backstop against a hand-written or older client exceeding
         * {@code max_allowed_packet} in a single INSERT.
         */
        private int maxBatchBytes = 3_000_000;
        /** Maximum characters of one input payload (user message / tool results). */
        private int maxInputPayloadChars = 1_000_000;
        /** Maximum UTF-8 bytes of one checkpoint state (one INSERT packet). */
        private int maxCheckpointBytes = 8_000_000;
        /** Maximum characters of one event payload (LONGTEXT, so this is a sanity cap). */
        private int maxEventPayloadChars = 4_000_000;
        /** Maximum pending inputs returned by claim / the pending-inputs list. */
        private int maxPendingInputs = 100;
        /** Maximum todo items accepted by the session-task sync endpoint. */
        private int maxTodoItems = 200;
    }
}
