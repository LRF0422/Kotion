package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentHostLeaseEntity;

/**
 * Stable business failure of the client-host state API.
 *
 * <p>The client branches on {@link #getCode()}, never on message text
 * (protocol §4.10), so the codes are the contract:
 * {@code AGENT_LEASE_LOST} / {@code AGENT_LEASE_HELD} / {@code AGENT_SEQ_CONFLICT}
 * / {@code AGENT_RUN_TERMINAL} / {@code AGENT_INPUT_DUPLICATE} /
 * {@code AGENT_PROTOCOL_UNSUPPORTED} — plus the two local additions
 * {@code AGENT_HOST_DISABLED} (switch off / V52 not applied) and
 * {@code AGENT_RUN_NOT_TERMINAL} (finalize before the terminal event).
 *
 * <p>{@link #getLastSeq()} and {@link #getCurrentLease()} carry the recovery
 * material a client needs to act on the rejection (renumber, or back off until
 * the live lease expires) without a second round trip.
 */
public class HostException extends RuntimeException {

    public static final String LEASE_LOST = "AGENT_LEASE_LOST";
    public static final String LEASE_HELD = "AGENT_LEASE_HELD";
    public static final String SEQ_CONFLICT = "AGENT_SEQ_CONFLICT";
    public static final String RUN_TERMINAL = "AGENT_RUN_TERMINAL";
    public static final String INPUT_DUPLICATE = "AGENT_INPUT_DUPLICATE";
    public static final String PROTOCOL_UNSUPPORTED = "AGENT_PROTOCOL_UNSUPPORTED";
    public static final String HOST_DISABLED = "AGENT_HOST_DISABLED";
    public static final String RUN_NOT_TERMINAL = "AGENT_RUN_NOT_TERMINAL";
    /** Finalize recorded the terminal but transcript projection threw; retryable. */
    public static final String PROJECTION_FAILED = "AGENT_PROJECTION_FAILED";
    public static final String RUN_NOT_FOUND = "RUN_NOT_FOUND";
    public static final String BAD_REQUEST = "AGENT_HOST_BAD_REQUEST";

    /** 409-style codes are conflicts; 400-style are caller mistakes. */
    private final String code;
    private final int status;
    private final Long lastSeq;
    private final AgentHostLeaseEntity currentLease;

    public HostException(String code, String message) {
        this(code, 400, message, null, null);
    }

    public HostException(String code, int status, String message) {
        this(code, status, message, null, null);
    }

    public HostException(String code, int status, String message, Long lastSeq,
                         AgentHostLeaseEntity currentLease) {
        super(message);
        this.code = code;
        this.status = status;
        this.lastSeq = lastSeq;
        this.currentLease = currentLease;
    }

    public static HostException badRequest(String message) {
        return new HostException(BAD_REQUEST, 400, message);
    }

    public static HostException leaseLost(String message) {
        return new HostException(LEASE_LOST, 409, message);
    }

    public static HostException leaseHeld(String message, AgentHostLeaseEntity lease) {
        return new HostException(LEASE_HELD, 409, message, null, lease);
    }

    public static HostException seqConflict(String message, long lastSeq) {
        return new HostException(SEQ_CONFLICT, 409, message, Long.valueOf(lastSeq), null);
    }

    public static HostException runTerminal(String runId, String status) {
        return new HostException(RUN_TERMINAL, 409,
                "run " + runId + " is already " + status + "; no further writes are accepted");
    }

    public String getCode() {
        return code;
    }

    public int getStatus() {
        return status;
    }

    public Long getLastSeq() {
        return lastSeq;
    }

    public AgentHostLeaseEntity getCurrentLease() {
        return currentLease;
    }
}