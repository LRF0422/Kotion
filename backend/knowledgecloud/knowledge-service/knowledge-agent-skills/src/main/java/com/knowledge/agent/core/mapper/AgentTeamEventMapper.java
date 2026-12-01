package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentTeamEventEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * SQL for the team bus. Inserts are {@code INSERT IGNORE}: the unique
 * (team_id, dedupe_key) is the idempotency boundary for webhook retries.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentTeamEventMapper extends BaseMapper<AgentTeamEventEntity> {

    @Insert("INSERT IGNORE INTO agent_team_event (event_id, team_id, tenant_id, user_id, from_member, "
            + "to_member, type, event_key, dedupe_key, payload_json, status, attempts, "
            + "next_attempt_at, run_id, error, created_at, updated_at) "
            + "VALUES (#{eventId}, #{teamId}, #{tenantId}, #{userId}, #{fromMember}, #{toMember}, "
            + "#{type}, #{eventKey,jdbcType=VARCHAR}, #{dedupeKey}, "
            + "#{payloadJson,jdbcType=LONGVARCHAR}, #{status}, #{attempts}, #{nextAttemptAt}, "
            + "#{runId,jdbcType=VARCHAR}, #{error,jdbcType=LONGVARCHAR}, #{createdAt}, #{updatedAt})")
    int insertIgnore(AgentTeamEventEntity entity);

    @Select("SELECT * FROM agent_team_event WHERE team_id = #{teamId} "
            + "AND dedupe_key = #{dedupeKey} LIMIT 1")
    AgentTeamEventEntity selectByDedupe(@Param("teamId") String teamId,
                                        @Param("dedupeKey") String dedupeKey);

    /** Timeline page: ascending id, so a poller can use {@code sinceId}. */
    @Select("SELECT * FROM agent_team_event WHERE team_id = #{teamId} AND id > #{sinceId} "
            + "ORDER BY id ASC LIMIT #{limit}")
    List<AgentTeamEventEntity> selectByTeam(@Param("teamId") String teamId,
                                            @Param("sinceId") long sinceId,
                                            @Param("limit") int limit);

    @Select("SELECT * FROM agent_team_event WHERE team_id = #{teamId} AND status = 'pending' "
            + "AND next_attempt_at <= #{now} AND to_member IN ('coordinator', '*') "
            + "AND from_member <> #{coordinatorMemberId} "
            + "ORDER BY id ASC LIMIT #{limit}")
    List<AgentTeamEventEntity> selectPendingForCoordinator(@Param("teamId") String teamId,
                                                           @Param("coordinatorMemberId") String coordinatorMemberId,
                                                           @Param("now") long now,
                                                           @Param("limit") int limit);

    @Select("SELECT * FROM agent_team_event WHERE team_id = #{teamId} AND status = 'pending' "
            + "AND next_attempt_at <= #{now} AND to_member IN (#{memberId}, '*') "
            + "AND from_member <> #{memberId} "
            + "ORDER BY id ASC LIMIT #{limit}")
    List<AgentTeamEventEntity> selectPendingForMember(@Param("teamId") String teamId,
                                                      @Param("memberId") String memberId,
                                                      @Param("now") long now,
                                                      @Param("limit") int limit);

    /** Inbox read for a member (no status change; dispatch owns delivery). */
    @Select("SELECT * FROM agent_team_event WHERE team_id = #{teamId} AND id > #{sinceId} "
            + "AND to_member IN (#{memberId}, '*') AND from_member <> #{memberId} "
            + "ORDER BY id ASC LIMIT #{limit}")
    List<AgentTeamEventEntity> selectInbox(@Param("teamId") String teamId,
                                           @Param("memberId") String memberId,
                                           @Param("sinceId") long sinceId,
                                           @Param("limit") int limit);

    @Select("SELECT COUNT(*) FROM agent_team_event WHERE team_id = #{teamId} "
            + "AND status = 'pending'")
    int countPending(@Param("teamId") String teamId);

    @Update("UPDATE agent_team_event SET status = 'processing', run_id = #{runId}, "
            + "updated_at = #{now} WHERE event_id = #{eventId} AND status = 'pending'")
    int markProcessing(@Param("eventId") String eventId, @Param("runId") String runId,
                       @Param("now") long now);

    @Update("UPDATE agent_team_event SET status = #{status}, error = #{error,jdbcType=LONGVARCHAR}, "
            + "updated_at = #{now} WHERE run_id = #{runId} AND status = 'processing'")
    int finishByRun(@Param("runId") String runId, @Param("status") String status,
                    @Param("error") String error, @Param("now") long now);

    @Update("UPDATE agent_team_event SET attempts = #{attempts}, next_attempt_at = #{nextAttemptAt}, "
            + "error = #{error,jdbcType=LONGVARCHAR}, updated_at = #{now} "
            + "WHERE event_id = #{eventId} AND status = 'pending'")
    int markAttempt(@Param("eventId") String eventId, @Param("attempts") int attempts,
                    @Param("nextAttemptAt") long nextAttemptAt,
                    @Param("error") String error, @Param("now") long now);

    @Update("UPDATE agent_team_event SET status = 'failed', error = #{error,jdbcType=LONGVARCHAR}, "
            + "updated_at = #{now} WHERE event_id = #{eventId} AND status = 'pending'")
    int fail(@Param("eventId") String eventId, @Param("error") String error,
             @Param("now") long now);
}