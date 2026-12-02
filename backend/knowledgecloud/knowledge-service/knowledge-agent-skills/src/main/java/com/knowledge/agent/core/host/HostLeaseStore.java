package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentClientEntity;
import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentClientMapper;
import com.knowledge.agent.core.mapper.AgentHostLeaseMapper;
import com.knowledge.agent.core.mapper.AgentRunInputMapper;
import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.ConcurrencyFailureException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The lease: who may write a run, and proving it on every write.
 *
 * <p>Modelled on {@code BgTaskStore}'s client-executes/server-stores lease
 * ({@code agent_bg_task.lease_*}), with the two things a background task did not
 * need:
 *
 * <ul>
 *   <li><b>a fencing token</b> that increases on every claim, so a host that was
 *       only throttled (not dead) loses the moment another host takes over —
 *       expiry alone cannot distinguish those;</li>
 *   <li><b>a claim cooldown</b> after expiry, which covers the window where the
 *       old host still believes it is alive. The fence blocks its writes; the
 *       cooldown keeps a side effect it already started from being duplicated.</li>
 * </ul>
 *
 * <p>Write-through renewal is the other half: {@code events} / {@code checkpoint}
 * /{@code ack} all call {@link #renewOrThrow}, because a background timer is
 * throttled to about once a minute and a heartbeat-only liveness check would
 * declare a working host dead.
 */
@Slf4j
@Component
public class HostLeaseStore {

    public static final String KIND_RUN = "run";

    /** Floor/ceiling for a caller-supplied TTL: shorter is unrenewable, longer hides crashes. */
    private static final long MIN_TTL_MS = 2_000L;
    private static final long MAX_TTL_MS = 300_000L;

    private final AgentHostLeaseMapper leaseMapper;
    private final AgentClientMapper clientMapper;
    private final AgentRunInputMapper inputMapper;
    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;

    public HostLeaseStore(AgentHostLeaseMapper leaseMapper,
                          AgentClientMapper clientMapper,
                          AgentRunInputMapper inputMapper,
                          AgentCoreProperties properties,
                          ObjectMapper objectMapper) {
        this.leaseMapper = leaseMapper;
        this.clientMapper = clientMapper;
        this.inputMapper = inputMapper;
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.objectMapper = objectMapper != null ? objectMapper : new ObjectMapper();
    }

    // ==================== claim ====================

    /**
     * Become the writer of {@code run}.
     *
     * <p>Re-claiming your <b>own</b> live lease is refused
     * ({@code AGENT_LEASE_HELD: already_owned}) on purpose: a page refresh must
     * not invalidate the loop it is about to resume, because issuing a new token
     * would fence off the tab that is still working.
     */
    @Transactional(rollbackFor = Exception.class)
    public Lease claim(AgentRunEntity run, ClaimCommand cmd) {
        requireEnabled();
        if (cmd != null && cmd.getProtocolVersion() != null
                && cmd.getProtocolVersion().intValue() != properties.getHost().getProtocolVersion()) {
            throw new HostException(HostException.PROTOCOL_UNSUPPORTED, 409,
                    "client speaks protocol " + cmd.getProtocolVersion()
                            + " but this server speaks " + properties.getHost().getProtocolVersion());
        }
        long now = System.currentTimeMillis();
        if (HostRuns.terminal(run)) {
            throw HostException.runTerminal(run.getRunId(), run.getStatus());
        }
        String hostId = HostRuns.requireText(cmd.getHostId(), 128, "hostId");
        String deviceId = HostRuns.trimToNull(cmd.getDeviceId(), 128);
        long ttlMs = normalizeTtl(cmd.getTtlMs());
        long expiresAt = now + ttlMs;

        AgentHostLeaseEntity existing = leaseMapper.select(KIND_RUN, run.getRunId());
        if (existing != null && isLive(existing, now)) {
            // A reload keeps hostId + deviceId (same tab); it may replace its own
            // page's lease, and the token bump fences the old page immediately.
            if (cmd != null && cmd.isTakeover()
                    && hostId.equals(existing.getHostId())
                    && java.util.Objects.equals(deviceId, existing.getDeviceId())) {
                int taken = leaseMapper.takeoverOwn(KIND_RUN, run.getRunId(), hostId, deviceId,
                        expiresAt, now);
                if (taken == 1) {
                    return finishClaim(run, hostId, deviceId, ttlMs, expiresAt, now, cmd);
                }
            }
            if (hostId.equals(existing.getHostId())) {
                throw HostException.leaseHeld("already_owned: this host already holds the lease "
                        + "until " + existing.getExpiresAt() + " (fencingToken "
                        + existing.getFencingToken() + ")", existing);
            }
            throw HostException.leaseHeld("lease is held by another host until "
                    + existing.getExpiresAt() + " (fencingToken " + existing.getFencingToken() + ")",
                    existing);
        }

        long cooldownCutoff = now - Math.max(0L, properties.getHost().getCooldownMs());
        int updated = leaseMapper.claimExpired(KIND_RUN, run.getRunId(), hostId, deviceId,
                expiresAt, now, cooldownCutoff);
        if (updated == 0 && existing == null) {
            AgentHostLeaseEntity row = new AgentHostLeaseEntity();
            row.setResourceKind(KIND_RUN);
            row.setResourceId(run.getRunId());
            row.setHostId(hostId);
            row.setDeviceId(deviceId);
            row.setFencingToken(1L);
            row.setExpiresAt(expiresAt);
            row.setUpdateTime(now);
            try {
                leaseMapper.insertLease(row);
                updated = 1;
            } catch (DuplicateKeyException e) {
                // Another claim inserted the row between our select and insert.
                // MySQL rolls back only the statement, so we can retry the
                // conditional update in the same transaction: whoever committed
                // first has a live lease, and it is not ours.
                updated = leaseMapper.claimExpired(KIND_RUN, run.getRunId(), hostId, deviceId,
                        expiresAt, now, cooldownCutoff);
            } catch (ConcurrencyFailureException e) {
                // Gap-lock deadlock between two first-claims; MySQL already rolled
                // the transaction back, so report contention instead of a 500.
                throw HostException.leaseHeld("claim contention on first lease; retry", null);
            }
        }
        if (updated == 0) {
            AgentHostLeaseEntity current = leaseMapper.select(KIND_RUN, run.getRunId());
            throw HostException.leaseHeld("lease is in its post-expiry cooldown ("
                    + properties.getHost().getCooldownMs() + "ms); retry shortly", current);
        }

        return finishClaim(run, hostId, deviceId, ttlMs, expiresAt, now, cmd);
    }

    /**
     * Read the new token back inside the caller's transaction (the row lock we
     * just took still excludes other claims, so there is no select-then-update
     * window), record the client and build the lease view.
     */
    private Lease finishClaim(AgentRunEntity run, String hostId, String deviceId,
                              long ttlMs, long expiresAt, long now, ClaimCommand cmd) {
        Long token = leaseMapper.selectFencingToken(KIND_RUN, run.getRunId());
        if (token == null) {
            throw HostException.leaseLost("lease row disappeared during claim");
        }
        registerClient(run, hostId, deviceId, cmd, now);
        Lease lease = new Lease();
        lease.setRunId(run.getRunId());
        lease.setHostId(hostId);
        lease.setDeviceId(deviceId);
        lease.setFencingToken(token.longValue());
        lease.setTtlMs(ttlMs);
        lease.setAcquiredAt(now);
        lease.setExpiresAt(expiresAt);
        log.info("Run {} claimed by host {} (token {})", run.getRunId(), hostId, token);
        return lease;
    }

    // ==================== heartbeat ====================

    /**
     * Renew the lease and report the control plane in the same trip: the loop
     * learns about a cancel, pending inputs and a terminal state without polling
     * anything else.
     *
     * <p>A terminal run is <b>not</b> an error here: the caller needs the
     * {@code terminal=true} answer to stop, so it is returned instead of a
     * rejection (every other write path rejects).
     */
    public HeartbeatOutcome heartbeat(AgentRunEntity run, String hostId, long fencingToken,
                                      Long ttlMs) {
        requireEnabled();
        long now = System.currentTimeMillis();
        AgentHostLeaseEntity current = leaseMapper.select(KIND_RUN, run.getRunId());
        long pending = inputMapper.countPending(run.getRunId());

        if (HostRuns.terminal(run)) {
            HeartbeatOutcome outcome = new HeartbeatOutcome();
            outcome.setLease(leaseOf(run.getRunId(), current, hostId, ttlMs, now));
            outcome.setTerminal(true);
            outcome.setCancelRequested("CANCELLED".equals(run.getStatus()));
            outcome.setPendingInputCount(pending);
            return outcome;
        }

        long effectiveTtl = normalizeTtl(ttlMs);
        long expiresAt = now + effectiveTtl;
        int renewed = leaseMapper.renew(KIND_RUN, run.getRunId(), hostId, fencingToken,
                expiresAt, now);
        if (renewed == 0) {
            throw HostException.leaseLost("fence " + fencingToken + " is no longer valid for run "
                    + run.getRunId() + " on host " + hostId + "; re-claim before writing again");
        }
        HeartbeatOutcome outcome = new HeartbeatOutcome();
        Lease lease = new Lease();
        lease.setRunId(run.getRunId());
        lease.setHostId(hostId);
        lease.setDeviceId(current != null ? current.getDeviceId() : null);
        lease.setFencingToken(fencingToken);
        lease.setTtlMs(effectiveTtl);
        lease.setAcquiredAt(now);
        lease.setExpiresAt(expiresAt);
        outcome.setLease(lease);
        outcome.setTerminal(false);
        outcome.setCancelRequested(false);
        outcome.setPendingInputCount(pending);
        return outcome;
    }

    // ==================== release ====================

    /**
     * Give the lease up. Idempotent: releasing twice, or releasing a run whose
     * lease already expired, succeeds — but it never touches another host's live
     * lease.
     */
    public void release(AgentRunEntity run, String hostId, long fencingToken) {
        requireEnabled();
        long now = System.currentTimeMillis();
        int released = leaseMapper.release(KIND_RUN, run.getRunId(), hostId, fencingToken, now);
        if (released > 0) {
            log.info("Run {} lease released by host {} (token {})", run.getRunId(), hostId, fencingToken);
            return;
        }
        AgentHostLeaseEntity current = leaseMapper.select(KIND_RUN, run.getRunId());
        if (current == null) {
            return; // never leased, or already reclaimed and released by someone else
        }
        if (current.getExpiresAt() == null || current.getExpiresAt().longValue() <= now) {
            return; // expired/released already: the caller's intent is satisfied
        }
        throw HostException.leaseLost("cannot release: the live lease belongs to host "
                + current.getHostId() + " (token " + current.getFencingToken() + ")");
    }

    // ==================== fence for other writes ====================

    /**
     * Validate the fence and extend the lease — "a write is a heartbeat".
     *
     * <p>Used by every write that is not itself a conditional statement on
     * {@code agent_run} (checkpoint, input ack, todos). The event append folds
     * this into its {@code baseSeq} CAS instead, because there the fence and the
     * seq continuity must be decided by one atomic update.
     */
    public Lease renewOrThrow(AgentRunEntity run, String hostId, long fencingToken, Long ttlMs) {
        requireEnabled();
        if (HostRuns.terminal(run)) {
            throw HostException.runTerminal(run.getRunId(), run.getStatus());
        }
        long now = System.currentTimeMillis();
        long effectiveTtl = normalizeTtl(ttlMs);
        long expiresAt = now + effectiveTtl;
        int renewed = leaseMapper.renew(KIND_RUN, run.getRunId(), hostId, fencingToken,
                expiresAt, now);
        if (renewed == 0) {
            throw HostException.leaseLost("fence " + fencingToken + " is no longer valid for run "
                    + run.getRunId() + " on host " + hostId);
        }
        AgentHostLeaseEntity current = leaseMapper.select(KIND_RUN, run.getRunId());
        Lease lease = new Lease();
        lease.setRunId(run.getRunId());
        lease.setHostId(hostId);
        lease.setDeviceId(current != null ? current.getDeviceId() : null);
        lease.setFencingToken(fencingToken);
        lease.setTtlMs(effectiveTtl);
        lease.setAcquiredAt(now);
        lease.setExpiresAt(expiresAt);
        return lease;
    }

    /** Best-effort write-through renewal after a successful CAS (never fails the write). */
    public void touchQuietly(String runId, String hostId, long fencingToken, Long ttlMs) {
        try {
            long now = System.currentTimeMillis();
            leaseMapper.renew(KIND_RUN, runId, hostId, fencingToken, now + normalizeTtl(ttlMs), now);
        } catch (Exception e) {
            log.debug("Lease write-through renewal failed for run {}: {}", runId, e.toString());
        }
    }

    /** Current lease of a run, or null. Used by claim/state/active-run views. */
    public AgentHostLeaseEntity current(String runId) {
        return leaseMapper.select(KIND_RUN, runId);
    }

    public List<AgentHostLeaseEntity> currentFor(List<String> runIds) {
        if (runIds == null || runIds.isEmpty()) {
            return java.util.Collections.emptyList();
        }
        List<AgentHostLeaseEntity> rows = leaseMapper.selectByResources(KIND_RUN, runIds);
        return rows != null ? rows : java.util.Collections.<AgentHostLeaseEntity>emptyList();
    }

    // ==================== internals ====================

    private void requireEnabled() {
        if (!properties.getHost().isEnabled()) {
            throw new HostException(HostException.HOST_DISABLED, 503,
                    "client-host state API is disabled (agent.host.enabled=false)");
        }
    }

    private static boolean isLive(AgentHostLeaseEntity lease, long now) {
        return lease.getExpiresAt() != null && lease.getExpiresAt().longValue() > now;
    }

    private Lease leaseOf(String runId, AgentHostLeaseEntity current, String hostId,
                          Long ttlMs, long now) {
        Lease lease = new Lease();
        lease.setRunId(runId);
        lease.setHostId(hostId);
        lease.setDeviceId(current != null ? current.getDeviceId() : null);
        lease.setFencingToken(current != null && current.getFencingToken() != null
                ? current.getFencingToken().longValue() : 0L);
        lease.setTtlMs(normalizeTtl(ttlMs));
        lease.setAcquiredAt(now);
        lease.setExpiresAt(current != null && current.getExpiresAt() != null
                ? current.getExpiresAt().longValue() : 0L);
        return lease;
    }

    private long normalizeTtl(Long requested) {
        long ttl = requested == null || requested.longValue() <= 0
                ? properties.getHost().getTtlMs() : requested.longValue();
        return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, ttl));
    }

    /**
     * Register the caller as an online client (best effort). Failure must never
     * fail a claim: this table only answers "which device could run this".
     */
    private void registerClient(AgentRunEntity run, String hostId, String deviceId,
                                ClaimCommand cmd, long now) {
        try {
            AgentClientEntity entity = new AgentClientEntity();
            entity.setHostId(hostId);
            entity.setDeviceId(deviceId);
            entity.setTenantId(run.getTenantId());
            entity.setUserId(run.getUserId());
            entity.setPlatform(HostRuns.trimToNull(cmd.getPlatform(), 16) == null
                    ? "web" : cmd.getPlatform().trim().toLowerCase(java.util.Locale.ROOT));
            entity.setAppVersion(HostRuns.trimToNull(cmd.getAppVersion(), 64));
            entity.setCapabilitiesJson(capabilitiesJson(cmd));
            entity.setLastSeenAt(now);
            clientMapper.upsert(entity);
        } catch (Exception e) {
            log.debug("agent_client upsert failed for host {}: {}", hostId, e.toString());
        }
    }

    private String capabilitiesJson(ClaimCommand cmd) {
        Map<String, Object> capabilities = new LinkedHashMap<String, Object>();
        capabilities.put("tools", cmd.getAvailableTools() == null
                ? java.util.Collections.emptyList() : cmd.getAvailableTools());
        if (cmd.getProtocolVersion() != null) {
            capabilities.put("protocolVersion", cmd.getProtocolVersion());
        }
        if (cmd.getPlatform() != null) {
            capabilities.put("platform", cmd.getPlatform());
        }
        try {
            return objectMapper.writeValueAsString(capabilities);
        } catch (Exception e) {
            return null;
        }
    }

    /** Claim inputs from the wire (never the owner: that comes from the JWT). */
    @Data
    public static class ClaimCommand {
        /** Same host+device re-claim (reload): fence the old page instead of refusing. */
        private boolean takeover;
        private String hostId;
        private String deviceId;
        private Long ttlMs;
        private List<String> availableTools;
        private Integer protocolVersion;
        private String platform;
        private String appVersion;
    }

    /** Wire shape of {@code AgentRunLease} (protocol.ts). */
    @Data
    public static class Lease {
        private String runId;
        private String hostId;
        private String deviceId;
        private long fencingToken;
        private long ttlMs;
        private long acquiredAt;
        private long expiresAt;
    }

    @Data
    public static class HeartbeatOutcome {
        private Lease lease;
        private boolean cancelRequested;
        private long pendingInputCount;
        private boolean terminal;
    }
}