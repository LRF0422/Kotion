package com.knowledge.agent.core.team;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;

/**
 * Ingest token generation/verification. Only the hash is stored; the raw token
 * is shown to the user once (same rule as API keys).
 */
public final class TeamTokens {

    private static final SecureRandom RANDOM = new SecureRandom();

    private TeamTokens() {
    }

    /** 32 random bytes, URL-safe base64 without padding. */
    public static String newToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    public static String hash(String raw) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] out = digest.digest(raw.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(out.length * 2);
            for (byte b : out) {
                sb.append(String.format("%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    /** Constant-time comparison of a presented token with the stored hash. */
    public static boolean verify(String raw, String storedHash) {
        if (raw == null || raw.trim().isEmpty() || storedHash == null) {
            return false;
        }
        byte[] left = hash(raw).getBytes(StandardCharsets.US_ASCII);
        byte[] right = storedHash.getBytes(StandardCharsets.US_ASCII);
        return MessageDigest.isEqual(left, right);
    }
}