package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_run_envelope} — the run inputs frozen at creation, so any
 * host can adopt the run: tool catalogue (specs only, never implementations),
 * skills, prompt fragments and the per-turn context note.
 *
 * <p>{@code envelope_json} is the serialized {@code AgentRunEnvelope} of the host
 * protocol ({@code packages/common/src/ai/host/protocol.ts}). Nothing in this
 * table is state: it is written once by {@code POST /runs} and only read by
 * {@code claim}.
 */
@Data
public class AgentRunEnvelopeEntity implements Serializable {

    private String runId;

    /** Serialized AgentRunEnvelope. */
    private String envelopeJson;

    private Long createTime;
}