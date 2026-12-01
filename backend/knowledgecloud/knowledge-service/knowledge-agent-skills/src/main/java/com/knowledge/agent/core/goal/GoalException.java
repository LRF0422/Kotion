package com.knowledge.agent.core.goal;

/**
 * Goal domain errors carry a stable code so the transport can tell "bad
 * request" (400-ish) from "already running" (409-ish) without string matching.
 */
public class GoalException extends RuntimeException {

    private final String code;

    public GoalException(String code, String message) {
        super(message);
        this.code = code;
    }

    public String getCode() {
        return code;
    }
}