import {
    AGENT_GOALS_CHANGED_EVENT,
    createConfiguredAgentClient,
    useTranslation,
} from "@kn/common";
import type {
    AgentGoalCreateInput,
    AgentGoalDetail,
    AgentGoalRunView,
    AgentGoalView,
    AgentTeamConnectorView,
    AgentTeamView,
} from "@kn/common";
import {
    ChevronDown,
    ChevronRight,
    Pause,
    Play,
    Plus,
    RefreshCw,
    Square,
    Users,
    Workflow,
} from "@kn/icon";
import {
    Badge,
    Button,
    Empty,
    Input,
    Label,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    Textarea,
    cn,
    useResponsive,
} from "@kn/ui";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SettingsPanel, SettingsSection } from "./primitives";

/**
 * Agent 自动化（持久目标 + 常驻团队）。
 *
 * 本地优先：目标由 `LocalAgentGoals`（`app.goal`）、团队由 `LocalAgentTeams`（`app.team`）
 * 存储并由客户端 tick 驱动。面板只在用户操作时读写本地状态；有目标正在运行时短暂轮询其状态。
 */

type TabKey = "goals" | "team";

type GoalAction = "run" | "pause" | "resume" | "cancel";
type TeamAction = "ensure" | "refresh" | "tick" | "pause" | "resume";

/** 目标已结束：服务端拒绝 run/cancel，只允许查看。 */
const GOAL_TERMINAL = new Set(["done", "failed", "cancelled"]);
/** 目标正在链路中：此时 run 会被服务端以 GOAL_BUSY 拒绝。 */
const GOAL_ACTIVE = new Set(["dispatching", "running", "settling"]);

const parseCriteria = (
    goal: AgentGoalView,
): Array<{ type: string; rubric?: string }> => {
    const raw = goal.criteriaJson ?? "";
    if (raw.trim()) {
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (Array.isArray(parsed)) {
                const rows = parsed
                    .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
                    .map((item) => ({
                        type: typeof item.type === "string" ? item.type : "",
                        ...(typeof item.rubric === "string" && item.rubric.trim()
                            ? { rubric: item.rubric.trim() }
                            : {}),
                    }))
                    .filter((item) => item.type);
                if (rows.length > 0) return rows;
            }
        } catch {
            // Fall through to the projected type list.
        }
    }
    return (Array.isArray(goal.criteria) ? goal.criteria : []).map((type) => ({ type }));
};

const formatTime = (value: number | string | null | undefined): string => {
    if (value == null || value === "") return "—";
    const epoch = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(epoch) || epoch <= 0) return "—";
    const date = new Date(epoch);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
};

/** 后端错误通常是随手可展示的中文业务文案；未知错误退回兜底文案。 */
const errorText = (error: unknown, fallback: string): string => {
    if (error instanceof Error && error.message.trim()) return error.message;
    if (typeof error === "string" && error.trim()) return error;
    return fallback;
};

