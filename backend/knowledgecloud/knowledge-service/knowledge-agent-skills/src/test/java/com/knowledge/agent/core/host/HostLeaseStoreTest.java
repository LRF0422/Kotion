package com.knowledge.agent.core.host;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import com.knowledge.agent.core.entity.AgentRunEntity;
import com.knowledge.agent.core.mapper.AgentClientMapper;
import com.knowledge.agent.core.mapper.AgentHostLeaseMapper;
import com.knowledge.agent.core.mapper.AgentRunInputMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * Fence/lease semantics of the client-host state API, driven entirely through
 * mocked mapper return values (no Spring, no DB).
 *
 * <p>The fencing token is bumped by SQL, so "strictly +1" is asserted by feeding
 * the next token back from {@code selectFencingToken} and checking the store
 * neither invents nor reuses a token.
 */
class HostLeaseStoreTest {

    private static final String RUN_ID = "r1";
    private static final String HOST = "h1";
    private static final String DEVICE = "d1";

    private AgentHostLeaseMapper leaseMapper;
    private AgentClientMapper clientMapper;
    private AgentRunInputMapper inputMapper;
    private AgentCoreProperties properties;
    private HostLeaseStore store;

    @BeforeEach
    void setUp() {
        leaseMapper = mock(AgentHostLeaseMapper.class);
        clientMapper = mock(AgentClientMapper.class);
        inputMapper = mock(AgentRunInputMapper.class);
        properties = new AgentCoreProperties();
        store = new HostLeaseStore(leaseMapper, clientMapper, inputMapper, properties,
                new ObjectMapper());
    }

    @Test
    void firstClaimInsertsTheRowWithTokenOne() {
        when(leaseMapper.select(any(), any())).thenReturn(null);
        when(leaseMapper.claimExpired(any(), any(), any(), any(), anyLong(), anyLong(), anyLong()))
                .thenReturn(0);
        when(leaseMapper.insertLease(any(AgentHostLeaseEntity.class))).thenReturn(1);
        when(leaseMapper.selectFencingToken(any(), any())).thenReturn(Long.valueOf(1L));

        long before = System.currentTimeMillis();
        HostLeaseStore.Lease lease = store.claim(run("RUNNING"), claim(false));
        long after = System.currentTimeMillis();

        assertEquals(1L, lease.getFencingToken());
        assertEquals(HOST, lease.getHostId());
        assertEquals(DEVICE, lease.getDeviceId());
        assertEquals(RUN_ID, lease.getRunId());
        assertTrue(lease.getExpiresAt() >= before + 2_000L);
        assertTrue(lease.getExpiresAt() <= after + 300_000L);

        ArgumentCaptor<AgentHostLeaseEntity> row =
                ArgumentCaptor.forClass(AgentHostLeaseEntity.class);
        verify(leaseMapper).insertLease(row.capture());
        assertEquals(HostLeaseStore.KIND_RUN, row.getValue().getResourceKind());
        assertEquals(RUN_ID, row.getValue().getResourceId());
        assertEquals(HOST, row.getValue().getHostId());
        assertEquals(Long.valueOf(1L), row.getValue().getFencingToken());
        assertEquals(Long.valueOf(lease.getExpiresAt()), row.getValue().getExpiresAt());
    }

    @Test
    void sameHostTakeoverBumpsTheFencingToken() {
        AgentHostLeaseEntity existing = lease(HOST, DEVICE, 5L,
                System.currentTimeMillis() + 60_000L);
        when(leaseMapper.select(any(), any())).thenReturn(existing);
        when(leaseMapper.takeoverOwn(any(), any(), any(), any(), anyLong(), anyLong()))
                .thenReturn(1);
        when(leaseMapper.selectFencingToken(any(), any())).thenReturn(Long.valueOf(6L));

        HostLeaseStore.Lease lease = store.claim(run("RUNNING"), claim(true));

        assertEquals(6L, lease.getFencingToken());
        assertEquals(5L + 1L, lease.getFencingToken());
        verify(leaseMapper).takeoverOwn(eq(HostLeaseStore.KIND_RUN), eq(RUN_ID), eq(HOST),
                eq(DEVICE), anyLong(), anyLong());
        verify(leaseMapper, never()).insertLease(any(AgentHostLeaseEntity.class));
    }

