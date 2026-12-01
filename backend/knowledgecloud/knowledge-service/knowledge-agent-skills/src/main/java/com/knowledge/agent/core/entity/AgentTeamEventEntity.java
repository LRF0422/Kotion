package com.knowledge.agent.core.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;

/**
 * MyBatis-Plus entity for {@code agent_team_event} — the append-only team bus.
 *
 * <p>One row is one message: an inbound email/webhook, a teammate's result, a
 * question, or a system note. {@code status} is DELIVERY state, not content:
 * the event stays readable forever (the UI replays it), while dispatch moves it
 * pending → processing → done/failed.
 */
@Data
@TableName("agent_team_event")
public class AgentTeamEventEntity implements Serializable {

    @TableId(type = IdType.AUTO)
    private Long id;

    /** Server event id ({@code ev_ + uuid}). */
    private String eventId;

    private String teamId;

    private Long tenantId;

    private Long userId;

    /** member_id, {@code external:<source>} or {@code system}. */
    private String fromMember;

    /** member_id, {@code coordinator} or {@code *} (broadcast). */
    private String toMember;

    /** inbound.* | agent.* | system.*. */
    private String type;

    private String eventKey;

    /** Idempotency key inside one team (hashed). */
    private String dedupeKey;

    /** External payload; treated as data, never as instructions. */
    private String payloadJson;

    /** pending|processing|done|failed|ignored. */
    private String status;

    private Integer attempts;

    private Long nextAttemptAt;

    private String runId;

    private String error;

    private Long createdAt;

    private Long updatedAt;
}