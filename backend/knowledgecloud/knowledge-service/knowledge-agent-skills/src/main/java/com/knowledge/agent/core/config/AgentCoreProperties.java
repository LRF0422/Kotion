package com.knowledge.agent.core.config;

import lombok.Data;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Stateless agent capability configuration.
 *
 * <p>The desktop agent runs locally and calls model vendors directly. The
 * server no longer owns an LLM client, run/session state, saved skills or
 * remote-skill registry; only the stateless web search/fetch endpoints need
 * server-side provider credentials.
 */
@Data
@ConfigurationProperties(prefix = "agent")
public class AgentCoreProperties {

    private Skill skill = new Skill();

    @Data
    public static class Skill {
        private WebSearch webSearch = new WebSearch();
        private WebFetch webFetch = new WebFetch();

        @Data
        public static class WebSearch {
            private boolean enabled = true;
            private String provider = "tavily";
            private String apiUrl = "https://api.tavily.com/search";
            private String apiKey = "";
            private int timeoutSeconds = 10;
            private int defaultMaxResults = 5;
            private int maxResultsLimit = 20;
        }

        @Data
        public static class WebFetch {
            private int timeoutSeconds = 15;
            private int maxContentLength = 50000;
        }
    }
}