    @Test
    void sameHostWithoutTakeoverIsRejectedAsAlreadyOwned() {
        AgentHostLeaseEntity existing = lease(HOST, DEVICE, 5L,
                System.currentTimeMillis() + 60_000L);
        when(leaseMapper.select(any(), any())).thenReturn(existing);

        HostException error = assertThrows(HostException.class,
                () -> store.claim(run("RUNNING"), claim(false)));

        assertEquals(HostException.LEASE_HELD, error.getCode());
        assertEquals(409, error.getStatus());
        assertNotNull(error.getCurrentLease());
        assertEquals(Long.valueOf(5L), error.getCurrentLease().getFencingToken());
        assertTrue(error.getMessage().contains("already_owned"));
    }

    @Test
    void anotherHostCannotClaimALiveLease() {
        AgentHostLeaseEntity existing = lease("other-host", "other-device", 9L,
                System.currentTimeMillis() + 60_000L);
        when(leaseMapper.select(any(), any())).thenReturn(existing);

        HostException error = assertThrows(HostException.class,
                () -> store.claim(run("RUNNING"), claim(false)));

        assertEquals(HostException.LEASE_HELD, error.getCode());
        assertEquals(Long.valueOf(9L), error.getCurrentLease().getFencingToken());
        assertTrue(error.getMessage().contains("another host"));
        verify(leaseMapper, never()).takeoverOwn(any(), any(), any(), any(), anyLong(),
                anyLong());
    }

    @Test
    void expiredLeaseIsTakenOverOnlyAfterCooldownAndTokenIncrementsByOne() {
        long now = System.currentTimeMillis();
        AgentHostLeaseEntity existing = lease("old-host", "old-device", 2L, now - 5_000L);
        when(leaseMapper.select(any(), any())).thenReturn(existing);
        when(leaseMapper.claimExpired(any(), any(), any(), any(), anyLong(), anyLong(),
                anyLong())).thenReturn(1);
        when(leaseMapper.selectFencingToken(any(), any())).thenReturn(Long.valueOf(3L));

        long before = System.currentTimeMillis();
        HostLeaseStore.Lease lease = store.claim(run("RUNNING"), claim(false));

        assertEquals(3L, lease.getFencingToken());
        assertEquals(existing.getFencingToken().longValue() + 1L, lease.getFencingToken());

        ArgumentCaptor<Long> cutoff = ArgumentCaptor.forClass(Long.class);
        verify(leaseMapper).claimExpired(eq(HostLeaseStore.KIND_RUN), eq(RUN_ID), eq(HOST),
                eq(DEVICE), anyLong(), anyLong(), cutoff.capture());
        long cooldown = properties.getHost().getCooldownMs();
        assertTrue(cutoff.getValue().longValue() >= before - cooldown);
        assertTrue(cutoff.getValue().longValue() <= System.currentTimeMillis() - cooldown);
        verify(leaseMapper, never()).insertLease(any(AgentHostLeaseEntity.class));
    }

    @Test
    void expiredLeaseInsideCooldownIsStillHeld() {
        AgentHostLeaseEntity existing = lease("old-host", "old-device", 2L,
                System.currentTimeMillis() - 1_000L);
        when(leaseMapper.select(any(), any())).thenReturn(existing);
        when(leaseMapper.claimExpired(any(), any(), any(), any(), anyLong(), anyLong(),
                anyLong())).thenReturn(0);

        HostException error = assertThrows(HostException.class,
                () -> store.claim(run("RUNNING"), claim(false)));

        assertEquals(HostException.LEASE_HELD, error.getCode());
        assertTrue(error.getMessage().contains("cooldown"));
        verify(leaseMapper, never()).insertLease(any(AgentHostLeaseEntity.class));
    }

