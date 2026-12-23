package com.knowledge.agent.core.web;

import org.junit.jupiter.api.Test;
import org.springframework.web.bind.annotation.GetMapping;

import java.lang.reflect.Method;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;

class AgentHostControllerMappingTest {

    @Test
    void exposesTheEventReadEndpointTheClientReplaysFrom() throws NoSuchMethodException {
        Method read = AgentHostController.class.getMethod("readEvents",
                String.class, long.class, int.class);
        GetMapping mapping = read.getAnnotation(GetMapping.class);
        assertNotNull(mapping);
        assertArrayEquals(new String[] { "/runs/{runId}/events" }, mapping.value());
    }
}
