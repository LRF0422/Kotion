package com.knowledge.agent.core.session;

import com.knowledge.agent.api.dto.ChatMessage;

import java.util.List;

/**
 * Session title derived from the first non-empty user message. Kept as a pure
 * helper after the server-side thread summarizer was removed (the desktop now
 * owns rolling summaries locally).
 */
public final class SessionTitle {

    private SessionTitle() {
    }

    public static String from(List<ChatMessage> messages) {
        if (messages == null) {
            return null;
        }
        for (ChatMessage message : messages) {
            if ("user".equalsIgnoreCase(message.getRole()) && message.getContent() != null
                    && !message.getContent().trim().isEmpty()) {
                String content = message.getContent().trim().replaceAll("\\s+", " ");
                return content.length() > 30 ? content.substring(0, 30) : content;
            }
        }
        return null;
    }
}