/** tick 返回 `Map<String,Object>`，宽进：只挑数字字段，读不到就当没有。 */
const readTickCount = (
    result: unknown,
    key: "dispatched" | "settled" | "woken",
): number | null => {
    if (!result || typeof result !== "object") return null;
    const value = (result as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return null;
};

const goalStatusVariant = (
    status: string | null | undefined,
): "default" | "secondary" | "destructive" | "outline" => {
    if (status === "failed" || status === "blocked") return "destructive";
    if (status === "done" || status === "cancelled") return "outline";
    if (status === "running" || status === "dispatching" || status === "settling") return "default";
    return "secondary";
};

const ErrorBar: React.FC<{ message: string; onDismiss?: () => void }> = ({
    message,
    onDismiss,
}) => {
    const { t } = useTranslation();
    return (
        <div className="flex items-start justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2">
            <p className="min-w-0 flex-1 break-words text-xs leading-relaxed text-destructive">
                {message}
            </p>
            {onDismiss && (
                <Button
                    variant="ghost"
                    size="sm"
                    className="h-9 shrink-0 px-2 text-xs text-destructive"
                    onClick={onDismiss}
                >
                    {t("settings.automation.dismiss", "关闭")}
                </Button>
            )}
        </div>
    );
};

const DetailField: React.FC<{
    label: string;
    value: React.ReactNode;
    mono?: boolean;
}> = ({ label, value, mono }) => (
    <div className="min-w-0">
        <div className="text-muted-foreground">{label}</div>
        <div className={cn("mt-0.5 break-words", mono && "font-mono text-[11px]")}>{value}</div>
    </div>
);

const Stat: React.FC<{ label: string; value: React.ReactNode }> = ({ label, value }) => (
    <div className="rounded-lg border border-border/60 px-3 py-2">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="mt-0.5 text-sm font-medium">{value}</div>
    </div>
);

export const AgentAutomation: React.FC = () => {
    const { t } = useTranslation();
    const { isMobile } = useResponsive();
    // 必须走配置工厂：只有 HostedAgentClient 才能执行本地目标/团队 run。
    const client = useMemo(() => createConfiguredAgentClient(), []);

    const [tab, setTab] = useState<TabKey>("goals");

    const [goals, setGoals] = useState<AgentGoalView[]>([]);
    const [goalsLoading, setGoalsLoading] = useState(true);
    const [goalsError, setGoalsError] = useState("");
    const [showCreate, setShowCreate] = useState(false);
    const [newGoalTitle, setNewGoalTitle] = useState("");
    const [newGoalObjective, setNewGoalObjective] = useState("");
    const [newGoalCriteria, setNewGoalCriteria] = useState("");
    const [newGoalSchedule, setNewGoalSchedule] = useState<
        "once" | "manual" | "interval" | "cron" | "event"
    >("once");
    const [newGoalInterval, setNewGoalInterval] = useState("1h");
    const [newGoalCron, setNewGoalCron] = useState("0 9 * * *");
    const [newGoalEventSource, setNewGoalEventSource] = useState("wiki");
    const [newGoalEventType, setNewGoalEventType] = useState("page.updated");
    const [newGoalEventFilter, setNewGoalEventFilter] = useState("");
    const [newGoalAttempts, setNewGoalAttempts] = useState("3");
    const [createBusy, setCreateBusy] = useState(false);
    const [createError, setCreateError] = useState("");
    const [goalBusy, setGoalBusy] = useState<{ goalId: string; action: GoalAction } | null>(
        null,
    );
    const [ticking, setTicking] = useState(false);
    const [tickNote, setTickNote] = useState("");
    const goalsSeq = useRef(0);

    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [detail, setDetail] = useState<AgentGoalDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [detailError, setDetailError] = useState("");
    const detailSeq = useRef(0);

    const [team, setTeam] = useState<AgentTeamView | null>(null);
    const [teamBusy, setTeamBusy] = useState<TeamAction | null>(null);
    const [teamError, setTeamError] = useState("");
    const [teamNote, setTeamNote] = useState("");
    const [connectors, setConnectors] = useState<AgentTeamConnectorView[]>([]);
    const [connectorError, setConnectorError] = useState("");

    const goalStatusLabel = (status: string | null | undefined): string => {
        switch (status) {
            case "active":
                return t("settings.automation.goalStatus.active", "待执行");
            case "dispatching":
                return t("settings.automation.goalStatus.dispatching", "派发中");
            case "running":
                return t("settings.automation.goalStatus.running", "执行中");
            case "settling":
                return t("settings.automation.goalStatus.settling", "结算中");
            case "blocked":
                return t("settings.automation.goalStatus.blocked", "受阻");
            case "done":
                return t("settings.automation.goalStatus.done", "已完成");
            case "failed":
                return t("settings.automation.goalStatus.failed", "已失败");
            case "cancelled":
                return t("settings.automation.goalStatus.cancelled", "已取消");
            default:
                return status || t("settings.automation.goalStatus.unknown", "未知");
        }
    };

    const teamStatusLabel = (status: string | null | undefined): string => {
        switch (status) {
            case "active":
                return t("settings.automation.teamStatus.active", "运行中");
            case "dispatching":
                return t("settings.automation.teamStatus.dispatching", "派发中");
            case "archived":
                return t("settings.automation.teamStatus.archived", "已归档");
            default:
                return status || t("settings.automation.teamStatus.unknown", "未知");
        }
    };

    const memberStatusLabel = (status: string | null | undefined): string => {
        if (status === "active") return t("settings.automation.memberStatus.active", "就绪");
        return status || "—";
    };

    const scheduleLabel = (goal: AgentGoalView): string => {
        const kind = goal.scheduleKind;
        if (!kind) return "—";
        const kindLabel =
            kind === "once"
                ? t("settings.automation.schedule.once", "单次")
                : kind === "interval"
                  ? t("settings.automation.schedule.interval", "间隔")
                  : kind === "manual"
                    ? t("settings.automation.schedule.manual", "手动")
                    : kind === "cron"
                      ? t("settings.automation.schedule.cron", "定时")
                      : kind === "event"
                        ? t("settings.automation.schedule.event", "事件")
                        : kind;
        return goal.scheduleExpr ? `${kindLabel} · ${goal.scheduleExpr}` : kindLabel;
    };

    const loadGoals = useCallback(async () => {
        if (!client) {
            setGoalsLoading(false);
            return;
        }
        const seq = ++goalsSeq.current;
        setGoalsLoading(true);
        setGoalsError("");
        try {
            const rows = await client.listGoals(undefined, 50);
            if (seq !== goalsSeq.current) return;
            setGoals(Array.isArray(rows) ? rows : []);
        } catch (error) {
            if (seq !== goalsSeq.current) return;
            setGoals([]);
            setGoalsError(
                errorText(error, t("settings.automation.loadGoalsFailed", "加载目标失败")),
            );
        } finally {
            if (seq === goalsSeq.current) setGoalsLoading(false);
        }
    }, [client, t]);

    useEffect(() => {
        void loadGoals();
    }, [loadGoals]);

    // The local goal ticker can settle a run in the background; refresh when it
    // reports a change instead of polling idle goals forever.
    useEffect(() => {
        if (typeof window === "undefined") return;
        const onGoalsChanged = () => {
            void loadGoals();
        };
        window.addEventListener(AGENT_GOALS_CHANGED_EVENT, onGoalsChanged);
        return () => window.removeEventListener(AGENT_GOALS_CHANGED_EVENT, onGoalsChanged);
    }, [loadGoals]);

    // Only poll while a goal is actually running; idle automation settings make
    // no background requests.
    useEffect(() => {
        if (!client) return;
        const running = goals.some((goal) => GOAL_ACTIVE.has(goal.status ?? ""));
        if (!running) return;
        const timer = window.setInterval(() => {
            void loadGoals();
        }, 5_000);
        return () => window.clearInterval(timer);
    }, [client, goals, loadGoals]);

    const applyGoal = useCallback((updated: AgentGoalView) => {
        setGoals((prev) =>
            prev.map((row) => (row.goalId === updated.goalId ? { ...row, ...updated } : row)),
        );
        setDetail((prev) =>
            prev && prev.goal.goalId === updated.goalId
                ? { ...prev, goal: { ...prev.goal, ...updated } }
                : prev,
        );
    }, []);

    const runGoalAction = async (goal: AgentGoalView, action: GoalAction) => {
        if (!client) return;
        if (
            action === "cancel" &&
            !window.confirm(
                t(
                    "settings.automation.cancelConfirm",
                    "确定取消该目标？已结束的目标不能恢复。",
                ),
            )
        ) {
            return;
        }
        setGoalBusy({ goalId: goal.goalId, action });
        setGoalsError("");
        try {
            const updated =
                action === "run"
                    ? await client.runGoalNow(goal.goalId)
                    : action === "pause"
                      ? await client.pauseGoal(goal.goalId)
                      : action === "resume"
                        ? await client.resumeGoal(goal.goalId)
                        : await client.cancelGoal(goal.goalId);
            if (updated) applyGoal(updated);
        } catch (error) {
            setGoalsError(
                errorText(error, t("settings.automation.actionFailed", "操作失败，请稍后重试")),
            );
        } finally {
            setGoalBusy(null);
        }
    };

    const submitNewGoal = async () => {
        if (!client || createBusy) return;
        const objective = newGoalObjective.trim();
        if (!objective) {
            setCreateError(t("settings.automation.objectiveRequired", "请填写目标描述"));
            return;
        }
        if (newGoalSchedule === "interval" && !newGoalInterval.trim()) {
            setCreateError(t("settings.automation.intervalRequired", "请填写间隔（例如 1h）"));
            return;
        }
        if (newGoalSchedule === "cron" && !newGoalCron.trim()) {
            setCreateError(t("settings.automation.cronRequired", "请填写 cron 表达式"));
            return;
        }
        if (
            newGoalSchedule === "event"
            && !newGoalEventSource.trim()
            && !newGoalEventType.trim()
        ) {
            setCreateError(
                t(
                    "settings.automation.eventTriggerRequired",
                    "事件目标至少填写事件源或事件类型（留空或 * 表示任意）",
                ),
            );
            return;
        }
        setCreateBusy(true);
        setCreateError("");
        try {
            const criteria: Array<{ type: string; rubric?: string }> = [
                { type: "run_completed" },
            ];
            for (const line of newGoalCriteria
                .split(/\r?\n/)
                .map((item) => item.trim())
                .filter(Boolean)) {
                criteria.push({ type: "text", rubric: line });
            }
            const attempts = Number.parseInt(newGoalAttempts, 10);
            const input: AgentGoalCreateInput = {
                ...(newGoalTitle.trim() ? { title: newGoalTitle.trim() } : {}),
                objective,
                criteriaJson: JSON.stringify(criteria),
                scheduleKind: newGoalSchedule,
                ...(newGoalSchedule === "interval"
                    ? { scheduleExpr: newGoalInterval.trim() }
                    : newGoalSchedule === "cron"
                      ? { scheduleExpr: newGoalCron.trim() }
                      : {}),
                ...(newGoalSchedule === "event"
                    ? {
                          ...(newGoalEventSource.trim()
                              ? { eventSource: newGoalEventSource.trim() }
                              : {}),
                          ...(newGoalEventType.trim()
                              ? { eventType: newGoalEventType.trim() }
                              : {}),
                          ...(newGoalEventFilter.trim()
                              ? { eventFilterJson: newGoalEventFilter.trim() }
                              : {}),
                      }
                    : {}),
                ...(Number.isFinite(attempts) ? { maxAttempts: attempts } : {}),
            };
            await client.createGoal(input);
            setShowCreate(false);
            setNewGoalTitle("");
            setNewGoalObjective("");
            setNewGoalCriteria("");
            setNewGoalSchedule("once");
            setNewGoalInterval("1h");
            setNewGoalCron("0 9 * * *");
            setNewGoalEventSource("wiki");
            setNewGoalEventType("page.updated");
            setNewGoalEventFilter("");
            setNewGoalAttempts("3");
            await loadGoals();
        } catch (error) {
            setCreateError(
                errorText(error, t("settings.automation.createGoalFailed", "创建目标失败")),
            );
        } finally {
            setCreateBusy(false);
        }
    };

    const toggleDetail = (goal: AgentGoalView) => {
        if (expandedId === goal.goalId) {
            detailSeq.current += 1;
            setExpandedId(null);
            setDetail(null);
            setDetailError("");
            return;
        }
        setExpandedId(goal.goalId);
        setDetail(null);
        setDetailError("");
        const seq = ++detailSeq.current;
        setDetailLoading(true);
        if (!client) {
            setDetailLoading(false);
            return;
        }
        void client
            .getGoal(goal.goalId)
            .then((value) => {
                if (seq !== detailSeq.current) return;
                setDetail(value);
            })
            .catch((error: unknown) => {
                if (seq !== detailSeq.current) return;
                setDetailError(
                    errorText(error, t("settings.automation.detailFailed", "加载目标详情失败")),
                );
            })
            .finally(() => {
                if (seq === detailSeq.current) setDetailLoading(false);
            });
    };

    const tickGoals = async () => {
        if (!client) return;
        setTicking(true);
        setGoalsError("");
        setTickNote("");
        try {
            const result: unknown = await client.tickGoals();
            const dispatched = readTickCount(result, "dispatched") ?? 0;
            const settled = readTickCount(result, "settled") ?? 0;
            setTickNote(
                `${t("settings.automation.tickDispatched", "派发")} ${dispatched} · ` +
                    `${t("settings.automation.tickSettled", "结算")} ${settled}`,
            );
            await loadGoals();
        } catch (error) {
            setGoalsError(
                errorText(error, t("settings.automation.tickFailed", "调度失败")),
            );
        } finally {
            setTicking(false);
        }
    };

    const loadConnectors = useCallback(
        async (teamId: string) => {
            if (!client) return;
            setConnectorError("");
            try {
                const rows = await client.getTeamConnectors(teamId);
                setConnectors(Array.isArray(rows) ? rows : []);
            } catch (error) {
                setConnectors([]);
                setConnectorError(
                    errorText(error, t("settings.automation.connectorsFailed", "加载连接器失败")),
                );
            }
        },
        [client, t],
    );

    const ensureTeam = async () => {
        if (!client) return;
        setTeamBusy("ensure");
        setTeamError("");
        setTeamNote("");
        setConnectorError("");
        try {
            const bootstrap = await client.ensureTeam();
            // token 只在首次创建时返回一次；这里刻意丢弃，绝不在设置界面展示。
            setTeam(bootstrap.team);
            setTeamNote(
                bootstrap.created
                    ? t("settings.automation.teamCreated", "团队已创建并连接")
                    : t("settings.automation.teamConnected", "团队已连接"),
            );
            if (bootstrap.team?.teamId) await loadConnectors(bootstrap.team.teamId);
        } catch (error) {
            setTeamError(
                errorText(error, t("settings.automation.connectTeamFailed", "连接团队失败")),
            );
        } finally {
            setTeamBusy(null);
        }
    };

    const refreshTeam = async () => {
        if (!client || !team) return;
        setTeamBusy("refresh");
        setTeamError("");
        try {
            const fresh = await client.getTeam(team.teamId);
            setTeam(fresh);
            await loadConnectors(team.teamId);
        } catch (error) {
            setTeamError(
                errorText(error, t("settings.automation.refreshTeamFailed", "刷新团队失败")),
            );
        } finally {
            setTeamBusy(null);
        }
    };

    const toggleTeamPause = async () => {
        if (!client || !team) return;
        const action: TeamAction = team.paused ? "resume" : "pause";
        setTeamBusy(action);
        setTeamError("");
        try {
            const fresh =
                action === "resume"
                    ? await client.resumeTeam(team.teamId)
                    : await client.pauseTeam(team.teamId);
            if (fresh) setTeam(fresh);
        } catch (error) {
            setTeamError(
                errorText(error, t("settings.automation.teamActionFailed", "团队操作失败")),
            );
        } finally {
            setTeamBusy(null);
        }
    };

    const tickTeam = async () => {
        if (!client || !team) return;
        setTeamBusy("tick");
        setTeamError("");
        setTeamNote("");
        try {
            const result: unknown = await client.tickTeam();
            const settled = readTickCount(result, "settled") ?? 0;
            const woken = readTickCount(result, "woken") ?? 0;
            setTeamNote(
                `${t("settings.automation.tickSettled", "结算")} ${settled} · ` +
                    `${t("settings.automation.tickWoken", "唤醒")} ${woken}`,
            );
            const fresh = await client.getTeam(team.teamId);
            if (fresh) setTeam(fresh);
            await loadConnectors(team.teamId);
        } catch (error) {
            setTeamError(
                errorText(error, t("settings.automation.tickFailed", "调度失败")),
            );
        } finally {
            setTeamBusy(null);
        }
    };

    if (!client) {
        return (
            <SettingsPanel>
                <div className="rounded-xl border border-dashed">
                    <Empty
                        icon={<Workflow className="h-5 w-5" />}
                        title={t(
                            "settings.automation.unavailable",
                            "当前环境未连接 Agent 服务",
                        )}
                        desc={t(
                            "settings.automation.unavailableDesc",
                            "目标与团队需要客户端 Agent 运行时（HostedAgentClient）在线。",
                        )}
                    />
                </div>
            </SettingsPanel>
        );
    }

    const anyGoalBusy = goalBusy !== null;
    const anyTeamBusy = teamBusy !== null;

    const goalActionLabel = (goal: AgentGoalView, action: GoalAction, label: string): string =>
        goalBusy?.goalId === goal.goalId && goalBusy.action === action
            ? t("settings.automation.working", "处理中…")
            : label;

    const renderGoals = () => (
        <SettingsSection
            title={t("settings.automation.goalsTitle", "持久目标")}
            description={t(
                "settings.automation.goalsDesc",
                "目标是长期意图，run 是一次尝试；由客户端 tick 派发与结算。",
            )}
            action={
                <div className={cn("flex flex-wrap items-center gap-2", isMobile && "w-full")}>
                    <Button
                        variant="outline"
                        size="sm"
                        className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                        disabled={createBusy}
                        onClick={() => {
                            setCreateError("");
                            setShowCreate((open) => !open);
                        }}
                    >
                        <Plus className="h-3.5 w-3.5" />
                        {showCreate
                            ? t("settings.automation.closeCreateGoal", "收起")
                            : t("settings.automation.newGoal", "新建目标")}
                    </Button>
                    <Button
                        variant="outline"
                        size="sm"
                        className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                        disabled={goalsLoading || ticking}
                        onClick={() => void loadGoals()}
                    >
                        <RefreshCw
                            className={cn("h-3.5 w-3.5", goalsLoading && "animate-spin")}
                        />
                        {t("settings.automation.refresh", "刷新")}
                    </Button>
                    <Button
                        size="sm"
                        className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                        disabled={ticking || goalsLoading}
                        onClick={() => void tickGoals()}
                    >
                        <Play className="h-3.5 w-3.5" />
                        {ticking
                            ? t("settings.automation.ticking", "调度中…")
                            : t("settings.automation.tick", "立即调度")}
                    </Button>
                </div>
            }
            bare
        >
            <div className="space-y-3">
                {showCreate && (
                    <form
                        className="space-y-3 rounded-xl border bg-card p-4"
                        onSubmit={(event) => {
                            event.preventDefault();
                            void submitNewGoal();
                        }}
                    >
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="goal-title">
                                    {t("settings.automation.goalTitle", "标题（可选）")}
                                </Label>
                                <Input
                                    id="goal-title"
                                    value={newGoalTitle}
                                    disabled={createBusy}
                                    placeholder={t(
                                        "settings.automation.goalTitlePlaceholder",
                                        "例如：每周一汇总上周会议",
                                    )}
                                    onChange={(event) => setNewGoalTitle(event.target.value)}
                                />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="goal-schedule">
                                    {t("settings.automation.goalSchedule", "调度")}
                                </Label>
                                <Select
                                    value={newGoalSchedule}
                                    disabled={createBusy}
                                    onValueChange={(value) =>
                                        setNewGoalSchedule(
                                            value as "once" | "manual" | "interval" | "cron" | "event",
                                        )
                                    }
                                >
                                    <SelectTrigger id="goal-schedule" className="h-9">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="once">
                                            {t("settings.automation.schedule.once", "单次")}
                                        </SelectItem>
                                        <SelectItem value="manual">
                                            {t(
                                                "settings.automation.schedule.manual",
                                                "手动",
                                            )}
                                        </SelectItem>
                                        <SelectItem value="interval">
                                            {t(
                                                "settings.automation.schedule.interval",
                                                "间隔",
                                            )}
                                        </SelectItem>
                                        <SelectItem value="cron">
                                            {t("settings.automation.schedule.cron", "定时")}
                                        </SelectItem>
                                        <SelectItem value="event">
                                            {t("settings.automation.schedule.event", "事件")}
                                        </SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="goal-objective">
                                {t("settings.automation.goalObjective", "目标描述")}
                            </Label>
                            <Textarea
                                id="goal-objective"
                                required
                                rows={3}
                                value={newGoalObjective}
                                disabled={createBusy}
                                placeholder={t(
                                    "settings.automation.goalObjectivePlaceholder",
                                    "描述要完成的事情；目标运行时会把它交给 Agent 执行。",
                                )}
                                onChange={(event) => setNewGoalObjective(event.target.value)}
                            />
                        </div>
                        {newGoalSchedule === "event" && (
                            <div className="space-y-1.5">
                                <div className="grid gap-3 sm:grid-cols-3">
                                    <div className="space-y-1.5">
                                        <Label htmlFor="goal-event-source">
                                            {t(
                                                "settings.automation.goalEventSource",
                                                "事件源",
                                            )}
                                        </Label>
                                        <Input
                                            id="goal-event-source"
                                            value={newGoalEventSource}
                                            disabled={createBusy}
                                            placeholder="wiki"
                                            onChange={(event) =>
                                                setNewGoalEventSource(event.target.value)
                                            }
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="goal-event-type">
                                            {t(
                                                "settings.automation.goalEventType",
                                                "事件类型",
                                            )}
                                        </Label>
                                        <Input
                                            id="goal-event-type"
                                            value={newGoalEventType}
                                            disabled={createBusy}
                                            placeholder="page.updated"
                                            onChange={(event) =>
                                                setNewGoalEventType(event.target.value)
                                            }
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="goal-event-filter">
                                            {t(
                                                "settings.automation.goalEventFilter",
                                                "事件过滤（JSON）",
                                            )}
                                        </Label>
                                        <Input
                                            id="goal-event-filter"
                                            value={newGoalEventFilter}
                                            disabled={createBusy}
                                            placeholder={'{"spaceId":"..."}'}
                                            onChange={(event) =>
                                                setNewGoalEventFilter(event.target.value)
                                            }
                                        />
                                    </div>
                                </div>
                                <p className="text-xs text-muted-foreground">
                                    {t(
                                        "settings.automation.goalEventHint",
                                        "留空或 * 表示任意；本地页面保存事件为 source=wiki、type=page.updated。过滤会逐项匹配事件 payload。",
                                    )}
                                </p>
                            </div>
                        )}
                        <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
                            <div className="space-y-1.5">
                                <Label htmlFor="goal-criteria">
                                    {t(
                                        "settings.automation.goalCriteria",
                                        "验收标准（可选，每行一条）",
                                    )}
                                </Label>
                                <Textarea
                                    id="goal-criteria"
                                    rows={2}
                                    value={newGoalCriteria}
                                    disabled={createBusy}
                                    placeholder={t(
                                        "settings.automation.goalCriteriaPlaceholder",
                                        "例如：列出 3 条结论，每条带来源",
                                    )}
                                    onChange={(event) => setNewGoalCriteria(event.target.value)}
                                />
                                <p className="text-xs text-muted-foreground">
                                    {t(
                                        "settings.automation.goalCriteriaHint",
                                        "运行正常完成始终是默认判据；每行额外文本会交给本地模型验收。",
                                    )}
                                </p>
                            </div>
                            <div className="space-y-3">
                                {newGoalSchedule === "interval" && (
                                    <div className="space-y-1.5">
                                        <Label htmlFor="goal-interval">
                                            {t("settings.automation.goalInterval", "间隔")}
                                        </Label>
                                        <Input
                                            id="goal-interval"
                                            value={newGoalInterval}
                                            disabled={createBusy}
                                            placeholder="1h"
                                            onChange={(event) =>
                                                setNewGoalInterval(event.target.value)
                                            }
                                        />
                                    </div>
                                )}
                                {newGoalSchedule === "cron" && (
                                    <div className="space-y-1.5">
                                        <Label htmlFor="goal-cron">
                                            {t(
                                                "settings.automation.goalCron",
                                                "cron 表达式",
                                            )}
                                        </Label>
                                        <Input
                                            id="goal-cron"
                                            value={newGoalCron}
                                            disabled={createBusy}
                                            placeholder="0 9 * * *"
                                            onChange={(event) =>
                                                setNewGoalCron(event.target.value)
                                            }
                                        />
                                        <p className="text-xs text-muted-foreground">
                                            {t(
                                                "settings.automation.goalCronHint",
                                                "支持 5 字段或 Spring 6 字段（如 0 0 9 ? * MON）。",
                                            )}
                                        </p>
                                    </div>
                                )}
                                <div className="space-y-1.5">
                                    <Label htmlFor="goal-attempts">
                                        {t("settings.automation.goalAttempts", "最多尝试")}
                                    </Label>
                                    <Input
                                        id="goal-attempts"
                                        type="number"
                                        min={1}
                                        max={10}
                                        value={newGoalAttempts}
                                        disabled={createBusy}
                                        onChange={(event) => setNewGoalAttempts(event.target.value)}
                                    />
                                </div>
                            </div>
                        </div>
                        {createError && (
                            <ErrorBar message={createError} onDismiss={() => setCreateError("")} />
                        )}
                        <div className="flex flex-wrap gap-2">
                            <Button
                                type="submit"
                                size="sm"
                                disabled={createBusy || !newGoalObjective.trim()}
                            >
                                {createBusy
                                    ? t("settings.automation.creatingGoal", "创建中…")
                                    : t("settings.automation.createGoal", "创建目标")}
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={createBusy}
                                onClick={() => {
                                    setShowCreate(false);
                                    setCreateError("");
                                }}
                            >
                                {t("settings.automation.cancel", "取消")}
                            </Button>
                        </div>
                    </form>
                )}
                {goalsError && (
                    <ErrorBar message={goalsError} onDismiss={() => setGoalsError("")} />
                )}
                {tickNote && <p className="text-xs text-muted-foreground">{tickNote}</p>}

                {goalsLoading && goals.length === 0 ? (
                    <div className="rounded-xl border bg-card px-4 py-6 text-sm text-muted-foreground">
                        …
                    </div>
                ) : goals.length === 0 ? (
                    <div className="rounded-xl border border-dashed bg-muted/20">
                        <Empty
                            icon={<Workflow className="h-5 w-5" />}
                            title={t("settings.automation.emptyGoals", "还没有目标")}
                            desc={t(
                                "settings.automation.emptyGoalsDesc",
                                "点击“新建目标”创建一个本地目标；它会使用你配置的模型运行。",
                            )}
                        />
                    </div>
                ) : (
                    <div className="divide-y overflow-hidden rounded-xl border border-border/60 bg-card">
                        {goals.map((goal) => {
                            const expanded = expandedId === goal.goalId;
                            const running = GOAL_ACTIVE.has(goal.status ?? "");
                            const ended = GOAL_TERMINAL.has(goal.status ?? "");
                            const detailGoal =
                                detail && detail.goal?.goalId === goal.goalId ? detail.goal : null;
                            const shown = detailGoal ?? goal;
                            const criteria = parseCriteria(shown);
                            const runs: AgentGoalRunView[] = detail ? detail.runs : [];
                            return (
                                <div key={goal.goalId} className="px-4 py-3">
                                    <div
                                        className={cn(
                                            "flex flex-col gap-3",
                                            !isMobile && "lg:flex-row lg:items-start lg:justify-between",
                                        )}
                                    >
                                        <button
                                            type="button"
                                            className="min-w-0 flex-1 text-left"
                                            onClick={() => toggleDetail(goal)}
                                            aria-expanded={expanded}
                                        >
                                            <div className="flex flex-wrap items-center gap-2">
                                                {expanded ? (
                                                    <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                                                ) : (
                                                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                                                )}
                                                <span className="min-w-0 truncate text-sm font-medium">
                                                    {goal.title ||
                                                        goal.objective ||
                                                        goal.goalId}
                                                </span>
                                                <Badge variant={goalStatusVariant(goal.status)}>
                                                    {goalStatusLabel(goal.status)}
                                                </Badge>
                                                {goal.paused && (
                                                    <Badge variant="outline">
                                                        {t(
                                                            "settings.automation.paused",
                                                            "已暂停",
                                                        )}
                                                    </Badge>
                                                )}
                                            </div>
                                            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 pl-6 text-xs text-muted-foreground">
                                                <span>{scheduleLabel(goal)}</span>
                                                <span>
                                                    {t(
                                                        "settings.automation.nextRun",
                                                        "下次运行",
                                                    )}
                                                    : {formatTime(goal.nextRunAt)}
                                                </span>
                                            </div>
                                            {goal.lastError && (
                                                <p
                                                    className="mt-1 truncate pl-6 text-xs text-destructive"
                                                    title={goal.lastError}
                                                >
                                                    {goal.lastError}
                                                </p>
                                            )}
                                        </button>

                                        <div
                                            className={cn(
                                                "flex flex-wrap gap-2",
                                                isMobile ? "w-full" : "lg:shrink-0",
                                            )}
                                        >
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                className={cn(
                                                    "h-9 gap-1.5",
                                                    isMobile && "flex-1",
                                                )}
                                                disabled={anyGoalBusy || running || ended}
                                                onClick={() => void runGoalAction(goal, "run")}
                                            >
                                                <Play className="h-3.5 w-3.5" />
                                                {goalActionLabel(
                                                    goal,
                                                    "run",
                                                    t("settings.automation.runNow", "立即运行"),
                                                )}
                                            </Button>
                                            {goal.paused ? (
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    className={cn(
                                                        "h-9 gap-1.5",
                                                        isMobile && "flex-1",
                                                    )}
                                                    disabled={anyGoalBusy || ended}
                                                    onClick={() =>
                                                        void runGoalAction(goal, "resume")
                                                    }
                                                >
                                                    <Play className="h-3.5 w-3.5" />
                                                    {goalActionLabel(
                                                        goal,
                                                        "resume",
                                                        t("settings.automation.resume", "恢复"),
                                                    )}
                                                </Button>
                                            ) : (
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    className={cn(
                                                        "h-9 gap-1.5",
                                                        isMobile && "flex-1",
                                                    )}
                                                    disabled={anyGoalBusy || ended}
                                                    onClick={() =>
                                                        void runGoalAction(goal, "pause")
                                                    }
                                                >
                                                    <Pause className="h-3.5 w-3.5" />
                                                    {goalActionLabel(
                                                        goal,
                                                        "pause",
                                                        t("settings.automation.pause", "暂停"),
                                                    )}
                                                </Button>
                                            )}
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                className={cn(
                                                    "h-9 gap-1.5 text-destructive hover:text-destructive",
                                                    isMobile && "flex-1",
                                                )}
                                                disabled={anyGoalBusy || ended}
                                                onClick={() => void runGoalAction(goal, "cancel")}
                                            >
                                                <Square className="h-3.5 w-3.5" />
                                                {goalActionLabel(
                                                    goal,
                                                    "cancel",
                                                    t("settings.automation.cancel", "取消"),
                                                )}
                                            </Button>
                                        </div>
                                    </div>

                                    {expanded && (
                                        <div className="mt-3 space-y-3 rounded-lg bg-muted/30 px-3 py-2.5 text-xs">
                                            <DetailField
                                                label={t(
                                                    "settings.automation.objective",
                                                    "目标描述",
                                                )}
                                                value={
                                                    <span className="whitespace-pre-wrap">
                                                        {shown.objective || "—"}
                                                    </span>
                                                }
                                            />
                                            <div>
                                                <div className="text-muted-foreground">
                                                    {t(
                                                        "settings.automation.criteria",
                                                        "完成判据",
                                                    )}
                                                </div>
                                                {criteria.length > 0 ? (
                                                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                                                        {criteria.map((item, index) => (
                                                            <li key={`${goal.goalId}-${index}`}>
                                                                <span className="font-mono">
                                                                    {item.type}
                                                                </span>
                                                                {item.rubric ? `: ${item.rubric}` : ""}
                                                            </li>
                                                        ))}
                                                    </ul>
                                                ) : (
                                                    <div className="mt-0.5">—</div>
                                                )}
                                            </div>
                                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                                <DetailField
                                                    label={t(
                                                        "settings.automation.lastRun",
                                                        "最近运行",
                                                    )}
                                                    value={shown.lastRunId || "—"}
                                                    mono
                                                />
                                                <DetailField
                                                    label={t(
                                                        "settings.automation.attempt",
                                                        "尝试次数",
                                                    )}
                                                    value={`${shown.attempt ?? 0} / ${shown.maxAttempts ?? 0}`}
                                                />
                                            </div>

                                            {detailLoading && (
                                                <p className="text-muted-foreground">…</p>
                                            )}
                                            {detailError && (
                                                <ErrorBar
                                                    message={detailError}
                                                    onDismiss={() => setDetailError("")}
                                                />
                                            )}
                                            {!detailLoading && !detailError && (
                                                <div>
                                                    <div className="text-muted-foreground">
                                                        {t(
                                                            "settings.automation.runHistory",
                                                            "运行记录",
                                                        )}
                                                    </div>
                                                    {runs.length === 0 ? (
                                                        <div className="mt-0.5">—</div>
                                                    ) : (
                                                        <ul className="mt-1 space-y-1">
                                                            {runs.slice(0, 8).map((run) => (
                                                                <li
                                                                    key={run.runId}
                                                                    className="flex flex-wrap items-center gap-2"
                                                                >
                                                                    <Badge variant="outline">
                                                                        {run.status || "—"}
                                                                    </Badge>
                                                                    <span className="font-mono text-[11px] text-muted-foreground">
                                                                        {run.runId}
                                                                    </span>
                                                                    <span className="text-muted-foreground">
                                                                        #{run.attempt ?? "—"} ·{" "}
                                                                        {formatTime(
                                                                            run.endedAt ??
                                                                                run.startedAt,
                                                                        )}
                                                                    </span>
                                                                    {run.error && (
                                                                        <span
                                                                            className="w-full truncate text-destructive"
                                                                            title={run.error}
                                                                        >
                                                                            {run.error}
                                                                        </span>
                                                                    )}
                                                                </li>
                                                            ))}
                                                        </ul>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </SettingsSection>
    );

    const renderTeam = () => (
        <SettingsSection
            title={t("settings.automation.teamTitle", "常驻团队")}
            description={t(
                "settings.automation.teamDesc",
                "每用户一个团队；团队成员按角色执行任务，由客户端 tick 唤醒。",
            )}
            action={
                team ? (
                    <div
                        className={cn(
                            "flex flex-wrap items-center gap-2",
                            isMobile && "w-full",
                        )}
                    >
                        <Button
                            variant="outline"
                            size="sm"
                            className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                            disabled={anyTeamBusy}
                            onClick={() => void refreshTeam()}
                        >
                            <RefreshCw
                                className={cn(
                                    "h-3.5 w-3.5",
                                    teamBusy === "refresh" && "animate-spin",
                                )}
                            />
                            {t("settings.automation.refresh", "刷新")}
                        </Button>
                        <Button
                            variant="outline"
                            size="sm"
                            className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                            disabled={anyTeamBusy}
                            onClick={() => void toggleTeamPause()}
                        >
                            {team.paused ? (
                                <Play className="h-3.5 w-3.5" />
                            ) : (
                                <Pause className="h-3.5 w-3.5" />
                            )}
                            {team.paused
                                ? t("settings.automation.resume", "恢复")
                                : t("settings.automation.pause", "暂停")}
                        </Button>
                        <Button
                            size="sm"
                            className={cn("h-9 gap-1.5", isMobile && "flex-1")}
                            disabled={anyTeamBusy}
                            onClick={() => void tickTeam()}
                        >
                            <Play className="h-3.5 w-3.5" />
                            {teamBusy === "tick"
                                ? t("settings.automation.ticking", "调度中…")
                                : t("settings.automation.tick", "立即调度")}
                        </Button>
                    </div>
                ) : undefined
            }
            bare
        >
            <div className="space-y-3">
                {teamError && <ErrorBar message={teamError} onDismiss={() => setTeamError("")} />}
                {teamNote && <p className="text-xs text-muted-foreground">{teamNote}</p>}

                {!team ? (
                    <div className="rounded-xl border border-dashed bg-muted/20">
                        <Empty
                            icon={<Users className="h-5 w-5" />}
                            title={t("settings.automation.noTeam", "尚未连接团队")}
                            desc={t(
                                "settings.automation.noTeamDesc",
                                "首次连接会创建你的常驻团队（每用户一个）。",
                            )}
                            button={
                                <Button
                                    size="sm"
                                    className="h-9 gap-1.5"
                                    disabled={anyTeamBusy}
                                    onClick={() => void ensureTeam()}
                                >
                                    <Users className="h-3.5 w-3.5" />
                                    {teamBusy === "ensure"
                                        ? t("settings.automation.connecting", "连接中…")
                                        : t("settings.automation.connectTeam", "连接团队")}
                                </Button>
                            }
                        />
                    </div>
                ) : (
                    <>
                        <div className="rounded-xl border border-border/60 bg-card px-4 py-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-medium">{team.name}</span>
                                <Badge variant={team.paused ? "outline" : "secondary"}>
                                    {teamStatusLabel(team.status)}
                                </Badge>
                                {team.paused && (
                                    <Badge variant="outline">
                                        {t("settings.automation.paused", "已暂停")}
                                    </Badge>
                                )}
                                <span className="font-mono text-[11px] text-muted-foreground">
                                    {team.teamId}
                                </span>
                            </div>
                            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                                <Stat
                                    label={t("settings.automation.memberCount", "成员")}
                                    value={team.memberCount ?? 0}
                                />
                                <Stat
                                    label={t("settings.automation.pendingEvents", "待处理事件")}
                                    value={team.pendingEvents ?? 0}
                                />
                                <Stat
                                    label={t("settings.automation.runningRuns", "运行中")}
                                    value={team.runningRuns ?? 0}
                                />
                                <Stat
                                    label={t("settings.automation.ingestToken", "接入令牌")}
                                    value={
                                        team.hasIngestToken
                                            ? t("settings.automation.configured", "已配置")
                                            : t("settings.automation.notConfigured", "未配置")
                                    }
                                />
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-9 gap-1.5 px-2 text-xs text-muted-foreground"
                                    disabled={anyTeamBusy}
                                    onClick={() => void ensureTeam()}
                                >
                                    <RefreshCw className="h-3.5 w-3.5" />
                                    {teamBusy === "ensure"
                                        ? t("settings.automation.connecting", "连接中…")
                                        : t("settings.automation.syncTeam", "同步团队")}
                                </Button>
                            </div>
                        </div>

                        <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
                            <div className="border-b border-border/60 px-4 py-2 text-xs font-medium text-muted-foreground">
                                {t("settings.automation.members", "成员")}
                            </div>
                            <div className="divide-y divide-border/60">
                                {team.members.length === 0 ? (
                                    <p className="px-4 py-3 text-xs text-muted-foreground">
                                        {t("settings.automation.emptyMembers", "暂无成员")}
                                    </p>
                                ) : (
                                    team.members.map((member) => (
                                        <div
                                            key={member.memberId}
                                            className="flex flex-wrap items-center gap-2 px-4 py-2.5"
                                        >
                                            <span className="text-sm">{member.name}</span>
                                            <Badge variant="outline">{member.role}</Badge>
                                            <span className="text-xs text-muted-foreground">
                                                {memberStatusLabel(member.status)}
                                            </span>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>

                        <div className="overflow-hidden rounded-xl border border-border/60 bg-card">
                            <div className="border-b border-border/60 px-4 py-2 text-xs font-medium text-muted-foreground">
                                {t("settings.automation.connectors", "连接器（只读）")}
                            </div>
                            <div className="divide-y divide-border/60">
                                {connectorError && (
                                    <div className="px-4 py-2">
                                        <ErrorBar
                                            message={connectorError}
                                            onDismiss={() => setConnectorError("")}
                                        />
                                    </div>
                                )}
                                {connectors.length === 0 ? (
                                    <p className="px-4 py-3 text-xs text-muted-foreground">
                                        {t(
                                            "settings.automation.emptyConnectors",
                                            "暂无连接器（由事件源插件注册）。",
                                        )}
                                    </p>
                                ) : (
                                    connectors.map((connector) => (
                                        <div
                                            key={connector.connectorKey}
                                            className="flex flex-wrap items-center gap-2 px-4 py-2.5"
                                        >
                                            <span className="text-sm">
                                                {connector.name || connector.connectorKey}
                                            </span>
                                            <span className="font-mono text-[11px] text-muted-foreground">
                                                {connector.connectorKey}
                                            </span>
                                            <Badge
                                                variant={connector.enabled ? "secondary" : "outline"}
                                            >
                                                {connector.enabled
                                                    ? t("settings.automation.enabled", "已启用")
                                                    : t("settings.automation.disabled", "已停用")}
                                            </Badge>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>
                    </>
                )}
            </div>
        </SettingsSection>
    );

    return (
        <SettingsPanel>
            <Tabs value={tab} onValueChange={(value) => setTab(value as TabKey)}>
                <TabsList className={cn("grid h-9 w-full max-w-xs grid-cols-2", isMobile && "max-w-none")}>
                    <TabsTrigger value="goals">
                        {t("settings.automation.tabGoals", "目标")}
                    </TabsTrigger>
                    <TabsTrigger value="team">
                        {t("settings.automation.tabTeam", "团队")}
                    </TabsTrigger>
                </TabsList>
                <TabsContent value="goals" className="mt-4">
                    {renderGoals()}
                </TabsContent>
                <TabsContent value="team" className="mt-4">
                    {renderTeam()}
                </TabsContent>
            </Tabs>
        </SettingsPanel>
    );
};
