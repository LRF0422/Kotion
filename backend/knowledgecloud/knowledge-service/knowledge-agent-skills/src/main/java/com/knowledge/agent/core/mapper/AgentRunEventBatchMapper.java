package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentRunEventBatchEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/**
 * SQL for {@code agent_run_event_batch} — the client batch idempotency record.
 *
 * <p>The insert is deliberately plain: the primary key
 * {@code (run_id, batch_id)} is the arbiter, and a duplicate-key error is how
 * the caller learns that a concurrent (or retried) append already won.
 */
public interface AgentRunEventBatchMapper {

    @Select("SELECT * FROM agent_run_event_batch WHERE run_id = #{runId} AND batch_id = #{batchId}")
    AgentRunEventBatchEntity selectByBatch(@Param("runId") String runId,
                                           @Param("batchId") String batchId);

    /** Must be the FIRST statement of the append transaction (see RunEventAppendTx). */
    @Insert("INSERT INTO agent_run_event_batch "
            + "(run_id, batch_id, host_id, first_seq, last_seq, event_count, create_time) "
            + "VALUES (#{runId}, #{batchId}, #{hostId}, #{firstSeq}, #{lastSeq}, #{eventCount}, #{createTime})")
    int insert(AgentRunEventBatchEntity entity);
}