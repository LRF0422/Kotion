package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentRunEventEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

import java.util.List;

/**
 * MyBatis-Plus mapper for the {@code agent_run_event} cold-tier event log.
 * Append-only; replay reads by (run_id, seq) ascending.
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentRunEventMapper extends BaseMapper<AgentRunEventEntity> {

    @Insert("INSERT INTO agent_run_event (run_id, seq, event_type, payload, create_time) " +
            "VALUES (#{runId}, #{seq}, #{eventType}, #{payload}, #{createTime})")
    void insertEvent(AgentRunEventEntity entity);

    /**
     * Multi-row cold-tier insert used by the async mirror drain. One round trip
     * per batch instead of one per streamed token.
     */
    @Insert("<script>INSERT INTO agent_run_event (run_id, seq, event_type, payload, create_time) VALUES " +
            "<foreach collection=\"list\" item=\"e\" separator=\",\">" +
            "(#{e.runId}, #{e.seq}, #{e.eventType}, #{e.payload}, #{e.createTime})" +
            "</foreach></script>")
    void insertBatch(@Param("list") List<AgentRunEventEntity> entities);

    @Select("SELECT * FROM agent_run_event WHERE run_id = #{runId} AND seq > #{afterSeq} " +
            "ORDER BY seq ASC LIMIT #{limit}")
    List<AgentRunEventEntity> selectAfterSeq(@Param("runId") String runId,
                                             @Param("afterSeq") long afterSeq,
                                             @Param("limit") int limit);

    /**
     * Multi-row insert of CLIENT-authored events (V52). Unlike the server mirror
     * this writes {@code origin='client'} and the per-event dedupe key, and it is
     * deliberately NOT {@code INSERT IGNORE}: the whole batch is one transaction,
     * so a {@code uk_run_seq} collision must abort and roll back the batch rather
     * than leave a partial range inside a granted seq window.
     */
    @Insert("<script>INSERT INTO agent_run_event " +
            "(run_id, seq, event_type, payload, origin, idempotency_key, create_time) VALUES " +
            "<foreach collection=\"list\" item=\"e\" separator=\",\">" +
            "(#{e.runId}, #{e.seq}, #{e.eventType}, #{e.payload}, " +
            "#{e.origin,jdbcType=VARCHAR}, #{e.idempotencyKey,jdbcType=VARCHAR}, #{e.createTime})" +
            "</foreach></script>")
    void insertClientBatch(@Param("list") List<AgentRunEventEntity> entities);

    @Select("SELECT COALESCE(MAX(seq), 0) FROM agent_run_event WHERE run_id = #{runId}")
    long selectMaxSeq(@Param("runId") String runId);

    /** Delete cold events older than the retention cutoff, in bounded batches. */
    @org.apache.ibatis.annotations.Delete("DELETE FROM agent_run_event " +
            "WHERE create_time > 0 AND create_time < #{cutoffMs} LIMIT #{limit}")
    int deleteOlderThan(@Param("cutoffMs") long cutoffMs, @Param("limit") int limit);

    /** Retain the most recent {@code keep} events per run (cold-tier trim). */
    @org.apache.ibatis.annotations.Delete("DELETE FROM agent_run_event WHERE run_id = #{runId} " +
            "AND seq <= (SELECT m FROM (SELECT COALESCE(MAX(seq), 0) - #{keep} AS m " +
            "FROM agent_run_event WHERE run_id = #{runId}) t)")
    int trimTail(@Param("runId") String runId, @Param("keep") int keep);
}
