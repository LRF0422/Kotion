package com.knowledge.agent.core.llm;

import com.knowledge.agent.llm.LlmClientFactory;
import com.knowledge.agent.llm.ModelConfig;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class LlmModelResolverTest {

    @Test
    void modelsAreBasicUnlessExplicitlyMarkedAdvanced() {
        LlmModelResolver resolver = resolver("basic-model", model("basic-model"),
                model("pro-model"));

        assertFalse(resolver.resolve(null).getAdvanced());
        assertFalse(resolver.resolve("basic-model").getAdvanced());
        assertFalse(resolver.resolve("pro-model").getAdvanced());
    }

    @Test
    void aliasOfDefaultModelIsStillBasic() {
        LlmModelResolver resolver = resolver("chat-alias",
                modelWithAlias("vendor-basic", "chat-alias"));

        assertFalse(resolver.resolve("chat-alias").getAdvanced());
    }

    @Test
    void explicitAdvancedFlagRequiresTheEntitlement() {
        LlmModelResolver resolver = resolver("basic-model",
                model("basic-model"),
                model("pro-model", Boolean.FALSE),
                model("promoted-basic", Boolean.TRUE));

        assertFalse(resolver.resolve("pro-model").getAdvanced());
        assertTrue(resolver.resolve("promoted-basic").getAdvanced());
    }

    @Test
    void fallbackWhenDefaultModelIsNotDeclaredIsNeverAdvanced() {
        LlmModelResolver resolver = resolver("missing-default",
                model("only-model"),
                model("second-model"));

        assertFalse(resolver.resolve(null).getAdvanced());
    }

    private LlmModelResolver resolver(String defaultModel, ModelConfig... models) {
        LlmClientFactory.ProviderConfig provider = new LlmClientFactory.ProviderConfig();
        provider.setBaseUrl("https://vendor.example/v1");
        provider.setApiKey("test-key");
        provider.setModels(new ArrayList<>(Arrays.asList(models)));
        Map<String, LlmClientFactory.ProviderConfig> providers = new LinkedHashMap<>();
        providers.put("vendor", provider);

        LlmClientFactory factory = new LlmClientFactory();
        factory.setDefaultProvider("vendor");
        factory.setDefaultModel(defaultModel);
        factory.setProviders(providers);
        factory.init();
        return new LlmModelResolver(factory);
    }

    private static ModelConfig model(String name) {
        return ModelConfig.builder().name(name).build();
    }

    private static ModelConfig model(String name, Boolean advanced) {
        return ModelConfig.builder().name(name).advanced(advanced).build();
    }

    private static ModelConfig modelWithAlias(String name, String... aliases) {
        return ModelConfig.builder()
                .name(name)
                .aliases(new ArrayList<>(Arrays.asList(aliases)))
                .build();
    }
}
