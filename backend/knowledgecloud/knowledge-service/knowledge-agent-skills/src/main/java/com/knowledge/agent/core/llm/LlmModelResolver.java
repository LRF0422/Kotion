package com.knowledge.agent.core.llm;

import com.knowledge.agent.llm.LlmClient;
import com.knowledge.agent.llm.LlmClientFactory;
import com.knowledge.agent.llm.ModelConfig;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.Map;

/**
 * Resolves a client-supplied model id to a configured provider and the vendor's
 * model id — the proxy's allow-list (contract G0).
 *
 * <p>Difference to {@link LlmClientFactory#getClientForModel(String)}: that
 * method silently falls back to the default provider (and the provider client
 * further substitutes its only declared model), which is right for a server-side
 * run that must keep going but wrong for a proxy — "you asked for a model I do
 * not have" has to be visible, otherwise the user sees one model and the bill
 * names another. Here an unknown id is a {@code MODEL_NOT_FOUND} (404), and the
 * id actually sent upstream is always reported back in the {@code start} frame
 * and the {@code X-Model-Used} response header.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class LlmModelResolver {

    private final LlmClientFactory clientFactory;

    /**
     * @param requestedModel model id from the request; blank means
     *                       {@code agent.default-model}
     * @throws LlmProxyException {@code MODEL_NOT_FOUND} when no configured
     *                           provider declares the id
     */
    public ResolvedModel resolve(String requestedModel) {
        String requested = requestedModel == null ? "" : requestedModel.trim();
        boolean explicit = !requested.isEmpty();
        if (!explicit) {
            requested = clientFactory.getDefaultModel() == null
                    ? "" : clientFactory.getDefaultModel().trim();
        }

        Map<String, LlmClientFactory.ProviderConfig> providers = clientFactory.getProviders();
        if (providers == null || providers.isEmpty()) {
            throw LlmProxyException.modelNotFound(explicit ? requested : clientFactory.getDefaultModel());
        }

        // 1) A declared model name or alias (also covers vendor ids that contain
        //    a slash, e.g. "deepseek-ai/DeepSeek-V3" — never treat that as a
        //    provider prefix).
        if (!requested.isEmpty()) {
            for (Map.Entry<String, LlmClientFactory.ProviderConfig> entry : providers.entrySet()) {
                LlmClientFactory.ProviderConfig config = entry.getValue();
                if (config == null) {
                    continue;
                }
                ModelConfig model = config.findModelConfig(requested);
                if (model != null && model.getName() != null) {
                    return build(entry.getKey(), requested, model);
                }
            }

            // 2) Explicit "provider/model" selector for a configured provider.
            int slash = requested.indexOf('/');
            if (slash > 0) {
                String provider = requested.substring(0, slash);
                String remainder = requested.substring(slash + 1);
                LlmClientFactory.ProviderConfig config = providers.get(provider);
                if (config != null) {
                    ModelConfig model = config.findModelConfig(remainder);
                    if (model != null && model.getName() != null) {
                        return build(provider, requested, model);
                    }
                }
            }

            if (explicit) {
                throw LlmProxyException.modelNotFound(requested);
            }
        }

        // 3) Blank model whose default is not declared: use the default
        //    provider's first declared model instead of failing. This keeps the
        //    "backend default" option working when agent.default-model drifts
        //    from the provider map (a real deployment bug, logged by the factory).
        String defaultProvider = clientFactory.getDefaultProvider();
        LlmClientFactory.ProviderConfig defaultConfig = providers.get(defaultProvider);
        String fallback = defaultConfig == null ? null : defaultConfig.getModelNames().isEmpty()
                ? null : defaultConfig.getModelNames().get(0);
        if (fallback == null) {
            throw LlmProxyException.modelNotFound(requested);
        }
        log.warn("llm.proxy: agent.default-model '{}' is not declared by any provider; "
                + "using '{}' of provider '{}'", requested, fallback, defaultProvider);
        return build(defaultProvider, requested, defaultConfig.findModelConfig(fallback));
    }

    private ResolvedModel build(String provider, String requested, ModelConfig model) {
        LlmClient client = clientFactory.getClient(provider);
        ResolvedModel resolved = new ResolvedModel();
        resolved.setProvider(provider);
        resolved.setClient(client);
        resolved.setRequestedModel(requested);
        resolved.setModel(model != null && model.getName() != null ? model.getName() : requested);
        resolved.setMaxTokens(model != null && model.getMaxTokens() > 0 ? model.getMaxTokens() : 4096);
        resolved.setTemperature(model != null ? model.getTemperature() : 0.7d);
        resolved.setAdvanced(resolveAdvanced(model));
        return resolved;
    }

    /**
     * Advanced-model policy is opt-in per model. Existing deployments keep every
     * model usable by free accounts until a model is explicitly marked
     * {@code advanced: true}.
     */
    private Boolean resolveAdvanced(ModelConfig model) {
        return model != null && Boolean.TRUE.equals(model.getAdvanced());
    }

    /** A resolved provider + vendor model id, with the client to call it. */
    @lombok.Data
    public static class ResolvedModel {

        /** Provider name as configured ({@code agent.providers.<name>}). */
        private String provider;

        /** Model id the caller asked for (may be an alias). */
        private String requestedModel;

        /** Model id sent to the vendor (alias already mapped). */
        private String model;

        private LlmClient client;

        /** Per-model output ceiling from config — the clamp for {@code maxTokens}. */
        private int maxTokens;

        /** Per-model default temperature, used when the request omits one. */
        private double temperature;

        /** Whether this model requires the paid advanced-models entitlement. */
        private Boolean advanced;
    }
}
