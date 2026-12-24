/**
 * Checks for the local durable-goal store/scheduler: cron arithmetic,
 * creation validation, once/manual/interval/cron schedules, dispatch,
 * run_completed and text criteria, retries, pause/resume, cancel, and immediate
 * terminal settlement.
 *
 * Run with: `pnpm --filter @kn/core check:agent-goals`
 */
import { LocalAgentGoals, type LocalGoalRunner } from "./local-agent-goals";
import { nextCronOccurrence } from "./cron-schedule";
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

function makeGoals(storage: MemoryStorage, options: { llm?: AgentLlmClient } = {}): LocalAgentGoals {
    return new LocalAgentGoals(storage as unknown as StorageService, runner, {
        now: () => now,
        initialDelayMs: 0,
        retryBackoffMs: 1_000,
        busyRetryMs: 1_000,
        ...(options.llm ? { llm: options.llm } : {}),
    });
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

    let invalidObjective = false;
    try {
        await goals.createGoal({ objective: "   " });
    } catch {
        invalidObjective = true;
    }
    let unsupportedSchedule = false;
    try {
        await goals.createGoal({
            objective: "事件目标",
            scheduleKind: "event",
            eventSource: "wiki",
            eventType: "page.updated",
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

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
