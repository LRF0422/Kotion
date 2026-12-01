package com.knowledge.agent.core.goal;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.knowledge.agent.api.dto.ChatMessage;
import com.knowledge.agent.core.config.AgentCoreProperties;
import com.knowledge.agent.core.entity.AgentGoalEntity;
import com.knowledge.agent.core.llm.LlmGateway;
import com.knowledge.agent.core.llm.LlmInferRequest;
import com.knowledge.agent.core.llm.LlmResult;
import com.knowledge.agent.core.run.AgentRun;
import com.knowledge.agent.core.run.RunStatus;
import lombok.extern.slf4j.Slf4j;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Decides whether one terminal run satisfied its goal.
 *
 * <p>Deterministic criteria are checked first; only a {@code text} criterion
 * costs a model call. A failed/aborted run never reaches the judge — there is
 * nothing to judge.
 */
@Slf4j
@Component
public class GoalEvaluator {

    private static final int MAX_ANSWER_CHARS = 12000;

    private final LlmGateway llmGateway;
    private final ObjectMapper objectMapper;
    private final AgentCoreProperties properties;

    public GoalEvaluator(LlmGateway llmGateway, ObjectMapper objectMapper,
                         AgentCoreProperties properties) {
        this.llmGateway = llmGateway;
        this.objectMapper = objectMapper;
        this.properties = properties;
    }

    public Verdict evaluate(AgentGoalEntity goal, AgentRun run) {
        if (run == null) {
            return Verdict.fail("[]", "run 不存在，无法验收");
        }
        List<GoalCriteria.Criterion> criteria = GoalCriteria.parse(goal.getCriteriaJson());
        if (criteria.isEmpty()) {
            GoalCriteria.Criterion fallback = new GoalCriteria.Criterion();
            fallback.setType(GoalCriteria.TYPE_RUN_COMPLETED);
            criteria = Collections.singletonList(fallback);
        }
        boolean completed = run.statusEnum() == RunStatus.COMPLETED;
        List<Map<String, Object>> verdicts = new ArrayList<>();
        boolean allPassed = true;
        String firstFailure = null;

        for (GoalCriteria.Criterion criterion : criteria) {
            boolean passed;
            String reason;
            if (GoalCriteria.TYPE_RUN_COMPLETED.equals(criterion.getType())) {
                passed = completed;
                reason = completed ? "run 正常完成" : "run 未正常完成：" + run.getStatus()
                        + (run.getErrorCode() == null ? "" : " / " + run.getErrorCode());
            } else if (GoalCriteria.TYPE_TEXT.equals(criterion.getType())) {
                if (!completed) {
                    passed = false;
                    reason = "run 未正常完成，跳过文本验收";
                } else {
                    Judge judge = judge(goal, run, criterion.getRubric());
                    passed = judge.passed;
                    reason = judge.reason;
                }
            } else {
                passed = false;
                reason = "不支持的判据类型：" + criterion.getType();
            }
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("type", criterion.getType());
            row.put("passed", passed);
            row.put("reason", reason);
            verdicts.add(row);
            if (!passed) {
                allPassed = false;
                if (firstFailure == null) {
                    firstFailure = reason;
                }
            }
        }
        return new Verdict(allPassed, writeJson(verdicts),
                allPassed ? "目标已达成" : firstFailure);
    }

    private Judge judge(AgentGoalEntity goal, AgentRun run, String rubric) {
        String answer = run.getAssistantText();
        if (answer == null || answer.trim().isEmpty()) {
            return Judge.fail("run 没有可验收的文本输出");
        }
        if (answer.length() > MAX_ANSWER_CHARS) {
            answer = answer.substring(0, MAX_ANSWER_CHARS) + "\n…（已截断）";
        }
        String model = properties.getGoal().getJudgeModel();
        if (model == null || model.trim().isEmpty()) {
            model = goal.getModel();
        }
        String prompt = "你是严格的任务验收员。只判断，不重写。\n\n"
                + "【目标】\n" + trim(goal.getObjective(), 2000) + "\n\n"
                + "【验收标准】\n" + trim(rubric, 1000) + "\n\n"
                + "【执行结果】\n" + answer + "\n\n"
                + "只输出一行 JSON：{\"pass\": true|false, \"reason\": \"一句话理由\"}。"
                + "没有满足标准就判 false，不要因为语气或篇幅给分。";
        try {
            LlmInferRequest request = LlmInferRequest.builder()
                    .model(model)
                    .messages(Collections.singletonList(
                            ChatMessage.builder().role("user").content(prompt).build()))
                    .toolsJson(null)
                    .toolChoice("none")
                    .temperature(0.0)
                    .maxTokens(Math.max(64, properties.getGoal().getJudgeMaxTokens()))
                    .build();
            LlmResult result = llmGateway.infer(request);
            if (result == null) {
                return Judge.fail("验收模型没有返回结果");
            }
            return parseJudge(result.getText());
        } catch (Exception e) {
            log.warn("goal judge failed: {}", e.toString());
            return Judge.fail("验收调用失败：" + e.getMessage());
        }
    }

    private Judge parseJudge(String raw) {
        String value = raw == null ? "" : raw.trim();
        int start = value.indexOf('{');
        int end = value.lastIndexOf('}');
        if (start < 0 || end <= start) {
            return Judge.fail("验收模型未返回 JSON");
        }
        try {
            JsonNode node = objectMapper.readTree(value.substring(start, end + 1));
            JsonNode passNode = node.get("pass");
            JsonNode reasonNode = node.get("reason");
            boolean passed = passNode != null && passNode.asBoolean(false);
            String reason = reasonNode == null || reasonNode.isNull()
                    ? (passed ? "验收通过" : "验收未通过") : reasonNode.asText();
            return new Judge(passed, reason);
        } catch (Exception e) {
            return Judge.fail("验收 JSON 解析失败");
        }
    }

    private String writeJson(List<Map<String, Object>> verdicts) {
        try {
            return objectMapper.writeValueAsString(verdicts);
        } catch (Exception e) {
            return "[]";
        }
    }

    private static String trim(String value, int max) {
        if (value == null) {
            return "";
        }
        return value.length() <= max ? value : value.substring(0, max) + "…";
    }

    private static final class Judge {
        private final boolean passed;
        private final String reason;

        private Judge(boolean passed, String reason) {
            this.passed = passed;
            this.reason = reason;
        }

        private static Judge fail(String reason) {
            return new Judge(false, reason);
        }
    }

    /** Evaluation result for one run. */
    public static final class Verdict {
        private final boolean passed;
        private final String verdictJson;
        private final String reason;

        public Verdict(boolean passed, String verdictJson, String reason) {
            this.passed = passed;
            this.verdictJson = verdictJson;
            this.reason = reason;
        }

        public static Verdict fail(String verdictJson, String reason) {
            return new Verdict(false, verdictJson, reason);
        }

        public boolean isPassed() {
            return passed;
        }

        public String getVerdictJson() {
            return verdictJson;
        }

        public String getReason() {
            return reason;
        }
    }
}