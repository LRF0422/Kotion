package com.knowledge.agent.core.mapper;

import com.baomidou.mybatisplus.annotation.InterceptorIgnore;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.knowledge.agent.core.entity.AgentRunCheckpointEntity;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

/**
 * MyBatis-Plus mapper for the {@code agent_run_checkpoint} table. Only the
 * latest snapshot per run is kept (recovery needs just one).
 */
@InterceptorIgnore(tenantLine = "true")
public interface AgentRunCheckpointMapper extends BaseMapper<AgentRunCheckpointEntity> {

    @Insert("INSERT INTO agent_run_checkpoint (run_id, seq, state_json, create_time) " +
            "VALUES (#{runId}, #{seq}, #{stateJson}, #{createTime}) " +
            "ON DUPLICATE KEY UPDATE seq = VALUES(seq), state_json = VALUES(state_json), " +
            "create_time = VALUES(create_time)")
    void upsertByRunId(AgentRunCheckpointEntity entity);

    @Select("SELECT * FROM agent_run_checkpoint WHERE run_id = #{runId}")
    AgentRunCheckpointEntity selectByRunId(@Param("runId") String runId);

    /**
     * Monotonic snapshot write (V52): a checkpoint may only move forward.
     * Same {@code seq} is a no-op rewrite (idempotent), a lower one is refused —
     * that is the only protection needed against a late, older snapshot
     * silently overwriting the newer state.
     *
     * @return 1 when the row was written, 0 when it is absent or newer
     */
    @Update("UPDATE agent_run_checkpoint SET seq = #{seq}, state_json = #{stateJson}, "
            + "create_time = #{createTime} "
            + "WHERE run_id = #{runId} AND seq <= #{seq}")
    int updateIfNotNewer(@Param("runId") String runId,
                         @Param("seq") long seq,
                         @Param("stateJson") String stateJson,
                         @Param("createTime") long createTime);

    /** First write for a run; must NOT overwrite an existing snapshot (see above). */
    @Insert("INSERT IGNORE INTO agent_run_checkpoint (run_id, seq, state_json, create_time) "
            + "VALUES (#{runId}, #{seq}, #{stateJson}, #{createTime})")
    int insertIfAbsent(@Param("runId") String runId,
                       @Param("seq") long seq,
                       @Param("stateJson") String stateJson,
                       @Param("createTime") long createTime);
}
