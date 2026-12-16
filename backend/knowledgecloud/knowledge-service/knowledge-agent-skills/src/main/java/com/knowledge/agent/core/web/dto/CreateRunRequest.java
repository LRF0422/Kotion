package com.knowledge.agent.core.web.dto;

import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.tool.ToolSpec;
import lombok.Data;

import java.util.ArrayList;
import java.util.List;

/**
 * POST /api/agent/v1/runs request body.
 */
@Data
public class CreateRunRequest {

    /** Conversation/thread id (required). */
    private String conversationId;

    /** Optional name for a delegated child run (shown on its own session). */
    private String agentName;

    private String model;

    /** execute | plan */
    private String mode = "execute";

    /** Conversation history including the latest user message. */
    private List<ChatMessage> messages = new ArrayList<>();

    /** Client-declared (editor) tools — always registered and always offered to the model. */
    private List<ToolSpec> tools = new ArrayList<>();

    /** Skills: prompt fragment plus the names and schemas of the tools they own. */
    private List<SkillInput> skills = new ArrayList<>();

    /**
     * Tools that are CALLABLE from the first step but not advertised to the model
     * with a schema until their first call. Two sources feed it, both intentional:
     *
     * <ul>
     *   <li><b>Overflow past the provider's tool ceiling</b> — the catalog
     *       advertises every callable tool in {@link #tools}, so only what did not
     *       fit lands here.</li>
     *   <li><b>Skills this conversation already discovered</b> — the client
     *       remembers what `load_skill` delivered (its tool result carries the specs
     *       under {@code activateTools}) and re-sends them here on every later turn.
     *       They are routable again without a second discovery round trip, while
     *       {@link #tools} stays byte-identical and the provider's cached prefix
     *       survives.</li>
     * </ul>
     */
    private List<ToolSpec> deferredTools = new ArrayList<>();

    private Double temperature;

    private Integer maxTokens;

    /**
     * Instruction for a pure-text run ({@link #noTools}): the task itself
     * ("translate this", "polish that"), used as the whole system message. This
     * is task DATA, not agent policy.
     */
    private String instruction;

    /**
     * Per-run volatile context (e.g. the bound page title). Appended to the
     * injected context block behind the cacheable history instead of the
     * invariant system prompt, so a page switch cannot invalidate the whole
     * conversation's prefix cache.
     */
    private String contextNote;

    /** Pure-text mode: no tools offered to the model at all. */
    private boolean noTools;

    /** Editor scope for memory scoping. */
    private String spaceId;

    private String pageId;

    /** Idempotency key for create retries; one run per (user, key). */
    private String clientRequestId;

    /** Step budget override for the client engine (null = engine default). */
    private Integer maxSteps;

    /** Delegated/team child run: the parent run it belongs to. */
    private String parentRunId;

    /**
     * Plugin-scoped task run: do not bind it to the resident team, do not add
     * team tools, and do not make it a coordinator run. Used by the generic
     * external-task runtime; normal chats leave this false.
     */
    private boolean skipTeamBinding;

    /** Persona override for a delegated child (never accepted on roots). */
    private String systemPrompt;

    @Data
    public static class SkillInput {
        private String name;

        /**
         * One-line purpose, sent for EVERY skill.
         *
         * <p>A skill without a {@link #systemPromptFragment} is <em>indexed</em>:
         * the run carries only its name, this purpose and its tool names (see
         * {@code ContextManager#renderSkillIndex}), and the full instructions arrive
         * with the client's discovery tool result. Rendering the index here keeps the
         * backend domain-blind: it formats what the client marked as deferred, it
         * does not decide which skills are.
         */
        private String description;

        private String systemPromptFragment;

        /**
         * Names of the tools this skill owns, as declared by the client. They are
         * rendered under the fragment (see
         * {@code ContextManager#renderSkillFragment}) so the model can map the
         * prose description onto exact function names: the deferred directory
         * lists names and signatures but no descriptions, so without this the two
         * halves of the catalogue never meet.
         */
        private List<String> requiredTools = new ArrayList<>();

        /** Tools the skill may call in addition to its required ones. */
        private List<String> optionalTools = new ArrayList<>();

        /**
         * Tool schemas this skill owns (typically editor plugin tools).
         *
         * <p>These are <em>deferred</em>: registered as callable but kept out of
         * the model's tool list, so their JSON Schemas don't inflate every
         * prompt. The directory advertises them by name + signature, and the
         * first call returns the full schema.
         */
        private List<ToolSpec> tools = new ArrayList<>();
    }
}
