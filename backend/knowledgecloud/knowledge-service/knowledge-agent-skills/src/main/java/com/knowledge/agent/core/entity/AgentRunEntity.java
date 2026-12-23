package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for the {@code agent_run} table — a durable mirror of one
 * agent run. Redis ({@code agent:run:hot:{runId}}) is the primary read/write
 * path; this table is the cold fallback and the cross-restart quota signal.
 * Timestamps are epoch millis.
 */
@Data
@TableName("agent_run")
public class AgentRunEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Run id (UUID). */
    private String runId;

    /** Conversation/thread id. */
    private String conversationId;

    /** Parent run id for sub-agent delegation. */
    private String parentRunId;

    private Long userId;

    private Long tenantId;

    private String model;

    /** execute | plan */
    private String mode;

    /** Editor space scope (memory scoping). */
    private String spaceId;

    /** Editor page scope (memory scoping). */
    private String pageId;

    /** QUEUED|RUNNING|WAITING_TOOLS|SUSPENDED|COMPLETED|FAILED|CANCELLED */
    private String status;

    /**
     * server|client — which side executes this run (V52). Written once at
     * creation and never updated; the lease itself lives in
     * {@code agent_host_lease}, not here (no redundant fence columns).
     */
    private String host;

    /** Caller idempotency key for create retries (unique per user). */
    private String clientRequestId;

    private String finishReason;

    /** plan_approval | budget (when SUSPENDED). */
    private String suspendReason;

    private String errorCode;

    private String errorMessage;

    /** Highest durably-logged event seq. */
    private Long lastSeq;

    private Long promptTokens;

    private Long completionTokens;

    /** Prompt tokens served from the provider's context cache. */
    private Long cachedPromptTokens;

    private Long createTime;

    private Long updateTime;

    /** Terminal projection repair attempts (V59). */
    private Integer projectionAttempts;

    /** Epoch millis when the repair sweep may retry; null = eligible now. */
    private Long projectionNextAttemptAt;

    private String projectionLastError;

    /**
     * Canonical session-log insertion point for a root run whose client-facing
     * envelope was windowed (V60). Server-only: it must not be inferred from
     * envelope.messages.length.
     */
    private Integer historyInsertIndex;

    /** Hash of the tail of the history window, used to survive index drift. */
    private String historyAnchor;
}
