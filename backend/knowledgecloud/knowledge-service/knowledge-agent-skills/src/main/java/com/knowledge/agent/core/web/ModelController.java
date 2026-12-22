package com.knowledge.agent.core.web;

import com.knowledge.agent.llm.LlmClientFactory;
import com.knowledge.agent.llm.ModelConfig;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Model discovery endpoints (provider/model metadata) — AgentCore rewrite of
 * the V1 controller, same read-only contract ({@code /api/v1/models},
 * {@code /providers}, {@code /chat/config}).
 */
@Api(tags = "Model Discovery (AgentCore)")
@Slf4j
@RestController
@RequestMapping("/api/v1")
@RequiredArgsConstructor
public class ModelController {

    private final LlmClientFactory llmClientFactory;

    @ApiOperation("List available models")
    @GetMapping("/models")
    public ResponseEntity<Map<String, Object>> listModels() {
        List<Map<String, Object>> data = new ArrayList<>();
        Map<String, List<String>> allModels = llmClientFactory.getAllModels();
        Map<String, LlmClientFactory.ProviderConfig> providers = llmClientFactory.getProviders();
        for (Map.Entry<String, List<String>> entry : allModels.entrySet()) {
            String provider = entry.getKey();
            LlmClientFactory.ProviderConfig providerConfig = providers == null ? null : providers.get(provider);
            for (String model : entry.getValue()) {
                Map<String, Object> modelInfo = new LinkedHashMap<>();
                modelInfo.put("id", model);
                modelInfo.put("object", "model");
                modelInfo.put("owned_by", provider);
                modelInfo.put("provider", provider);
                // Vision capability — lets the client surface image affordances
                // and warn before a model silently drops the images.
                modelInfo.put("supportsVision", llmClientFactory.supportsVision(model));
                ModelConfig modelConfig = providerConfig == null ? null : providerConfig.findModelConfig(model);
                modelInfo.put("advanced", modelConfig != null && Boolean.TRUE.equals(modelConfig.getAdvanced()));
                data.add(modelInfo);
            }
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("object", "list");
        body.put("data", data);
        return ResponseEntity.ok(body);
    }

    @ApiOperation("List available providers")
    @GetMapping("/providers")
    public ResponseEntity<Map<String, Object>> listProviders() {
        List<String> providers = llmClientFactory.getAvailableProviders();
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("object", "list");
        body.put("data", providers);
        return ResponseEntity.ok(body);
    }

    @ApiOperation("Get provider capabilities and configuration")
    @GetMapping("/chat/config")
    public ResponseEntity<Map<String, Object>> getConfig() {
        Map<String, Object> config = new LinkedHashMap<>();
        Map<String, Object> features = new LinkedHashMap<>();
        features.put("streaming", true);
        features.put("toolStreaming", true);
        features.put("multiStep", true);
        features.put("multiAgent", true);
        config.put("features", features);
        config.put("defaultModel", llmClientFactory.getDefaultModel());
        return ResponseEntity.ok(config);
    }
}
