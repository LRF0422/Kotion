package com.knowledge.agent.core.web;

import com.knowledge.agent.core.web.dto.CreateRunRequest;
import org.junit.jupiter.api.Test;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;

import java.lang.reflect.Method;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Regression guards for the URL contract (/api/agent/v1/runs) and the package
 * placement: the agent runtime must live inside {@code com.knowledge.agent.*}
 * (the agent module's component-scan base) so the application's own scan
 * registers the controller — no spring.factories tricks.
 */
class EditorAgentControllerMappingTest {

    @Test
    void controllerLivesInsideAgentModulePackage() {
        String packageName = EditorAgentController.class.getPackage().getName();
        assertTrue(packageName.startsWith("com.knowledge.agent."),
                "controller must live inside com.knowledge.agent.* (app scan base), was: " + packageName);
    }

    @Test
    void controllerMapsUnderApiAgentV1() {
        RequestMapping mapping = EditorAgentController.class.getAnnotation(RequestMapping.class);
        assertNotNull(mapping, "controller must declare @RequestMapping");
        assertArrayEquals(new String[] { "/api/agent/v1" }, mapping.value());
    }

    @Test
    void createRunEndpointIsPostRuns() throws NoSuchMethodException {
        Method create = EditorAgentController.class.getMethod("create", CreateRunRequest.class);
        PostMapping post = create.getAnnotation(PostMapping.class);
        assertNotNull(post);
        assertArrayEquals(new String[] { "/runs" }, post.value());
    }

    @Test
    void serverLoopTransportIsGone() {
        // Resume / messages / SSE were the server loop's channels. Runs are
        // executed by the client; only create/get/children/cancel remain here.
        assertTrue(java.util.Arrays.stream(EditorAgentController.class.getMethods())
                .noneMatch(method -> "resume".equals(method.getName())
                        || "sendMessage".equals(method.getName())
                        || "events".equals(method.getName())));
    }
}
