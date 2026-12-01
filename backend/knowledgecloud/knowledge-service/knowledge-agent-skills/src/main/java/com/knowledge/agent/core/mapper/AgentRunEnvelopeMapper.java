package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentRunEnvelopeEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/**
 * SQL for {@code agent_run_envelope} — write-once at creation, read on claim.
 */
public interface AgentRunEnvelopeMapper {

    @Select("SELECT * FROM agent_run_envelope WHERE run_id = #{runId}")
    AgentRunEnvelopeEntity selectByRunId(@Param("runId") String runId);

    /** First write wins: a repeated create must not replace a frozen envelope. */
    @Insert("INSERT IGNORE INTO agent_run_envelope (run_id, envelope_json, create_time) "
            + "VALUES (#{runId}, #{envelopeJson}, #{createTime})")
    int insertIfAbsent(AgentRunEnvelopeEntity entity);
}