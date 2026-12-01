package com.knowledge.agent.core.team;

/** Team domain errors with a stable code for the transport. */
public class TeamException extends RuntimeException {

    private final String code;

    public TeamException(String code, String message) {
        super(message);
        this.code = code;
    }

    public String getCode() {
        return code;
    }
}