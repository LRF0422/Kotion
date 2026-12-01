package com.knowledge.agent.core.web;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.core.tool.api.R;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.reactive.function.client.WebClient;

import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Stateless web capability endpoints for the client-hosted agent.
 *
 * <p>These are <b>not</b> agent tools in the old sense: they hold no run state,
 * know nothing about a conversation, and cannot call an LLM. They exist because
 * a browser cannot do two things the model needs — hold the search provider's
 * API key, and fetch arbitrary pages without CORS.
 *
 * <p>The client engine owns the tool schema and the result formatting; this
 * controller only performs the egress and returns data.
 */
@Slf4j
@Api(tags = "Agent web capabilities")
@RestController
@RequestMapping("/api/agent/v1/tools")
public class WebToolsController {

    private static final int MAX_QUERY_CHARS = 512;
    private static final int MAX_URL_CHARS = 2048;

    private final AgentCoreProperties properties;
    private final ObjectMapper objectMapper;
    private final WebClient webClient;

    public WebToolsController(AgentCoreProperties properties, ObjectMapper objectMapper) {
        this.properties = properties != null ? properties : new AgentCoreProperties();
        this.objectMapper = objectMapper != null ? objectMapper : new ObjectMapper();
        this.webClient = WebClient.builder().build();
    }

    @ApiOperation("Search the web (server-side API key; stateless)")
    @PostMapping(value = "/web_search", consumes = MediaType.APPLICATION_JSON_VALUE)
    public R<Map<String, Object>> search(@RequestBody(required = false) Map<String, Object> body) {
        AgentStateIdentity.require();
        AgentCoreProperties.Skill.WebSearch config = properties.getSkill().getWebSearch();
        if (!config.isEnabled()) {
            return R.fail("WEB_SEARCH_DISABLED: agent.skill.web-search.enabled=false");
        }
        String query = text(body == null ? null : body.get("query"));
        if (query == null) {
            return R.fail("WEB_SEARCH_QUERY_REQUIRED");
        }
        if (query.length() > MAX_QUERY_CHARS) {
            query = query.substring(0, MAX_QUERY_CHARS);
        }
        if (config.getApiKey() == null || config.getApiKey().trim().isEmpty()) {
            // Never silently "succeed" with no results: the model would treat an
            // empty answer as evidence that nothing exists.
            return R.fail("WEB_SEARCH_NOT_CONFIGURED: agent.skill.web-search.api-key is empty");
        }
        int maxResults = clamp(intValue(body.get("maxResults"), config.getDefaultMaxResults()),
                1, config.getMaxResultsLimit());
        try {
            Map<String, Object> request = new LinkedHashMap<String, Object>();
            request.put("api_key", config.getApiKey());
            request.put("query", query);
            request.put("max_results", maxResults);
            request.put("search_depth", "basic");
            request.put("include_answer", false);
            Map<?, ?> response = webClient.post()
                    .uri(config.getApiUrl())
                    .contentType(MediaType.APPLICATION_JSON)
                    .bodyValue(request)
                    .retrieve()
                    .bodyToMono(Map.class)
                    .block(Duration.ofSeconds(Math.max(1, config.getTimeoutSeconds())));
            List<Map<String, Object>> results = new ArrayList<Map<String, Object>>();
            Object rawResults = response == null ? null : response.get("results");
            if (rawResults instanceof List) {
                for (Object item : (List<?>) rawResults) {
                    if (!(item instanceof Map)) continue;
                    Map<?, ?> row = (Map<?, ?>) item;
                    Map<String, Object> view = new LinkedHashMap<String, Object>();
                    view.put("title", text(row.get("title")));
                    view.put("url", text(row.get("url")));
                    view.put("content", text(row.get("content")));
                    results.add(view);
                }
            }
            Map<String, Object> data = new LinkedHashMap<String, Object>();
            data.put("query", query);
            data.put("count", results.size());
            data.put("results", results);
            return R.data(data);
        } catch (Exception e) {
            log.warn("web_search failed: {}", e.toString());
            return R.fail("WEB_SEARCH_FAILED: " + e.getMessage());
        }
    }

    @ApiOperation("Fetch a URL as plain text (stateless)")
    @PostMapping(value = "/web_fetch", consumes = MediaType.APPLICATION_JSON_VALUE)
    public R<Map<String, Object>> fetch(@RequestBody(required = false) Map<String, Object> body) {
        AgentStateIdentity.require();
        String raw = text(body == null ? null : body.get("url"));
        if (raw == null) {
            return R.fail("WEB_FETCH_URL_REQUIRED");
        }
        String url = raw.length() > MAX_URL_CHARS ? raw.substring(0, MAX_URL_CHARS) : raw;
        String lower = url.toLowerCase(Locale.ROOT);
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            return R.fail("WEB_FETCH_URL_INVALID: only http(s) is allowed");
        }
        AgentCoreProperties.Skill.WebFetch config = properties.getSkill().getWebFetch();
        try {
            Document document = Jsoup.connect(url)
                    .timeout(Math.max(1, config.getTimeoutSeconds()) * 1000)
                    .userAgent("Kotion-Agent/1.0")
                    .get();
            String text = document.body() == null ? "" : document.body().text();
            int max = Math.max(1000, config.getMaxContentLength());
            boolean truncated = text.length() > max;
            String content = truncated ? text.substring(0, max) : text;
            Map<String, Object> data = new LinkedHashMap<String, Object>();
            data.put("url", url);
            data.put("title", document.title());
            data.put("content", content);
            data.put("length", content.length());
            data.put("truncated", truncated);
            return R.data(data);
        } catch (Exception e) {
            log.warn("web_fetch failed for {}: {}", url, e.toString());
            return R.fail("WEB_FETCH_FAILED: " + e.getMessage());
        }
    }

    private static String text(Object value) {
        if (value == null) return null;
        String text = String.valueOf(value).trim();
        return text.isEmpty() ? null : text;
    }

    private static int intValue(Object value, int fallback) {
        if (value instanceof Number) return ((Number) value).intValue();
        if (value instanceof String) {
            try {
                return Integer.parseInt(((String) value).trim());
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }
}
