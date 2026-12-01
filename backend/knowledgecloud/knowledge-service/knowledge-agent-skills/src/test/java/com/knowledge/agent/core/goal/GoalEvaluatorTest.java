package com.knowledge.agent.core.goal;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.llm.LlmGateway;
import com.knowledge.agent.core.llm.LlmInferRequest;
import com.knowledge.agent.core.llm.LlmResult;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** Judging is fail-closed: an unparseable verdict must never pass a goal. */
class GoalEvaluatorTest {

    private static final long NOW = 1_700_000_000_000L;

    private final LlmGateway llm = mock(LlmGateway.class);
    private final ObjectMapper mapper = new ObjectMapper();

    private GoalEvaluator evaluator;
    private AgentGoalEntity goal;

    @BeforeEach
    void setUp() {
        evaluator = new GoalEvaluator(llm, mapper, new AgentCoreProperties());
        goal = new AgentGoalEntity();
        goal.setGoalId("g_1");
        goal.setObjective("汇总本周会议页");
        goal.setCriteriaJson(GoalCriteria.DEFAULT_JSON);
    }

    @Test
    void completedRunPassesWithoutCallingTheJudge() {
        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, completedRun());

        assertTrue(verdict.isPassed());
        verify(llm, never()).infer(any(LlmInferRequest.class));
    }

    @Test
    void failedRunFailsBeforeTheJudgeIsConsulted() {
        goal.setCriteriaJson("[{\"type\":\"text\",\"rubric\":\"列出三条结论\"}]");
        AgentRun run = completedRun();
        run.setStatus(RunStatus.FAILED.name());

        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, run);

        assertFalse(verdict.isPassed());
        verify(llm, never()).infer(any(LlmInferRequest.class));
    }

    @Test
    void textCriterionAsksTheJudgeAndUsesItsVerdict() {
        goal.setCriteriaJson("[{\"type\":\"text\",\"rubric\":\"列出三条结论\"}]");
        when(llm.infer(any(LlmInferRequest.class))).thenReturn(result(
                "{\"pass\": true, \"reason\": \"三条结论都有来源\"}"));

        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, completedRun());

        assertTrue(verdict.isPassed());
        assertTrue(verdict.getVerdictJson().contains("\"passed\":true"));
        verify(llm).infer(any(LlmInferRequest.class));
    }

    @Test
    void judgeRejectionFailsTheGoalAndKeepsTheReason() {
        goal.setCriteriaJson("[{\"type\":\"text\",\"rubric\":\"列出三条结论\"}]");
        when(llm.infer(any(LlmInferRequest.class))).thenReturn(result(
                "```json\n{\"pass\": false, \"reason\": \"只有一条结论\"}\n```"));

        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, completedRun());

        assertFalse(verdict.isPassed());
        assertTrue(verdict.getReason().contains("只有一条结论"));
    }

    @Test
    void unparseableJudgeOutputFailsClosed() {
        goal.setCriteriaJson("[{\"type\":\"text\",\"rubric\":\"列出三条结论\"}]");
        when(llm.infer(any(LlmInferRequest.class))).thenReturn(result("我觉得挺好的"));

        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, completedRun());

        assertFalse(verdict.isPassed());
        assertTrue(verdict.getReason().contains("JSON"));
    }

    @Test
    void judgeExceptionFailsClosed() {
        goal.setCriteriaJson("[{\"type\":\"text\",\"rubric\":\"列出三条结论\"}]");
        when(llm.infer(any(LlmInferRequest.class))).thenThrow(new IllegalStateException("busy"));

        GoalEvaluator.Verdict verdict = evaluator.evaluate(goal, completedRun());

        assertFalse(verdict.isPassed());
        assertTrue(verdict.getReason().contains("验收调用失败"));
    }

    private AgentRun completedRun() {
        AgentRun run = AgentRun.create("r_1", "c_1", 2L, 1L, "m", "execute", NOW);
        run.setStatus(RunStatus.COMPLETED.name());
        run.setAssistantText("结论一、结论二、结论三（附来源）");
        return run;
    }

    private LlmResult result(String text) {
        LlmResult result = new LlmResult();
        result.setText(text);
        return result;
    }
}