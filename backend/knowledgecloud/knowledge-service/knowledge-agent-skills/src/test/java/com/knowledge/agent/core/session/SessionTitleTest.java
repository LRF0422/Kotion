package com.knowledge.agent.core.session;

import com.knowledge.agent.api.dto.ChatMessage;
import org.junit.jupiter.api.Test;

import java.util.Arrays;
import java.util.Collections;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class SessionTitleTest {

    @Test
    void takesTheFirstNonEmptyUserMessage() {
        assertEquals("写一个周报", SessionTitle.from(Arrays.asList(
                ChatMessage.builder().role("assistant").content("你好").build(),
                ChatMessage.builder().role("user").content("   ").build(),
                ChatMessage.builder().role("user").content("  写一个周报  ").build())));
    }

    @Test
    void collapsesWhitespaceAndTruncatesToThirtyCharacters() {
        String text = "第一行\n\n第二行\t更多内容这个标题会非常长超过三十个字符的限制需要被截断";
        String title = SessionTitle.from(Collections.singletonList(
                ChatMessage.builder().role("user").content(text).build()));
        assertEquals(30, title.length());
        assertEquals("第一行 第二行 更多内容这个标题会非常长超过三十个字符的限制", title);
    }

    @Test
    void returnsNullWithoutAUserMessage() {
        assertNull(SessionTitle.from(Collections.singletonList(
                ChatMessage.builder().role("assistant").content("你好").build())));
        assertNull(SessionTitle.from(null));
    }
}
