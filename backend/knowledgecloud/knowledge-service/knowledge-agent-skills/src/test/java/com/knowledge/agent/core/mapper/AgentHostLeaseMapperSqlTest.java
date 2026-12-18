package com.knowledge.agent.core.mapper;

import net.sf.jsqlparser.parser.CCJSqlParserUtil;
import org.apache.ibatis.annotations.Update;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertNotNull;

/**
 * MyBatis-Plus runs every UPDATE through JSqlParser (the tenant interceptor
 * calls {@code parserMulti} before preparing the statement), so a mapper
 * statement can fail before MySQL ever sees it. JSqlParser 4.4 rejects MySQL's
 * {@code <=>} operator; this pins the null-safe comparison to a form the parser
 * accepts.
 */
class AgentHostLeaseMapperSqlTest {

    @Test
    void takeoverOwnSqlIsAcceptedByTheMybatisPlusSqlParser() throws Exception {
        Update update = AgentHostLeaseMapper.class
                .getMethod("takeoverOwn", String.class, String.class, String.class,
                        String.class, long.class, long.class)
                .getAnnotation(Update.class);
        assertNotNull(update, "takeoverOwn must keep its @Update annotation");
        // The runtime statement has JDBC placeholders; the annotation uses MyBatis names.
        String sql = String.join("", update.value()).replaceAll("#\\{[^}]+}", "?");
        assertDoesNotThrow(() -> CCJSqlParserUtil.parseStatements(sql), sql);
    }
}
