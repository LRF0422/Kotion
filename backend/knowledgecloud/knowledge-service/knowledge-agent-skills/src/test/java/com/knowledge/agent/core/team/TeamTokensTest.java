package com.knowledge.agent.core.team;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Tokens are shown once and only their hash is compared. */
class TeamTokensTest {

    @Test
    void tokensAreUrlSafeAndUnique() {
        String first = TeamTokens.newToken();
        String second = TeamTokens.newToken();
        assertNotEquals(first, second);
        assertTrue(first.length() >= 40);
        assertFalse(first.contains("+"));
        assertFalse(first.contains("/"));
        assertFalse(first.contains("="));
    }

    @Test
    void hashIsStableAndVerificationIsExact() {
        String token = TeamTokens.newToken();
        String hash = TeamTokens.hash(token);
        assertEquals(64, hash.length());
        assertTrue(TeamTokens.verify(token, hash));
        assertFalse(TeamTokens.verify(token + "x", hash));
        assertFalse(TeamTokens.verify("", hash));
        assertFalse(TeamTokens.verify(token, null));
    }
}