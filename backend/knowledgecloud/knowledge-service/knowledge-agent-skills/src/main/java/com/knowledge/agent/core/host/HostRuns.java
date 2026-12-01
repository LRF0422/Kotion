package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import org.springframework.stereotype.Component;

/**
 * Ownership + shared validation for the client-host state API.
 *
 * <p>Every endpoint resolves the run through here first: the owner comes from
 * the JWT, never from the body, and "not found" is deliberately
 * indistinguishable from "not yours" (same rule as the tool ledger and forms).
 *
 * <p>The run row — not Redis hot state — is the reference for the host API: a
 * client-hosted run has no server loop, so its durable row is the only thing
 * both sides agree on.
 */
@Component
public class HostRuns {

    public static final String HOST_SERVER = "server";
    public static final String HOST_CLIENT = "client";

    private final AgentRunMapper runMapper;

    public HostRuns(AgentRunMapper runMapper) {
        this.runMapper = runMapper;
    }

    /** Load a run the caller owns; anything else is {@code RUN_NOT_FOUND}. */
    public AgentRunEntity require(Long tenantId, Long userId, String runId) {
        String id = requireText(runId, 64, "runId");
        AgentRunEntity entity = runMapper.selectByRunId(id);
        if (entity == null || entity.getTenantId() == null || entity.getUserId() == null
                || tenantId == null || userId == null
                || entity.getTenantId().longValue() != tenantId.longValue()
                || entity.getUserId().longValue() != userId.longValue()) {
            throw new HostException(HostException.RUN_NOT_FOUND, 404, "no such run: " + id);
        }
        return entity;
    }

    /** Fresh read of a run we already validated (status/lastSeq may have moved). */
    public AgentRunEntity reload(String runId) {
        return runMapper.selectByRunId(runId);
    }

    public static boolean terminal(AgentRunEntity entity) {
        if (entity == null || entity.getStatus() == null) {
            return false;
        }
        String status = entity.getStatus();
        return "COMPLETED".equals(status) || "FAILED".equals(status) || "CANCELLED".equals(status);
    }

    public static String statusOf(AgentRunEntity entity) {
        return entity == null || entity.getStatus() == null ? "QUEUED" : entity.getStatus();
    }

    public static long lastSeqOf(AgentRunEntity entity) {
        return entity == null || entity.getLastSeq() == null ? 0L : entity.getLastSeq().longValue();
    }

    public static boolean isClientHosted(AgentRunEntity entity) {
        return entity != null && HOST_CLIENT.equals(entity.getHost());
    }

    /** Required, trimmed, bounded text (a blank id would become a silent no-op row). */
    public static String requireText(String value, int maxLength, String field) {
        if (value == null || value.trim().isEmpty()) {
            throw HostException.badRequest(field + " is required");
        }
        return truncate(value.trim(), maxLength);
    }

    public static String trimToNull(String value, int maxLength) {
        if (value == null || value.trim().isEmpty()) {
            return null;
        }
        return truncate(value.trim(), maxLength);
    }

    public static String truncate(String value, int maxLength) {
        if (value == null) {
            return null;
        }
        if (maxLength <= 0 || value.length() <= maxLength) {
            return value;
        }
        return value.substring(0, maxLength);
    }

    public static boolean isBlank(String value) {
        return value == null || value.trim().isEmpty();
    }
}