package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_host_lease} — the cross-device single-writer fence.
 *
 * <p>One row per leased resource ({@code resource_kind} + {@code resource_id}),
 * shared by run / goal / team / team_run. {@code fencing_token} increases
 * monotonically on every claim, and a write is accepted only when it presents
 * the <b>current</b> token (strict equality, never {@code >=}): a host that
 * wakes up after being throttled must lose, even though its token is older.
 *
 * <p>{@code expires_at = 0} means "released": immediately claimable again, but
 * the token keeps counting up — deleting the row would reset it to 1 and let a
 * stale writer with the old token 1 back in.
 *
 * <p>Composite primary key, so this entity is not bound to a MyBatis-Plus
 * {@code BaseMapper}; {@code AgentHostLeaseMapper} spells out every statement.
 */
@Data
public class AgentHostLeaseEntity implements Serializable {

    /** run|goal|team|team_run. */
    private String resourceKind;

    /** runId / goalId / teamId. */
    private String resourceId;

    private String hostId;

    private String deviceId;

    /** Monotonic fence, +1 per claim. */
    private Long fencingToken;

    /** Epoch millis; 0 = explicitly released. */
    private Long expiresAt;

    private Long updateTime;
}