    @Test
    void releaseDeletesTheLeaseThroughTheFencedStatement() {
        when(leaseMapper.release(any(), any(), any(), anyLong(), anyLong())).thenReturn(1);

        store.release(run("RUNNING"), HOST, 5L);

        verify(leaseMapper).release(eq(HostLeaseStore.KIND_RUN), eq(RUN_ID), eq(HOST), eq(5L),
                anyLong());
        verify(leaseMapper, never()).select(any(), any());
    }

    @Test
    void releasingAnotherHostsLiveLeaseReportsLost() {
        when(leaseMapper.release(any(), any(), any(), anyLong(), anyLong())).thenReturn(0);
        when(leaseMapper.select(any(), any())).thenReturn(lease("other-host", "d2", 7L,
                System.currentTimeMillis() + 30_000L));

        HostException error = assertThrows(HostException.class,
                () -> store.release(run("RUNNING"), HOST, 5L));

        assertEquals(HostException.LEASE_LOST, error.getCode());
        assertEquals(409, error.getStatus());
    }

    @Test
    void releasingAnAlreadyReleasedLeaseIsIdempotent() {
        // Released rows keep expires_at = 0, so the second release is a no-op.
        when(leaseMapper.release(any(), any(), any(), anyLong(), anyLong())).thenReturn(0);
        when(leaseMapper.select(any(), any()))
                .thenReturn(lease(HOST, DEVICE, 5L, 0L));

        store.release(run("RUNNING"), HOST, 5L);
    }

    @Test
    void staleFencingTokenIsRejectedOnFencedWrites() {
        when(leaseMapper.renew(any(), any(), any(), anyLong(), anyLong(), anyLong()))
                .thenReturn(0);

        HostException error = assertThrows(HostException.class,
                () -> store.renewOrThrow(run("RUNNING"), HOST, 4L, null));

        assertEquals(HostException.LEASE_LOST, error.getCode());
        verify(leaseMapper).renew(eq(HostLeaseStore.KIND_RUN), eq(RUN_ID), eq(HOST), eq(4L),
                anyLong(), anyLong());
    }

    @Test
    void heartbeatOfAnExpiredLeaseReturnsLost() {
        when(leaseMapper.select(any(), any()))
                .thenReturn(lease(HOST, DEVICE, 4L, System.currentTimeMillis() - 1L));
        when(inputMapper.countPending(RUN_ID)).thenReturn(3L);
        when(leaseMapper.renew(any(), any(), any(), anyLong(), anyLong(), anyLong()))
                .thenReturn(0);

        HostException error = assertThrows(HostException.class,
                () -> store.heartbeat(run("RUNNING"), HOST, 4L, null));

        assertEquals(HostException.LEASE_LOST, error.getCode());
        assertEquals(3L, inputMapper.countPending(RUN_ID));
    }

    @Test
    void heartbeatRenewsTheLeaseForTheCurrentFence() {
        when(leaseMapper.select(any(), any()))
                .thenReturn(lease(HOST, DEVICE, 5L, System.currentTimeMillis() + 10_000L));
        when(inputMapper.countPending(RUN_ID)).thenReturn(1L);
        when(leaseMapper.renew(any(), any(), any(), anyLong(), anyLong(), anyLong()))
                .thenReturn(1);

        long before = System.currentTimeMillis();
        HostLeaseStore.HeartbeatOutcome outcome =
                store.heartbeat(run("RUNNING"), HOST, 5L, Long.valueOf(45_000L));

        assertFalse(outcome.isTerminal());
        assertFalse(outcome.isCancelRequested());
        assertEquals(1L, outcome.getPendingInputCount());
        assertEquals(5L, outcome.getLease().getFencingToken());
        assertEquals(45_000L, outcome.getLease().getTtlMs());
        assertTrue(outcome.getLease().getExpiresAt() >= before + 45_000L);
        verify(leaseMapper).renew(eq(HostLeaseStore.KIND_RUN), eq(RUN_ID), eq(HOST), eq(5L),
                anyLong(), anyLong());
    }

