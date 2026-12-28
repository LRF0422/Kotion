/**
 * Checks for the local durable-goal store/scheduler: cron arithmetic,
 * creation validation, once/manual/interval/cron schedules, dispatch,
 * run_completed and text criteria, retries, pause/resume, cancel, and immediate
 * terminal settlement.
 *
 * Run with: `pnpm --filter @kn/core check:agent-goals`
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { LocalAgentGoals, type LocalGoalRunner } from "./local-agent-goals";
import { nextCronOccurrence, parseCronExpression } from "./cron-schedule";
import type { AgentLlmClient, LlmStreamRequest, RunView, StorageService } from "@kn/common";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1;
        console.log("  ok   " + name);
    } else {
        fail += 1;
        console.log("  FAIL " + name + (actual === undefined ? "" : "  -> " + JSON.stringify(actual)));
    }
}

class MemoryStorage {
    readonly entries = new Map<string, unknown>();
    async get(namespace: string, key: string) {
        const value = this.entries.get(`${namespace}/${key}`);
        return value === undefined ? null : { value };
    }
    async set(namespace: string, key: string, value: unknown) {
        this.entries.set(`${namespace}/${key}`, value);
        return { value };
    }
    async delete(namespace: string, key: string) {
        return this.entries.delete(`${namespace}/${key}`);
    }
    async list(options: { namespace: string; prefix?: string; limit?: number; cursor?: string | null }) {
        const prefix = `${options.namespace}/${options.prefix ?? ""}`;
        const keys = [...this.entries.keys()].filter((key) => key.startsWith(prefix)).sort();
        const limit = options.limit ?? 500;
        const start = options.cursor ? Number(options.cursor) : 0;
        const page = keys.slice(start, start + limit);
        return {
            entries: page.map((key) => ({
                key: key.slice(options.namespace.length + 1),
                value: this.entries.get(key),
            })),
            cursor: start + limit < keys.length ? String(start + limit) : null,
        };
    }
}

const nowBase = 1_700_000_000_000;
let now = nowBase;
let sequence = 0;
const runViews = new Map<string, RunView>();
const starts: Array<{ prompt: string; conversationId: string; attempt: number; title: string }> = [];
const cancelled: string[] = [];
const runner: LocalGoalRunner = {
    async start(input) {
        const runId = `run-${++sequence}`;
        starts.push({
            prompt: input.prompt,
            conversationId: input.conversationId,
            attempt: input.attempt,
            title: input.title,
        });
        runViews.set(runId, {
            runId,
            conversationId: input.conversationId,
            mode: "execute",
            status: "RUNNING",
            lastSeq: 0,
            replayThroughSeq: 0,
            promptTokens: 10,
            completionTokens: 5,
            cachedPromptTokens: 0,
            pendingTools: [],
            createTime: now,
            updateTime: now,
        });
        return { runId, conversationId: input.conversationId };
    },
    async resolve(runId) {
        return runViews.get(runId) ?? null;
    },
    async cancel(runId) {
        cancelled.push(runId);
        const view = runViews.get(runId);
        if (view) view.status = "CANCELLED";
    },
};

let judgePass = true;
let judgeCalls = 0;
const judgeRequests: LlmStreamRequest[] = [];
const llm: AgentLlmClient = {
    async *stream(request) {
        judgeCalls += 1;
        judgeRequests.push(request);
        yield { type: "start", requestId: "judge", model: "fake" };
        yield {
            type: "text.delta",
            content: JSON.stringify({ pass: judgePass, reason: judgePass ? "满足标准" : "未满足标准" }),
        };
        yield { type: "finish", reason: "stop" };
    },
};

function finishRun(runId: string, status: RunView["status"], assistantText = ""): void {
    const view = runViews.get(runId);
    if (!view) throw new Error("missing run " + runId);
    view.status = status;
    if (assistantText) view.assistantText = assistantText;
    view.updateTime = now;
}

function makeGoals(
    storage: MemoryStorage,
    options: {
        llm?: AgentLlmClient;
        onChanged?: () => void;
        clock?: () => number;
        runner?: LocalGoalRunner;
        maxActive?: number;
    } = {},
): LocalAgentGoals {
    return new LocalAgentGoals(storage as unknown as StorageService, options.runner ?? runner, {
        now: options.clock ?? (() => now),
        initialDelayMs: 0,
        retryBackoffMs: 1_000,
        busyRetryMs: 1_000,
        ...(options.llm ? { llm: options.llm } : {}),
        ...(options.onChanged ? { onChanged: options.onChanged } : {}),
        ...(options.maxActive === undefined ? {} : { maxActive: options.maxActive }),
    });
}

function nextCronInTimezone(expression: string, after: number, timezone: string): number {
    const cronModule = join(__dirname, "cron-schedule.js");
    const script = [
        "const { nextCronOccurrence } = require(process.argv[1]);",
        "const after = Number(process.argv[2]);",
        "const next = nextCronOccurrence(process.argv[3], after);",
        "process.stdout.write(String(next));",
    ].join("\n");
    const output = execFileSync(process.execPath, ["-e", script, cronModule, String(after), expression], {
        env: { ...process.env, TZ: timezone },
        encoding: "utf8",
    });
    return Number(output);
}

function eventStatuses(storage: MemoryStorage): string[] {
    return [...storage.entries.entries()]
        .filter(([key]) => key.includes("/goal-event/"))
        .map(([, value]) => (value as { status?: string }).status ?? "");
}

async function main(): Promise<void> {
    const cronBase = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const nextFiveMinutes = new Date(nextCronOccurrence("*/5 * * * *", cronBase));
    check(
        "5-field cron advances to the next matching minute",
        nextFiveMinutes.getHours() === 10 && nextFiveMinutes.getMinutes() === 5
            && nextFiveMinutes.getSeconds() === 0,
        nextFiveMinutes.toString(),
    );
    const MondayBase = new Date(2026, 0, 1, 10, 0, 0);
    const expectedMonday = new Date(2026, 0, 1, 9, 0, 0);
    while (expectedMonday.getDay() !== 1) expectedMonday.setDate(expectedMonday.getDate() + 1);
    const nextMonday = new Date(nextCronOccurrence("0 0 9 ? * MON", MondayBase.getTime()));
    check(
        "6-field Spring cron supports ? and weekday names",
        nextMonday.getTime() === expectedMonday.getTime() && nextMonday.getDay() === 1
            && nextMonday.getHours() === 9,
        { nextMonday: nextMonday.toString(), expected: expectedMonday.toString() },
    );
    let invalidCron = false;
    try {
        nextCronOccurrence("not a cron", MondayBase.getTime());
    } catch {
        invalidCron = true;
    }
    check("an invalid cron expression is rejected", invalidCron);

    // DST fall-back: 2026-11-01 02:00 America/New_York repeats 01:00-01:59.
    // 06:30Z is the second 01:30 (EST); the next */5 occurrence is 06:35Z,
    // not the already-elapsed 05:35Z (01:35 EDT).
    const fallBackAfter = Date.parse("2026-11-01T06:30:00Z");
    const fallBackNext = nextCronInTimezone("*/5 * * * *", fallBackAfter, "America/New_York");
    check(
        "cron advances strictly past DST fall-back instead of returning the earlier repeated time",
        fallBackNext > fallBackAfter && fallBackNext === Date.parse("2026-11-01T06:35:00Z"),
        { fallBackAfter, fallBackNext, next: new Date(fallBackNext).toString() },
    );
    const dstMinuteAfter = Date.parse("2026-11-01T06:00:00Z"); // second 01:00 (EST)
    const dstMinuteNext = nextCronInTimezone("30 1 * * *", dstMinuteAfter, "America/New_York");
    check(
        "a cron minute jump does not resolve to the earlier repeated local time",
        dstMinuteNext === Date.parse("2026-11-01T06:30:00Z"),
        { dstMinuteAfter, dstMinuteNext, next: new Date(dstMinuteNext).toString() },
    );
    const allDaysRange = parseCronExpression("0 0 9 ? * 1-7").daysOfWeek;
    const sundayThroughSunday = parseCronExpression("0 0 9 ? * 0-7").daysOfWeek;
    const fridayThroughSunday = parseCronExpression("0 0 9 ? * 5-7").daysOfWeek;
    const namedThroughSunday = parseCronExpression("0 0 9 ? * MON-SUN").daysOfWeek;
    check(
        "day-of-week ranges normalize 7 to Sunday without rejecting or narrowing",
        allDaysRange.join(",") === "0,1,2,3,4,5,6"
            && sundayThroughSunday.join(",") === "0,1,2,3,4,5,6"
            && fridayThroughSunday.join(",") === "0,5,6"
            && namedThroughSunday.join(",") === "0,1,2,3,4,5,6",
        { allDaysRange, sundayThroughSunday, fridayThroughSunday, namedThroughSunday },
    );
    const mondayToSundayNext = new Date(
        nextCronOccurrence("0 0 9 ? * MON-SUN", new Date(2026, 0, 5, 10, 0, 0).getTime()),
    );
    check(
        "MON-SUN schedules the next day instead of only Sunday",
        mondayToSundayNext.getDate() === 6 && mondayToSundayNext.getHours() === 9,
        mondayToSundayNext.toString(),
    );

    const storage = new MemoryStorage();
    const goals = makeGoals(storage, { llm });

    const manual = await goals.createGoal({ objective: "手工目标", scheduleKind: "manual" });
    check(
        "manual goals are active without a next run",
        manual.status === "active" && manual.nextRunAt === undefined
            && manual.scheduleKind === "manual" && manual.host === "client",
        manual,
    );
    const manualTick = await goals.tick();
    check("manual goals are not auto-dispatched", manualTick.dispatched === 0, manualTick);

    const manualRun = await goals.runGoalNow(manual.goalId);
    check(
        "run now starts a run and records its prompt",
        manualRun.status === "running" && starts.length === 1
            && Boolean(manualRun.lastRunId) && starts[0].prompt.includes("手工目标"),
        { manualRun, starts },
    );
    finishRun(manualRun.lastRunId!, "COMPLETED", "完成");
    const manualSettled = await goals.tick();
    const manualDone = await goals.getGoal(manual.goalId);
    check(
        "a completed attempt satisfies the default run_completed criterion",
        manualSettled.settled === 1 && manualDone.goal.status === "done"
            && manualDone.runs[0].status === "done",
        { manualSettled, manualDone },
    );

    const once = await goals.createGoal({ objective: "一次性目标", scheduleKind: "once" });
    const onceTick = await goals.tick();
    check(
        "a due once goal is dispatched immediately",
        onceTick.dispatched === 1 && onceTick.startedRuns.length === 1,
        onceTick,
    );
    const onceRunning = await goals.getGoal(once.goalId);
    check(
        "the goal is running and the attempt row exists",
        onceRunning.goal.status === "running" && onceRunning.runs.length === 1
            && onceRunning.goal.attempt === 1,
        onceRunning,
    );

    const failing = await goals.createGoal({
        objective: "会失败的目标",
        scheduleKind: "once",
        maxAttempts: 2,
    });
    await goals.tick();
    const failingFirst = await goals.getGoal(failing.goalId);
    finishRun(failingFirst.goal.lastRunId!, "FAILED");
    await goals.tick();
    const afterFirstFailure = await goals.getGoal(failing.goalId);
    check(
        "a failed attempt retries with backoff",
        afterFirstFailure.goal.status === "active" && afterFirstFailure.goal.attempt === 1
            && Number(afterFirstFailure.goal.nextRunAt ?? 0) > now,
        afterFirstFailure.goal,
    );
    now += 2_000;
    await goals.tick();
    const failingSecond = await goals.getGoal(failing.goalId);
    finishRun(failingSecond.goal.lastRunId!, "FAILED");
    await goals.tick();
    const afterSecondFailure = await goals.getGoal(failing.goalId);
    check(
        "the goal blocks after max attempts are exhausted",
        afterSecondFailure.goal.status === "blocked" && afterSecondFailure.goal.attempt === 2
            && Boolean(afterSecondFailure.goal.lastError?.includes("尝试次数已用尽")),
        afterSecondFailure.goal,
    );

    const textGoal = await goals.createGoal({
        objective: "文本验收目标",
        scheduleKind: "once",
        criteriaJson: JSON.stringify([{ type: "text", rubric: "列出 3 条结论" }]),
        maxAttempts: 1,
    });
    await goals.tick();
    const textRun = await goals.getGoal(textGoal.goalId);
    finishRun(textRun.goal.lastRunId!, "COMPLETED", "三条结论在这里");
    await goals.tick();
    const textDone = await goals.getGoal(textGoal.goalId);
    check(
        "a text criterion calls the local judge and passes when the rubric is met",
        textDone.goal.status === "done" && judgeCalls === 1
            && judgeRequests[0]?.meta?.purpose === "other",
        { textDone, judgeCalls, request: judgeRequests[0] },
    );

    const failingText = await goals.createGoal({
        objective: "文本验收失败",
        scheduleKind: "once",
        criteriaJson: JSON.stringify([{ type: "text", rubric: "必须给出引用" }]),
        maxAttempts: 1,
    });
    judgePass = false;
    await goals.tick();
    const failingTextRun = await goals.getGoal(failingText.goalId);
    finishRun(failingTextRun.goal.lastRunId!, "COMPLETED", "没有引用");
    await goals.tick();
    const failingTextDone = await goals.getGoal(failingText.goalId);
    check(
        "a failed text criterion blocks a one-attempt goal",
        failingTextDone.goal.status === "blocked" && judgeCalls === 2,
        failingTextDone.goal,
    );
    judgePass = true;

    const pausable = await goals.createGoal({ objective: "可暂停目标", scheduleKind: "once" });
    await goals.pauseGoal(pausable.goalId);
    const pausedTick = await goals.tick();
    const pausedGoal = await goals.getGoal(pausable.goalId);
    check(
        "a paused goal is skipped until resumed",
        pausedTick.dispatched === 0 && pausedGoal.goal.paused === true && pausedGoal.goal.status === "active",
        { pausedTick, pausedGoal: pausedGoal.goal },
    );
    await goals.resumeGoal(pausable.goalId);
    const resumedTick = await goals.tick();
    check("resuming a due goal lets the next tick dispatch it", resumedTick.dispatched === 1, resumedTick);

    const interval = await goals.createGoal({
        objective: "间隔目标",
        scheduleKind: "interval",
        scheduleExpr: "5s",
    });
    now += 5_000;
    await goals.tick();
    const intervalRun = await goals.getGoal(interval.goalId);
    finishRun(intervalRun.goal.lastRunId!, "COMPLETED", "完成");
    await goals.tick();
    const intervalDone = await goals.getGoal(interval.goalId);
    check(
        "a successful interval goal schedules its next occurrence",
        intervalDone.goal.status === "active" && intervalDone.goal.attempt === 0
            && Number(intervalDone.goal.nextRunAt ?? 0) === now + 5_000,
        intervalDone.goal,
    );

    const cron = await goals.createGoal({
        objective: "cron 目标",
        scheduleKind: "cron",
        scheduleExpr: "0 0 9 ? * MON",
    });
    const cronCreated = await goals.getGoal(cron.goalId);
    const cronNext = new Date(Number(cronCreated.goal.nextRunAt ?? 0));
    check(
        "a cron goal schedules its next matching local time",
        cronCreated.goal.status === "active" && cronNext.getDay() === 1
            && cronNext.getHours() === 9 && cronNext.getMinutes() === 0
            && cronNext.getSeconds() === 0,
        { goal: cronCreated.goal, next: cronNext.toString() },
    );
    const cronRunning = await goals.runGoalNow(cron.goalId);
    finishRun(cronRunning.lastRunId!, "COMPLETED", "完成");
    await goals.tick();
    const cronDone = await goals.getGoal(cron.goalId);
    check(
        "a successful cron goal schedules the next occurrence",
        cronDone.goal.status === "active" && cronDone.goal.attempt === 0
            && Number(cronDone.goal.nextRunAt ?? 0) > now
            && new Date(Number(cronDone.goal.nextRunAt ?? 0)).getDay() === 1,
        cronDone.goal,
    );

    const cancellable = await goals.createGoal({ objective: "取消目标", scheduleKind: "once" });
    await goals.tick();
    const cancellableRun = await goals.getGoal(cancellable.goalId);
    const cancelledGoal = await goals.cancelGoal(cancellable.goalId);
    check(
        "cancelling a running goal cancels its run and marks the goal cancelled",
        cancelledGoal.status === "cancelled" && cancelled.includes(cancellableRun.goal.lastRunId ?? ""),
        { cancelledGoal, cancelled },
    );

    const terminal = await goals.createGoal({ objective: "立即结算目标", scheduleKind: "once" });
    await goals.tick();
    const terminalRun = await goals.getGoal(terminal.goalId);
    finishRun(terminalRun.goal.lastRunId!, "COMPLETED", "完成");
    await goals.onRunTerminal(terminalRun.goal.lastRunId!);
    const terminalDone = await goals.getGoal(terminal.goalId);
    check(
        "a terminal event settles the goal without waiting for a tick",
        terminalDone.goal.status === "done",
        terminalDone.goal,
    );

    const filterGoals = makeGoals(new MemoryStorage());
    const filterGoal = await filterGoals.createGoal({
        objective: "事件过滤目标",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
        eventFilterJson: JSON.stringify({ spaceId: "s1" }),
    });
    check(
        "event goals store trigger and filter fields without a next run",
        filterGoal.status === "active" && filterGoal.nextRunAt === undefined
            && filterGoal.eventSource === "wiki" && filterGoal.eventType === "page.updated"
            && filterGoal.eventFilterJson === JSON.stringify({ spaceId: "s1" }),
        filterGoal,
    );
    const filteredOut = await filterGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "filtered-out",
        payload: { spaceId: "s2" },
    });
    check(
        "event filters reject non-matching payloads",
        (filteredOut.matchedGoalIds ?? []).length === 0 && (filteredOut.queued ?? 0) === 0,
        filteredOut,
    );
    const filteredIn = await filterGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "filtered-in",
        payload: { spaceId: "s1" },
    });
    check(
        "matching events queue for an event goal",
        (filteredIn.matchedGoalIds ?? []).includes(filterGoal.goalId)
            && (filteredIn.queued ?? 0) === 1,
        filteredIn,
    );
    const filterTick = await filterGoals.tick();
    check("the tick dispatches a due event run", filterTick.dispatched === 1, filterTick);
    const filterRunning = await filterGoals.getGoal(filterGoal.goalId);
    finishRun(filterRunning.goal.lastRunId!, "COMPLETED", "事件处理完成");
    const filterSettled = await filterGoals.tick();
    const filterDone = await filterGoals.getGoal(filterGoal.goalId);
    check(
        "a successful event run leaves the subscription active",
        filterSettled.settled === 1 && filterDone.goal.status === "active"
            && filterDone.runs.length === 1 && filterDone.runs[0].status === "done",
        { filterSettled, filterDone },
    );

    const dedupeGoals = makeGoals(new MemoryStorage());
    const dedupeGoal = await dedupeGoals.createGoal({
        objective: "事件去重目标",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
    });
    const firstEvent = await dedupeGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "same",
        dedupeKey: "same",
        payload: { n: 1 },
    });
    const duplicateEvent = await dedupeGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "same",
        dedupeKey: "same",
        payload: { n: 2 },
    });
    check(
        "duplicate pending events coalesce instead of queueing twice",
        (firstEvent.queued ?? 0) === 1 && (duplicateEvent.coalesced ?? 0) === 1
            && (duplicateEvent.queued ?? 0) === 0,
        { firstEvent, duplicateEvent },
    );
    const dedupeTick = await dedupeGoals.tick();
    const dedupeRunning = await dedupeGoals.getGoal(dedupeGoal.goalId);
    finishRun(dedupeRunning.goal.lastRunId!, "COMPLETED", "完成");
    await dedupeGoals.tick();
    const afterDedupe = await dedupeGoals.getGoal(dedupeGoal.goalId);
    const extraDedupeTick = await dedupeGoals.tick();
    check(
        "a coalesced event only runs once",
        dedupeTick.dispatched === 1 && afterDedupe.runs.length === 1
            && extraDedupeTick.dispatched === 0,
        { dedupeTick, afterDedupe, extraDedupeTick },
    );

    const retryGoals = makeGoals(new MemoryStorage());
    const retryEventGoal = await retryGoals.createGoal({
        objective: "事件失败目标",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
        maxAttempts: 2,
    });
    await retryGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "retry",
        payload: {},
    });
    await retryGoals.tick();
    const retryFirst = await retryGoals.getGoal(retryEventGoal.goalId);
    finishRun(retryFirst.goal.lastRunId!, "FAILED");
    await retryGoals.tick();
    const retryAfterFirst = await retryGoals.getGoal(retryEventGoal.goalId);
    const noImmediateRetry = await retryGoals.tick();
    check(
        "a failed event retries after backoff while the goal stays active",
        retryAfterFirst.goal.status === "active" && retryAfterFirst.runs.length === 1
            && retryAfterFirst.runs[0].status === "failed" && noImmediateRetry.dispatched === 0,
        { retryAfterFirst, noImmediateRetry },
    );
    now += 2_000;
    await retryGoals.tick();
    const retrySecond = await retryGoals.getGoal(retryEventGoal.goalId);
    finishRun(retrySecond.goal.lastRunId!, "FAILED");
    await retryGoals.tick();
    const retryAfterSecond = await retryGoals.getGoal(retryEventGoal.goalId);
    check(
        "an event is closed after its attempts are exhausted",
        retryAfterSecond.goal.status === "active" && retryAfterSecond.runs.length === 2
            && retryAfterSecond.runs[1].status === "failed",
        retryAfterSecond,
    );

    const manualEventGoals = makeGoals(new MemoryStorage());
    const manualEventGoal = await manualEventGoals.createGoal({
        objective: "手动事件目标",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
    });
    const manualEventStarted = await manualEventGoals.runGoalNow(manualEventGoal.goalId);
    check(
        "run now seeds a manual event for an event goal",
        manualEventStarted.status === "running" && Boolean(manualEventStarted.lastRunId),
        manualEventStarted,
    );
    finishRun(manualEventStarted.lastRunId!, "COMPLETED", "完成");
    await manualEventGoals.tick();
    const manualEventDone = await manualEventGoals.getGoal(manualEventGoal.goalId);
    check(
        "the manual event run settles back to the active subscription",
        manualEventDone.goal.status === "active" && manualEventDone.runs.length === 1
            && manualEventDone.runs[0].status === "done",
        manualEventDone,
    );

    let invalidEventTrigger = false;
    try {
        await manualEventGoals.createGoal({
            objective: "无触发条件",
            scheduleKind: "event",
        });
    } catch (error) {
        invalidEventTrigger = error instanceof Error
            && error.message.includes("GOAL_EVENT_TRIGGER_INVALID");
    }
    check("event goals require a source or type", invalidEventTrigger);

    let invalidObjective = false;
    try {
        await goals.createGoal({ objective: "   " });
    } catch {
        invalidObjective = true;
    }
    let unsupportedSchedule = false;
    try {
        await goals.createGoal({
            objective: "未知调度目标",
            scheduleKind: "unknown",
        });
    } catch (error) {
        unsupportedSchedule = error instanceof Error && error.message.includes("GOAL_SCHEDULE_UNSUPPORTED");
    }
    let invalidCriteria = false;
    try {
        await goals.createGoal({ objective: "坏判据", criteriaJson: "[{\"type\":\"unknown\"}]" });
    } catch (error) {
        invalidCriteria = error instanceof Error && error.message.includes("GOAL_CRITERIA_UNSUPPORTED");
    }
    check(
        "creation validates objective, schedules and criteria",
        invalidObjective && unsupportedSchedule && invalidCriteria,
        { invalidObjective, unsupportedSchedule, invalidCriteria },
    );

    // Event goals must not queue or run after deadlineAt.
    let eventDeadlineClock = nowBase + 5_000_000;
    const eventDeadlineStorage = new MemoryStorage();
    const eventDeadlineGoals = makeGoals(eventDeadlineStorage, { clock: () => eventDeadlineClock });
    const expiringEventGoal = await eventDeadlineGoals.createGoal({
        objective: "到期事件目标",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
        deadlineAt: eventDeadlineClock + 1_000,
    });
    eventDeadlineClock += 2_000;
    const lateIngest = await eventDeadlineGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "late",
        payload: {},
    });
    const lateTick = await eventDeadlineGoals.tick();
    const expiringEventDetail = await eventDeadlineGoals.getGoal(expiringEventGoal.goalId);
    check(
        "an expired event goal queues nothing and is blocked by tick even with no due event",
        (lateIngest.queued ?? 0) === 0 && (lateIngest.matchedGoalIds ?? []).length === 0
            && lateTick.dispatched === 0 && expiringEventDetail.goal.status === "blocked"
            && eventStatuses(eventDeadlineStorage).length === 0,
        { lateIngest, lateTick, goal: expiringEventDetail.goal },
    );
    const expiredRunNow = await eventDeadlineGoals.runGoalNow(expiringEventGoal.goalId);
    const expiredRunNowDetail = await eventDeadlineGoals.getGoal(expiringEventGoal.goalId);
    check(
        "run-now on an expired event goal blocks before creating a run",
        expiredRunNow.status === "blocked" && expiredRunNowDetail.runs.length === 0,
        { goal: expiredRunNow, detail: expiredRunNowDetail.goal, runs: expiredRunNowDetail.runs },
    );

    let queuedEventClock = nowBase + 6_000_000;
    const queuedEventStorage = new MemoryStorage();
    const queuedEventGoals = makeGoals(queuedEventStorage, { clock: () => queuedEventClock });
    const queuedExpiringGoal = await queuedEventGoals.createGoal({
        objective: "排队事件到期",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
        deadlineAt: queuedEventClock + 5_000,
    });
    const queuedBeforeDeadline = await queuedEventGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "before",
        payload: {},
    });
    queuedEventClock += 6_000;
    const queuedExpiredTick = await queuedEventGoals.tick();
    const queuedExpiredDetail = await queuedEventGoals.getGoal(queuedExpiringGoal.goalId);
    const queuedEventStatuses = eventStatuses(queuedEventStorage);
    check(
        "an expired event goal blocks before dispatch and closes its queued events",
        (queuedBeforeDeadline.queued ?? 0) === 1 && queuedExpiredTick.dispatched === 0
            && queuedExpiredDetail.goal.status === "blocked"
            && queuedExpiredDetail.runs.length === 0
            && queuedEventStatuses.length === 1 && queuedEventStatuses[0] === "failed",
        { queuedBeforeDeadline, queuedExpiredTick, goal: queuedExpiredDetail.goal, queuedEventStatuses },
    );

    // Pause/resume keeps the existing attempt and failure feedback.
    let resumeRetryClock = nowBase + 7_000_000;
    const resumeRetryGoals = makeGoals(new MemoryStorage(), { clock: () => resumeRetryClock });
    const resumeRetryGoal = await resumeRetryGoals.createGoal({
        objective: "恢复保留尝试",
        scheduleKind: "once",
        maxAttempts: 2,
    });
    await resumeRetryGoals.tick();
    const resumeRetryFirst = await resumeRetryGoals.getGoal(resumeRetryGoal.goalId);
    finishRun(resumeRetryFirst.goal.lastRunId!, "FAILED");
    await resumeRetryGoals.tick();
    const resumeRetryPending = await resumeRetryGoals.getGoal(resumeRetryGoal.goalId);
    await resumeRetryGoals.pauseGoal(resumeRetryGoal.goalId);
    resumeRetryClock += 2_000;
    const resumeRetryResumed = await resumeRetryGoals.resumeGoal(resumeRetryGoal.goalId);
    check(
        "resume keeps the attempt counter and lastError when requeuing",
        resumeRetryPending.goal.attempt === 1 && Boolean(resumeRetryPending.goal.lastError)
            && resumeRetryResumed.attempt === 1 && Boolean(resumeRetryResumed.lastError)
            && resumeRetryResumed.status === "active"
            && Number(resumeRetryResumed.nextRunAt ?? 0) === resumeRetryClock,
        { pending: resumeRetryPending.goal, resumed: resumeRetryResumed },
    );
    await resumeRetryGoals.tick();
    const resumeRetrySecond = await resumeRetryGoals.getGoal(resumeRetryGoal.goalId);
    check(
        "the resumed retry continues at the next attempt",
        resumeRetrySecond.goal.attempt === 2 && resumeRetrySecond.goal.status === "running",
        resumeRetrySecond.goal,
    );

    // maxActive is enforced atomically for concurrent creates.
    let limitClock = nowBase + 8_000_000;
    const limitGoals = makeGoals(new MemoryStorage(), {
        clock: () => limitClock,
        maxActive: 1,
    });
    const concurrentCreates = await Promise.allSettled([
        limitGoals.createGoal({ objective: "并发目标 A", scheduleKind: "manual" }),
        limitGoals.createGoal({ objective: "并发目标 B", scheduleKind: "manual" }),
    ]);
    const createdCount = concurrentCreates.filter((result) => result.status === "fulfilled").length;
    const rejectedCreate = concurrentCreates.find((result) => result.status === "rejected");
    check(
        "concurrent createGoal calls cannot overshoot maxActive",
        createdCount === 1 && Boolean(rejectedCreate)
            && String(rejectedCreate?.reason).includes("GOAL_LIMIT"),
        {
            createdCount,
            outcomes: concurrentCreates.map((result) => result.status === "rejected"
                ? String(result.reason)
                : "ok"),
        },
    );

    // tick notifies on writes that do not dispatch or settle anything.
    let deadlineNotifyClock = nowBase + 9_000_000;
    let deadlineNotifications = 0;
    const deadlineNotifyGoals = makeGoals(new MemoryStorage(), {
        clock: () => deadlineNotifyClock,
        onChanged: () => {
            deadlineNotifications += 1;
        },
    });
    const deadlineNotifyGoal = await deadlineNotifyGoals.createGoal({
        objective: "到期通知目标",
        scheduleKind: "once",
        deadlineAt: deadlineNotifyClock + 1_000,
    });
    deadlineNotifications = 0;
    deadlineNotifyClock += 2_000;
    const deadlineNotifyTick = await deadlineNotifyGoals.tick();
    const deadlineNotifyDetail = await deadlineNotifyGoals.getGoal(deadlineNotifyGoal.goalId);
    check(
        "tick notifies when a due goal is blocked by its deadline",
        deadlineNotifications === 1 && deadlineNotifyTick.dispatched === 0
            && deadlineNotifyDetail.goal.status === "blocked",
        { deadlineNotifications, tick: deadlineNotifyTick, goal: deadlineNotifyDetail.goal },
    );

    const failingRunner: LocalGoalRunner = {
        async start() {
            throw new Error("start failed");
        },
        async resolve() {
            return null;
        },
        async cancel() {
            // nothing to cancel
        },
    };
    let failedDispatchClock = nowBase + 10_000_000;
    let failedDispatchNotifications = 0;
    const failedDispatchGoals = makeGoals(new MemoryStorage(), {
        clock: () => failedDispatchClock,
        runner: failingRunner,
        onChanged: () => {
            failedDispatchNotifications += 1;
        },
    });
    const failedDispatchGoal = await failedDispatchGoals.createGoal({
        objective: "派发失败通知",
        scheduleKind: "once",
        maxAttempts: 2,
    });
    failedDispatchNotifications = 0;
    const failedDispatchTick = await failedDispatchGoals.tick();
    const failedDispatchDetail = await failedDispatchGoals.getGoal(failedDispatchGoal.goalId);
    check(
        "tick notifies when a dispatch fails and the goal backs off",
        failedDispatchNotifications === 1 && failedDispatchTick.dispatched === 0
            && failedDispatchDetail.goal.status === "active"
            && failedDispatchDetail.goal.attempt === 1
            && Boolean(failedDispatchDetail.goal.lastError),
        { failedDispatchNotifications, tick: failedDispatchTick, goal: failedDispatchDetail.goal },
    );

    let failedEventClock = nowBase + 11_000_000;
    let failedEventNotifications = 0;
    const failedEventGoals = makeGoals(new MemoryStorage(), {
        clock: () => failedEventClock,
        runner: failingRunner,
        onChanged: () => {
            failedEventNotifications += 1;
        },
    });
    const failedEventGoal = await failedEventGoals.createGoal({
        objective: "事件失败通知",
        scheduleKind: "event",
        eventSource: "wiki",
        eventType: "page.updated",
        maxAttempts: 2,
    });
    await failedEventGoals.ingestEvent({
        source: "wiki",
        type: "page.updated",
        key: "failed-event",
        payload: {},
    });
    failedEventNotifications = 0;
    const failedEventTick = await failedEventGoals.tick();
    const failedEventDetail = await failedEventGoals.getGoal(failedEventGoal.goalId);
    check(
        "tick notifies when an event dispatch fails and is scheduled for retry",
        failedEventNotifications === 1 && failedEventTick.dispatched === 0
            && failedEventDetail.goal.status === "active"
            && failedEventDetail.runs.length === 0
            && Boolean(failedEventDetail.goal.lastError),
        { failedEventNotifications, tick: failedEventTick, goal: failedEventDetail.goal },
    );

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
