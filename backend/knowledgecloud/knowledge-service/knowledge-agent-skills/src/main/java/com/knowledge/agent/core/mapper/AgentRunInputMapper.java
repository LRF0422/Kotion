package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentRunInputEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.util.List;

/**
 * SQL for {@code agent_run_input} — the durable user-intent inbox.
 *
 * <p>Writes are idempotent by {@code (run_id, idempotency_key)}; the insert is
 * plain (not {@code INSERT IGNORE}) so the caller can tell "stored now" from
 * "already stored" by catching the duplicate-key error and reading the row back.
 */
public interface AgentRunInputMapper {

    @Insert("INSERT INTO agent_run_input "
            + "(input_id, run_id, tenant_id, user_id, kind, payload_json, idempotency_key, "
            + "status, create_time, consumed_at) "
            + "VALUES (#{inputId}, #{runId}, #{tenantId}, #{userId}, #{kind}, #{payloadJson}, "
            + "#{idempotencyKey}, #{status}, #{createTime}, #{consumedAt,jdbcType=BIGINT})")
    int insert(AgentRunInputEntity entity);

    @Select("SELECT * FROM agent_run_input WHERE run_id = #{runId} "
            + "AND idempotency_key = #{idempotencyKey}")
    AgentRunInputEntity selectByKey(@Param("runId") String runId,
                                    @Param("idempotencyKey") String idempotencyKey);

    @Select("SELECT * FROM agent_run_input WHERE run_id = #{runId} AND input_id = #{inputId}")
    AgentRunInputEntity selectByInputId(@Param("runId") String runId,
                                        @Param("inputId") String inputId);

    @Select("SELECT * FROM agent_run_input WHERE run_id = #{runId} AND status = #{status} "
            + "ORDER BY id ASC LIMIT #{limit}")
    List<AgentRunInputEntity> selectByStatus(@Param("runId") String runId,
                                             @Param("status") String status,
                                             @Param("limit") int limit);

    @Select("SELECT COUNT(*) FROM agent_run_input WHERE run_id = #{runId} AND status = 'pending'")
    long countPending(@Param("runId") String runId);

    /**
     * Consume inputs the host has already durably folded into events. The
     * {@code status = 'pending'} guard keeps ack idempotent: a retried ack
     * updates nothing instead of moving the consumed timestamp.
     */
    @Update("<script>UPDATE agent_run_input SET status = 'consumed', consumed_at = #{now} "
            + "WHERE run_id = #{runId} AND status = 'pending' AND input_id IN "
            + "<foreach collection=\"inputIds\" item=\"id\" open=\"(\" separator=\",\" close=\")\">#{id}</foreach>"
            + "</script>")
    int ack(@Param("runId") String runId,
            @Param("inputIds") List<String> inputIds,
            @Param("now") long now);
}