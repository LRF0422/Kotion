package com.knowledge.agent.core.entity;

import lombok.Data;

import java.io.Serializable;

/**
 * Row of {@code agent_client} — "which clients can run something right now".
 *
 * <p>Upserted by the heartbeat (and by claim), never written by the user. Two
 * uses: picking a host for a {@code host=client} goal, and letting the UI answer
 * "this conversation is executing on the desktop (take over)".
 *
 * <p>{@code capabilities_json} carries tool names and coarse flags (background
 * scheduling, vision) — a capability advertisement, never a credential.
 */
@Data
public class AgentClientEntity implements Serializable {

    /** Installation id (desktop: machine/install id; web: per-origin id). */
    private String hostId;

    /** Tab/window id from the last heartbeat. */
    private String deviceId;

    private Long tenantId;

    private Long userId;

    /** web|desktop|mobile. */
    private String platform;

    private String appVersion;

    /** JSON: tool names + backgroundScheduling (non-sensitive). */
    private String capabilitiesJson;

    private Long lastSeenAt;
}