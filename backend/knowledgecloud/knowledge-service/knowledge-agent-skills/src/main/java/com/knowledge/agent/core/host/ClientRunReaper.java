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
            stale = runMapper.selectStaleClientActive(cutoff, BATCH);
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
}
