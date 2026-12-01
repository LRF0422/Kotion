package com.knowledge.agent.core.web;

import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.host.HostException;
import com.knowledge.core.tool.api.R;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Stable error envelope for the client-host state API.
 *
 * <p>The body carries the code inside {@code data} as well as the numeric status,
 * because the client branches on {@code code} and needs the recovery material in
 * the same response: {@code AGENT_SEQ_CONFLICT} carries {@code lastSeq} (renumber
 * from there, never skip forward) and {@code AGENT_LEASE_HELD} carries the live
 * lease's host/token/expiry (back off until it expires, do not retry in a loop).
 */
@Slf4j
@RestControllerAdvice(assignableTypes = AgentHostController.class)
public class AgentHostExceptionHandler {

    @ExceptionHandler(HostException.class)
    public R<Object> handleHost(HostException e) {
        Map<String, Object> payload = new LinkedHashMap<String, Object>();
        payload.put("code", e.getCode());
        payload.put("message", e.getMessage());
        if (e.getLastSeq() != null) {
            payload.put("lastSeq", e.getLastSeq());
        }
        AgentHostLeaseEntity lease = e.getCurrentLease();
        if (lease != null) {
            Map<String, Object> view = new LinkedHashMap<String, Object>();
            view.put("hostId", lease.getHostId());
            view.put("expiresAt", lease.getExpiresAt());
            view.put("fencingToken", lease.getFencingToken());
            payload.put("lease", view);
        }
        return R.data(e.getStatus(), payload, e.getCode() + ": " + e.getMessage());
    }

    @ExceptionHandler(Exception.class)
    public R<Object> handleUnexpected(Exception e) {
        log.error("Agent host state request failed", e);
        return R.fail("AGENT_HOST_INTERNAL: "
                + (e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage()));
    }
}