    @Test
    void heartbeatOnATerminalRunStopsTheClientWithoutRenewing() {
        AgentHostLeaseEntity current = lease(HOST, DEVICE, 5L,
                System.currentTimeMillis() + 10_000L);
        when(leaseMapper.select(any(), any())).thenReturn(current);
        when(inputMapper.countPending(RUN_ID)).thenReturn(2L);

        HostLeaseStore.HeartbeatOutcome outcome =
                store.heartbeat(run("COMPLETED"), HOST, 5L, null);

        assertTrue(outcome.isTerminal());
        assertFalse(outcome.isCancelRequested());
        assertEquals(2L, outcome.getPendingInputCount());
        assertEquals(5L, outcome.getLease().getFencingToken());
        verify(leaseMapper, never()).renew(any(), any(), any(), anyLong(), anyLong(), anyLong());
    }

    @Test
    void heartbeatOnACancelledRunAsksTheClientToStop() {
        when(leaseMapper.select(any(), any()))
                .thenReturn(lease(HOST, DEVICE, 5L, System.currentTimeMillis() + 10_000L));

        HostLeaseStore.HeartbeatOutcome outcome =
                store.heartbeat(run("CANCELLED"), HOST, 5L, null);

        assertTrue(outcome.isTerminal());
        assertTrue(outcome.isCancelRequested());
    }

    @Test
    void claimingATerminalRunIsRejectedBeforeTouchingTheLease() {
        HostException error = assertThrows(HostException.class,
                () -> store.claim(run("COMPLETED"), claim(false)));

        assertEquals(HostException.RUN_TERMINAL, error.getCode());
        verify(leaseMapper, never()).select(any(), any());
    }

    @Test
    void aDisabledHostSwitchRejectsEveryLeaseOperation() {
        properties.getHost().setEnabled(false);

        HostException claimError = assertThrows(HostException.class,
                () -> store.claim(run("RUNNING"), claim(false)));
        assertEquals(HostException.HOST_DISABLED, claimError.getCode());
        assertEquals(503, claimError.getStatus());

        HostException heartbeatError = assertThrows(HostException.class,
                () -> store.heartbeat(run("RUNNING"), HOST, 1L, null));
        assertEquals(HostException.HOST_DISABLED, heartbeatError.getCode());
    }

    @Test
    void currentForAnEmptyRunListDoesNotQueryTheMapper() {
        assertTrue(store.currentFor(null).isEmpty());
        assertTrue(store.currentFor(java.util.Collections.<String>emptyList()).isEmpty());
        verify(leaseMapper, never()).selectByResources(any(), any());
    }

    private static HostLeaseStore.ClaimCommand claim(boolean takeover) {
        HostLeaseStore.ClaimCommand cmd = new HostLeaseStore.ClaimCommand();
        cmd.setHostId(HOST);
        cmd.setDeviceId(DEVICE);
        cmd.setTakeover(takeover);
        return cmd;
    }

    private static AgentHostLeaseEntity lease(String hostId, String deviceId, long token,
                                              long expiresAt) {
        AgentHostLeaseEntity entity = new AgentHostLeaseEntity();
        entity.setResourceKind(HostLeaseStore.KIND_RUN);
        entity.setResourceId(RUN_ID);
        entity.setHostId(hostId);
        entity.setDeviceId(deviceId);
        entity.setFencingToken(Long.valueOf(token));
        entity.setExpiresAt(Long.valueOf(expiresAt));
        return entity;
    }

    private static AgentRunEntity run(String status) {
        AgentRunEntity run = new AgentRunEntity();
        run.setRunId(RUN_ID);
        run.setTenantId(Long.valueOf(1L));
        run.setUserId(Long.valueOf(2L));
        run.setStatus(status);
        return run;
    }
}