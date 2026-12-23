package com.knowledge.agent.core.host;

import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentRunMapper;
import com.knowledge.agent.core.supervisor.ThreadStore;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.util.Collections;
import java.util.List;

/**
 * Fails client-hosted runs that no host is executing any more.
 *
 * <p>A run is only reaped when it is <b>not</b> queued (queued means "waiting for
 * any client to come online", which is a valid long-lived state) and its lease
 * is absent or expired. Age alone is not proof: a host blocked in a long tool
 * still renews its lease through heartbeat/events, while a dead tab does not.
 *
 * <p>The transition is the conditional {@code markTerminalIfActive}, so two
 * application instances can sweep concurrently. Finalization is best effort: the
 * important invariant is that the row stops occupying the single-active-run slot
 * and stops counting against quota. If a checkpoint exists, finalize projects it.
 */
@Slf4j
@Component
public class ClientRunReaper {

    private static final int BATCH = 50;

    private final AgentRunMapper runMapper;
    private final HostLeaseStore leaseStore;
    private final RunTerminalStore terminalStore;
    private final ThreadStore threadStore;

    @Value("${agent.host.stale-run-ms:600000}")
    private long staleRunMs = 600_000L;

    /** How far back the projection-repair sweep looks for abandoned finalizes. */
    @Value("${agent.host.repair-window-ms:604800000}")
    private long repairWindowMs = 604_800_000L;

    /**
     * Do not race the host that is still finalizing its own terminal run. A
     * live lease already blocks the repair (the SQL filters it); this age
     * grace also covers a host that retries finalize after losing its lease.
     */
    @Value("${agent.host.repair-grace-ms:120000}")
    private long repairGraceMs = 120_000L;

    private static final int REPAIR_BATCH = 20;
    private static final long REPAIR_BASE_BACKOFF_MS = 60_000L;
    private static final long REPAIR_MAX_BACKOFF_MS = 6 * 60 * 60 * 1000L;

    public ClientRunReaper(AgentRunMapper runMapper,
                           HostLeaseStore leaseStore,
                           RunTerminalStore terminalStore,
                           ThreadStore threadStore) {
        this.runMapper = runMapper;
        this.leaseStore = leaseStore;
        this.terminalStore = terminalStore;
        this.threadStore = threadStore;
    }

    @Scheduled(fixedDelayString = "${agent.host.reap-ms:60000}")
    public void sweep() {
        long now = System.currentTimeMillis();
        long cutoff = now - Math.max(60_000L, staleRunMs);
        List<AgentRunEntity> stale;
        try {
            stale = runMapper.selectStaleClientActive(cutoff, now, BATCH);
        } catch (Exception e) {
            log.warn("client-run reaper query failed: {}", e.toString());
            return;
        }
        if (stale == null || stale.isEmpty()) {
            return;
        }
        int reaped = 0;
        for (AgentRunEntity run : stale) {
            if (run == null || !"client".equals(run.getHost())) {
                continue;
            }
            AgentHostLeaseEntity lease = leaseStore.current(run.getRunId());
            long expiresAt = lease == null || lease.getExpiresAt() == null
                    ? 0L : lease.getExpiresAt().longValue();
            if (expiresAt > now) {
                continue;
            }
            int updated = runMapper.markTerminalIfActive(run.getRunId(), "FAILED",
                    "client_offline", "AGENT_CLIENT_OFFLINE",
                    "客户端长时间未活动，运行已终止", null, null, null, now);
            if (updated == 0) {
                continue;
            }
            reaped++;
            threadStore.clearActive(run.getConversationId(), run.getRunId());
            try {
                AgentRunEntity fresh = runMapper.selectByRunId(run.getRunId());
                if (fresh != null) {
                    terminalStore.finalizeRun(fresh, null);
                }
            } catch (Exception e) {
                // The run is already terminal; a missing projection is repaired
                // by opening the run/session, while leaving it active is not.
                log.warn("client-run reaper finalize failed for {}: {}",
                        run.getRunId(), e.toString());
            }
        }
        if (reaped > 0) {
            log.info("client-run reaper failed {} stale run(s)", reaped);
        }
    }

    /**
     * Retry terminal runs whose finalize never committed. The client only tries
     * finalize three times and then closes the page, and a terminal run is not
     * picked up by {@link #sweep()} (that only scans active rows). Without this
     * sweep the assistant turn sits in a checkpoint forever and the session
     * transcript never shows it.
     *
     * <p>{@code agent_run_terminal} is the idempotency row inserted before the
     * projection; its absence is exactly the retry marker. A projector failure
     * deletes that row again, so the next sweep can try again.
     */
    @Scheduled(fixedDelayString = "${agent.host.repair-ms:120000}")
    public void repairUnprojectedTerminals() {
        long now = System.currentTimeMillis();
        long since = now - Math.max(60_000L, repairWindowMs);
        long before = now - Math.max(0L, repairGraceMs);
        List<AgentRunEntity> pending;
        try {
            pending = runMapper.selectTerminalUnprojected(since, before, now, REPAIR_BATCH);
        } catch (Exception e) {
            log.warn("terminal projection repair query failed: {}", e.toString());
            return;
        }
        if (pending == null || pending.isEmpty()) {
            return;
        }
        int repaired = 0;
        for (AgentRunEntity run : pending) {
            if (run == null) {
                continue;
            }
            try {
                RunTerminalStore.FinalizeOutcome outcome =
                        terminalStore.finalizeRun(run, null);
                if (outcome != null && !outcome.isProjectionSettled()) {
                    recordRepairFailure(run, now,
                            outcome.getReason() == null ? "projection_unsettled" : outcome.getReason(),
                            null);
                    continue;
                }
                runMapper.clearProjectionFailure(run.getRunId());
                repaired++;
            } catch (Exception e) {
                recordRepairFailure(run, now, null, e);
            }
        }
        if (repaired > 0) {
            log.info("terminal projection repair retried {} run(s)", repaired);
        }
    }

    private void recordRepairFailure(AgentRunEntity run, long now, String reason, Exception error) {
        int attempts = (run.getProjectionAttempts() == null
                ? 0 : run.getProjectionAttempts().intValue()) + 1;
        long nextAttemptAt = now + repairBackoffMs(attempts);
        String text = error != null ? truncateError(error)
                : "projection unsettled: " + (reason == null ? "unknown" : reason);
        if (text.length() > 1000) {
            text = text.substring(0, 1000);
        }
        try {
            runMapper.recordProjectionFailure(run.getRunId(), attempts,
                    nextAttemptAt, text);
        } catch (Exception recordError) {
            log.warn("terminal projection repair failure could not be recorded for {}: {}",
                    run.getRunId(), recordError.toString());
        }
        log.warn("terminal projection repair failed for {} (attempt {}, next {}): {}",
                run.getRunId(), Integer.valueOf(attempts),
                Long.valueOf(nextAttemptAt), text);
    }

    private long repairBackoffMs(int attempts) {
        int shift = Math.max(0, Math.min(attempts - 1, 12));
        long delay = REPAIR_BASE_BACKOFF_MS * (1L << shift);
        return Math.min(delay, REPAIR_MAX_BACKOFF_MS);
    }

    private String truncateError(Exception e) {
        String text = e.toString();
        return text.length() <= 1000 ? text : text.substring(0, 1000);
    }
}
