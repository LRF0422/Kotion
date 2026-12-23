package com.knowledge.agent.core.mapper;

import com.knowledge.agent.core.entity.AgentRunTerminalEntity;
import org.apache.ibatis.annotations.Delete;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

/**
 * SQL for {@code agent_run_terminal} — the finalize idempotency key.
 *
 * <p>{@code INSERT IGNORE} rather than {@code ON DUPLICATE KEY UPDATE}: Connector/J
 * reports the "matched but unchanged" case as 1 affected row under
 * {@code CLIENT_FOUND_ROWS}, which would make "inserted" and "already there"
 * indistinguishable. {@code INSERT IGNORE} reliably returns 1 only when the row
 * was actually created, which is exactly the "am I the one who projects?"
 * question.
 */
public interface AgentRunTerminalMapper {

    @Insert("INSERT IGNORE INTO agent_run_terminal "
            + "(run_id, status, terminal_seq, finalized_at, projected) "
            + "VALUES (#{runId}, #{status}, #{terminalSeq}, #{finalizedAt}, 0)")
    int insertIfAbsent(AgentRunTerminalEntity entity);

    @Select("SELECT * FROM agent_run_terminal WHERE run_id = #{runId}")
    AgentRunTerminalEntity selectByRunId(@Param("runId") String runId);

    /** Serialize concurrent finalizers on the terminal row. */
    @Select("SELECT * FROM agent_run_terminal WHERE run_id = #{runId} FOR UPDATE")
    AgentRunTerminalEntity selectForUpdate(@Param("runId") String runId);

    @Update("UPDATE agent_run_terminal SET projected = 1 WHERE run_id = #{runId}")
    int markProjected(@Param("runId") String runId);

    /** Roll back a finalize claim whose projection failed, so a retry can try again. */
    @Delete("DELETE FROM agent_run_terminal WHERE run_id = #{runId}")
    int deleteByRunId(@Param("runId") String runId);
}
