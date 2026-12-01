package com.knowledge.agent.core.web;

import com.knowledge.agent.core.goal.GoalException;
import com.knowledge.agent.core.goal.GoalScheduler;
import com.knowledge.agent.core.goal.GoalService;
import com.knowledge.agent.core.goal.GoalView;
import com.knowledge.agent.core.web.dto.GoalDtos;
import com.knowledge.core.secure.utils.SecurityContextUtil;
import com.knowledge.core.tool.api.R;
import io.swagger.annotations.Api;
import io.swagger.annotations.ApiOperation;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.Map;

/**
 * Goal API — a durable objective that produces runs over time.
 *
 * <p>Everything is owner-scoped: the tenant/user come from the token, never the
 * body. Create does not start a run; the dispatcher does, so an API retry can
 * never double-execute a goal.
 */
@Api("Agent goals")
@Slf4j
@RestController
@RequestMapping("/api/agent/v1/goals")
public class GoalController {

    private final GoalService goalService;
    private final GoalScheduler scheduler;

    public GoalController(GoalService goalService, GoalScheduler scheduler) {
        this.goalService = goalService;
        this.scheduler = scheduler;
    }

    @ApiOperation("Create a durable goal (dispatcher starts it)")
    @PostMapping
    public R<GoalView> create(@RequestBody GoalDtos.CreateRequest request) {
        try {
            GoalService.CreateCommand cmd = new GoalService.CreateCommand();
            cmd.setConversationId(request.getConversationId());
            cmd.setTitle(request.getTitle());
            cmd.setObjective(request.getObjective());
            cmd.setCriteriaJson(request.getCriteriaJson());
            cmd.setHost(request.getHost());
            cmd.setScheduleKind(request.getScheduleKind());
            cmd.setScheduleExpr(request.getScheduleExpr());
            cmd.setEventSource(request.getEventSource());
            cmd.setEventType(request.getEventType());
            cmd.setEventFilterJson(request.getEventFilterJson());
            cmd.setNextRunAt(request.getNextRunAt());
            cmd.setDeadlineAt(request.getDeadlineAt());
            cmd.setMaxAttempts(request.getMaxAttempts());
            cmd.setMaxSteps(request.getMaxSteps());
            cmd.setModel(request.getModel());
            return R.data(goalService.create(userId(), tenantId(), cmd));
        } catch (GoalException e) {
            return fail(e);
        } catch (Exception e) {
            log.error("goal create failed", e);
            return R.fail("创建目标失败：" + e.getMessage());
        }
    }

    @ApiOperation("List the caller's goals")
    @GetMapping
    public R<List<GoalView>> list(@RequestParam(required = false) String status,
                                  @RequestParam(defaultValue = "50") int limit) {
        try {
            return R.data(goalService.list(userId(), tenantId(), status, limit));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Goal detail with its run history")
    @GetMapping("/{goalId}")
    public R<GoalDtos.Detail> get(@PathVariable String goalId) {
        try {
            GoalView goal = GoalView.of(goalService.requireOwned(tenantId(), userId(), goalId));
            return R.data(new GoalDtos.Detail(goal, goalService.runs(goalId, 20)));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Ingest an event; matching event goals enqueue a run")
    @PostMapping("/events")
    public R<GoalDtos.EventIngest> ingest(@RequestBody GoalDtos.EventRequest request) {
        try {
            GoalService.EventCommand cmd = new GoalService.EventCommand();
            cmd.setSource(request.getSource());
            cmd.setType(request.getType());
            cmd.setKey(request.getKey());
            cmd.setPayload(request.getPayload());
            cmd.setGoalId(request.getGoalId());
            cmd.setDedupeKey(request.getDedupeKey());
            GoalService.EventResult result = goalService.publishEvent(tenantId(), userId(), cmd);
            GoalDtos.EventIngest out = new GoalDtos.EventIngest();
            out.setMatchedGoalIds(result.getMatchedGoalIds());
            out.setQueued(result.getQueued());
            out.setCoalesced(result.getCoalesced());
            out.setIgnored(result.getIgnored());
            out.setBacklog(result.getBacklog());
            return R.data(out);
        } catch (GoalException e) {
            return fail(e);
        } catch (Exception e) {
            log.error("goal event ingest failed", e);
            return R.fail("接收事件失败：" + e.getMessage());
        }
    }

    @ApiOperation("Recent events of a goal")
    @GetMapping("/{goalId}/events")
    public R<List<GoalView.EventView>> events(@PathVariable String goalId,
                                              @RequestParam(defaultValue = "50") int limit) {
        try {
            return R.data(goalService.events(tenantId(), userId(), goalId, limit));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Client-driven goal tick: dispatch due goals and settle finished runs")
    @PostMapping("/tick")
    public R<Map<String, Object>> tick() {
        return R.data(scheduler.tick(tenantId(), userId(), System.currentTimeMillis()));
    }

    @ApiOperation("Run a goal now (or retry a blocked one)")
    @PostMapping("/{goalId}/run")
    public R<GoalView> runNow(@PathVariable String goalId) {
        try {
            return R.data(goalService.runNow(tenantId(), userId(), goalId));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Pause a goal (the in-flight run is not cancelled)")
    @PostMapping("/{goalId}/pause")
    public R<GoalView> pause(@PathVariable String goalId) {
        try {
            return R.data(goalService.pause(tenantId(), userId(), goalId));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Resume a paused goal")
    @PostMapping("/{goalId}/resume")
    public R<GoalView> resume(@PathVariable String goalId) {
        try {
            return R.data(goalService.resume(tenantId(), userId(), goalId));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    @ApiOperation("Cancel a goal and its in-flight run")
    @PostMapping("/{goalId}/cancel")
    public R<GoalView> cancel(@PathVariable String goalId) {
        try {
            return R.data(goalService.cancel(tenantId(), userId(), goalId));
        } catch (GoalException e) {
            return fail(e);
        }
    }

    private R fail(GoalException e) {
        int code = "GOAL_NOT_FOUND".equals(e.getCode()) ? 404
                : "GOAL_BUSY".equals(e.getCode()) || "GOAL_STATE_CHANGED".equals(e.getCode())
                || "GOAL_EVENT_BACKLOG".equals(e.getCode()) ? 409
                : 400;
        return R.fail(code, e.getMessage());
    }

    private Long userId() {
        return SecurityContextUtil.getUserId();
    }

    private Long tenantId() {
        try {
            String tenantId = SecurityContextUtil.getTenantId();
            return (tenantId == null || tenantId.trim().isEmpty()) ? null : Long.parseLong(tenantId.trim());
        } catch (Exception e) {
            return null;
        }
    }
}