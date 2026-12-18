package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentHostLeaseEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * Race-safe SQL for {@code agent_host_lease} (run / goal / team single writer).
 *
 * <p>Every mutating statement is a conditional {@code UPDATE}: the row is the
 * lock, and the {@code WHERE} clause is the decision. There is no
 * select-then-write window — the read-back of the new {@code fencing_token}
 * happens after our own conditional write, inside the same transaction, while we
 * still hold the row lock.
 *
 * <p>{@code expires_at = 0} marks a released lease: claimable immediately, but
 * the token keeps counting so an old writer's token can never become valid
 * again.
 */
public interface AgentHostLeaseMapper {

    @Select("SELECT * FROM agent_host_lease "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId}")
    AgentHostLeaseEntity select(@Param("kind") String kind,
                                @Param("resourceId") String resourceId);

    /** All leases of one kind for the given resources (active-run enrichment). */
    @Select("<script>SELECT * FROM agent_host_lease WHERE resource_kind = #{kind} "
            + "AND resource_id IN "
            + "<foreach collection=\"ids\" item=\"id\" open=\"(\" separator=\",\" close=\")\">#{id}</foreach>"
            + "</script>")
    List<AgentHostLeaseEntity> selectByResources(@Param("kind") String kind,
                                                 @Param("ids") List<String> ids);

    /**
     * Steal an expired lease: only rows past the cooldown may be taken, and the
     * token increases monotonically so the previous owner's writes start failing.
     *
     * @return 1 when this caller won, 0 when the row is absent or still live
     */
    @Update("UPDATE agent_host_lease SET host_id = #{hostId}, device_id = #{deviceId}, "
            + "fencing_token = fencing_token + 1, expires_at = #{expiresAt}, update_time = #{now} "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId} "
            + "AND expires_at < #{cooldownCutoff}")
    int claimExpired(@Param("kind") String kind,
                     @Param("resourceId") String resourceId,
                     @Param("hostId") String hostId,
                     @Param("deviceId") String deviceId,
                     @Param("expiresAt") long expiresAt,
                     @Param("now") long now,
                     @Param("cooldownCutoff") long cooldownCutoff);

    /**
     * Re-claim a LIVE lease held by the same host+device (a page reload). The
     * token is bumped so the old page's loop is fenced off immediately; a
     * different tab (different deviceId) cannot use this path.
     *
     * <p>The explicit null-safe comparison is deliberate: MyBatis-Plus parses
     * every UPDATE through JSqlParser before preparing it, and that parser
     * rejects MySQL's {@code <=>} operator. Writing it as {@code <=>} makes the
     * statement fail before it ever reaches MySQL (AGENT_HOST_INTERNAL). Keep the
     * two-branch form so a null deviceId still matches a null column.
     *
     * @return 1 when the same-device takeover won, 0 otherwise
     */
    @Update("UPDATE agent_host_lease SET fencing_token = fencing_token + 1, "
            + "expires_at = #{expiresAt}, update_time = #{now} "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId} "
            + "AND host_id = #{hostId} "
            + "AND (device_id = #{deviceId,jdbcType=VARCHAR} "
            + "OR (device_id IS NULL AND #{deviceId,jdbcType=VARCHAR} IS NULL)) "
            + "AND expires_at > #{now}")
    int takeoverOwn(@Param("kind") String kind,
                    @Param("resourceId") String resourceId,
                    @Param("hostId") String hostId,
                    @Param("deviceId") String deviceId,
                    @Param("expiresAt") long expiresAt,
                    @Param("now") long now);

    @Select("SELECT fencing_token FROM agent_host_lease "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId}")
    Long selectFencingToken(@Param("kind") String kind,
                            @Param("resourceId") String resourceId);

    @Insert("INSERT INTO agent_host_lease "
            + "(resource_kind, resource_id, host_id, device_id, fencing_token, expires_at, update_time) "
            + "VALUES (#{resourceKind}, #{resourceId}, #{hostId}, #{deviceId,jdbcType=VARCHAR}, "
            + "#{fencingToken}, #{expiresAt}, #{updateTime})")
    int insertLease(AgentHostLeaseEntity entity);

    /**
     * Heartbeat / write-through renewal. Zero rows means the fence is gone —
     * the caller must stop writing, not retry.
     */
    @Update("UPDATE agent_host_lease SET expires_at = #{expiresAt}, update_time = #{now} "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId} "
            + "AND host_id = #{hostId} AND fencing_token = #{fencingToken} "
            + "AND expires_at > #{now}")
    int renew(@Param("kind") String kind,
              @Param("resourceId") String resourceId,
              @Param("hostId") String hostId,
              @Param("fencingToken") long fencingToken,
              @Param("expiresAt") long expiresAt,
              @Param("now") long now);

    /**
     * Explicit release: keep the row (and its token) but make it claimable now.
     * Deleting would reset the counter and let a stale token 1 back in.
     */
    @Update("UPDATE agent_host_lease SET expires_at = 0, update_time = #{now} "
            + "WHERE resource_kind = #{kind} AND resource_id = #{resourceId} "
            + "AND host_id = #{hostId} AND fencing_token = #{fencingToken}")
    int release(@Param("kind") String kind,
                @Param("resourceId") String resourceId,
                @Param("hostId") String hostId,
                @Param("fencingToken") long fencingToken,
                @Param("now") long now);
}
