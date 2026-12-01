package com.knowledge.agent.core.web.dto;

import com.knowledge.agent.core.team.TeamView;
import lombok.Data;

/** Request/response payloads for {@code /api/agent/v1/teams}. */
public final class TeamDtos {

    private TeamDtos() {
    }

    @Data
    public static class EventRequest {
        private String source;
        private String type;
        private String key;
        private Object payload;
        private String dedupeKey;
        /** Plugin-provided connector that produced this event (optional). */
        private String connectorKey;
    }

    @Data
    public static class ConnectorRequest {
        private String connectorKey;
        private String pluginKey;
        private String name;
        private Object config;
    }

    @Data
    public static class TeamBootstrap {
        private TeamView team;
        private boolean created;
        /** Raw ingest token; present only when the team is first created. */
        private String ingestToken;

        public TeamBootstrap(TeamView team, boolean created, String ingestToken) {
            this.team = team;
            this.created = created;
            this.ingestToken = ingestToken;
        }
    }

    @Data
    public static class TokenView {
        private String token;

        public TokenView(String token) {
            this.token = token;
        }
    }

    @Data
    public static class IngestView {
        private String eventId;
        private boolean queued;

        public IngestView(String eventId, boolean queued) {
            this.eventId = eventId;
            this.queued = queued;
        }
    }
}