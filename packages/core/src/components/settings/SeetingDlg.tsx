import { Avatar, AvatarFallback, AvatarImage } from "@kn/ui";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@kn/ui";
import { DialogTrigger } from "@kn/ui";
import { ScrollArea } from "@kn/ui";
import { cn } from "@kn/ui";
import { useResponsive } from "@kn/ui";
import { GlobalState } from "@kn/common";
import { useSafeState } from "@kn/common";
import {
    UserCircle,
    Settings,
    UserCog,
    Puzzle,
    Bot,
    Brain,
    Compass,
    Gem,
    Sparkles,
    Workflow,
    ChevronLeft,
    HardDrive,
} from "@kn/icon";
import React, { PropsWithChildren, useContext, useMemo, Suspense, useEffect } from "react";
import {
    useSelector,
    AppContext,
    PluginSettingsConfig,
    getAccessToken,
    getTourRegistry,
    event,
    START_TOUR,
    WELCOME_TOUR_ID,
} from "@kn/common";
import { useUploadFile, useTranslation, usePluginSettings } from "@kn/common";
import { MyAccount } from "./components/MyAccount";
import { MySetting } from "./components/MySetting";
import { LocalData } from "./components/LocalData";
import { AIProviderSettings } from "./components/AIProviderSettings";
import { MyProfile } from "./components/MyProfile";
import { MyMemory } from "./components/MyMemory";
import { AgentAutomation } from "./components/AgentAutomation";
import { LocalPluginManager } from "../Shop/LocalPluginManager";
import { Member } from "./components/Member";
import { AgentManager } from "../Agents";
import { PlanBadge } from "../subscription/PlanBadge";
import { SubscriptionPanel } from "../subscription/SubscriptionPanel";

interface PluginSettingsWithMeta extends PluginSettingsConfig {
    pluginName: string;
}

type NavItem = {
    id: string;
    label: string;
    icon: React.ReactNode;
    /** 选中后切换到的内容 key（与 onClick 二选一）。 */
    contentKey?: string;
    /** 直接执行的动作（如重新引导）。 */
    onClick?: () => void;
    /** 强调色项：图标与文字使用品牌浅蓝。 */
    tone?: "brand";
};

type NavGroup = {
    id: string;
    label?: string;
    items: NavItem[];
};

const LoadingSpinner: React.FC = () => (
    <div className="flex h-32 items-center justify-center">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-primary" />
    </div>
);

export interface SettingDlgProps {
    /**
     * 受控开关。省略时保持原有用法：用 `children` 作为触发按钮。
     * 账号菜单等外部入口需要直接打开弹窗时传 `open` + `onOpenChange`。
     */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /**
     * 打开时定位到的面板（对应 `NavItem.contentKey`），省略时为「我的账号」。
     * 例如账号菜单的「邀请协作者」→ `Member`、「升级方案」→ `Subscription`。
     */
    initialKey?: string;
    /**
     * 深链到「自定义 Agent」面板后，直接进入哪个 Agent 的编辑弹窗。
     * 由 `SettingsHost`（对话里的「编辑 Agent」）传入；其他面板忽略。
     */
    agentFocusId?: string;
}

export const SettingDlg: React.FC<PropsWithChildren<SettingDlgProps>> = ({ children, open: controlledOpen, onOpenChange, initialKey, agentFocusId }) => {
    const { userInfo } = useSelector((state: GlobalState) => state);
    const signedIn = Boolean(getAccessToken()) || Boolean(userInfo?.id);
    // 首屏就落在深链面板上：`SettingsHost` 是「按需挂载 + 直接 open」，
    // 若等 effect 再切 tab，会先闪一帧「我的账号」。
    const [currentKey, setCurrentKey] = useSafeState<string>(initialKey || "MyAccount");
    const [uncontrolledOpen, setUncontrolledOpen] = useSafeState<boolean>(false);
    const isControlled = controlledOpen !== undefined;
    const open = isControlled ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
        if (!isControlled) setUncontrolledOpen(next);
        onOpenChange?.(next);
    };
    // 移动端：是否处于「详情」视图（false 时显示导航列表）。
    const [mobileDetail, setMobileDetail] = useSafeState<boolean>(
        Boolean(initialKey && initialKey !== "MyAccount"),
    );
    const { usePath } = useUploadFile();
    const { pluginManager } = useContext(AppContext);
    const { isMobile } = useResponsive();
    const { t } = useTranslation();

    // 弹窗每次打开都回到默认页 + 列表视图（外部入口可指定 initialKey 深链到某个面板）。
    useEffect(() => {
        if (open) {
            const key = initialKey || "MyAccount";
            setCurrentKey(key);
            setMobileDetail(key !== "MyAccount");
        }
    }, [open, initialKey]);

    // 重新查看新手引导：关闭设置弹窗后，重置并启动 welcome tour。
    const replayOnboarding = () => {
        setOpen(false);
        setTimeout(() => {
            getTourRegistry()
                .reset(WELCOME_TOUR_ID)
                .finally(() => {
                    event.emit(START_TOUR, WELCOME_TOUR_ID);
                });
        }, 250);
    };

    // A projection of the registry, so it is read through the registry
    // subscription: a dev build installed by the plugin studio never emits
    // `PLUGIN_CHANGED`, and this dialog used to keep the panel list it had
    // rendered last (`pluginManager?.plugins` was not even a real dependency —
    // the array identity only changes when the manager commits, which does not
    // re-render this component on its own).
    const resolvedPluginSettings = usePluginSettings();
    const pluginSettings: PluginSettingsWithMeta[] = useMemo(
        () => (resolvedPluginSettings as PluginSettingsWithMeta[]) || [],
        [resolvedPluginSettings],
    );

    // 导航分组（已清理死链接、去重账号入口；通知/语言并入「偏好设置」）。
    const navGroups: NavGroup[] = useMemo(() => {
        const groups: NavGroup[] = [
            {
                id: "account",
                label: t("settings.nav.account"),
                items: [
                    {
                        id: "MyAccount",
                        label: signedIn ? t("settings.nav.myAccount") : t("settings.nav.signIn"),
                        icon: <UserCircle />,
                        contentKey: "MyAccount",
                    },
                    ...(signedIn
                        ? [{ id: "Subscription", label: t("settings.nav.subscription"), icon: <Gem />, contentKey: "Subscription", tone: "brand" as const }]
                        : []),
                    { id: "MySetting", label: t("settings.nav.preferences"), icon: <Settings />, contentKey: "MySetting" },
                    { id: "AIModels", label: t("settings.nav.aiModels"), icon: <Bot />, contentKey: "AIModels" },
                    { id: "MyProfile", label: t("settings.nav.profile"), icon: <Sparkles />, contentKey: "MyProfile" },
                    { id: "MyMemory", label: t("settings.nav.memory"), icon: <Brain />, contentKey: "MyMemory" },
                    { id: "MyAgents", label: t("settings.nav.agents"), icon: <Bot />, contentKey: "MyAgents" },
                    { id: "AgentAutomation", label: t("settings.nav.automation", "Agent 自动化"), icon: <Workflow />, contentKey: "AgentAutomation" },
                ],
            },
            {
                id: "workspace",
                label: t("settings.nav.workspace"),
                items: [
                    ...(signedIn
                        ? [{ id: "Member", label: t("settings.nav.members"), icon: <UserCog />, contentKey: "Member" }]
                        : []),
                    { id: "LocalData", label: t("settings.nav.localData"), icon: <HardDrive />, contentKey: "LocalData" },
                    { id: "LocalPlugins", label: t("settings.nav.localPlugins", "本地插件"), icon: <Puzzle />, contentKey: "LocalPlugins" },
                ],
            },
        ];

        if (pluginSettings.length > 0) {
            groups.push({
                id: "plugins",
                label: t("settings.nav.plugins"),
                items: pluginSettings.map((p) => ({
                    id: p.key,
                    // i18n key with the raw label as fallback, like dock titles.
                    label: t(p.label, p.label),
                    icon: p.icon || <Puzzle />,
                    contentKey: p.key,
                })),
            });
        }

        groups.push({
            id: "other",
            items: [{ id: "onboarding", label: t("settings.nav.replayOnboarding"), icon: <Compass />, onClick: replayOnboarding }],
        });

        return groups;
    }, [pluginSettings, signedIn, t]);

    // 当前内容的标题/描述（用于内容区头部与移动端详情头）。
    const meta = useMemo(() => {
        const plugin = pluginSettings.find((p) => p.key === currentKey);
        if (plugin) {
            return {
                title: t(plugin.label, plugin.label),
                description: plugin.description
                    ? t(plugin.description, plugin.description)
                    : plugin.description,
            };
        }
        if (!signedIn && (currentKey === "Subscription" || currentKey === "Member")) {
            return {
                title: t("settings.account.signedOutTitle"),
                description: t("settings.account.signedOutDesc"),
            };
        }
        switch (currentKey) {
            case "MyAccount":
                return signedIn
                    ? { title: t("settings.account.title"), description: t("settings.account.desc") }
                    : {
                          title: t("settings.account.signedOutTitle"),
                          description: t("settings.account.signedOutDesc"),
                      };
            case "Subscription":
                return { title: t("settings.subscription.title"), description: t("settings.subscription.desc") };
            case "MySetting":
                return { title: t("settings.preferences.title"), description: t("settings.preferences.desc") };
            case "AIModels":
                return { title: t("settings.aiModels.title"), description: t("settings.aiModels.desc") };
            case "Member":
                return { title: t("settings.members.title"), description: t("settings.members.desc") };
            case "MyAgents":
                return { title: t("settings.agents.title"), description: t("settings.agents.desc") };
            case "MyProfile":
                return { title: t("settings.profile.title"), description: t("settings.profile.desc") };
            case "MyMemory":
                return { title: t("settings.memory.title"), description: t("settings.memory.desc") };
            case "AgentAutomation":
                return {
                    title: t("settings.automation.title", "Agent 自动化"),
                    description: t(
                        "settings.automation.desc",
                        "管理持久目标与常驻团队；目标与团队由客户端 tick 驱动。",
                    ),
                };
            case "LocalData":
                return { title: t("settings.localData.title"), description: t("settings.localData.desc") };
            case "LocalPlugins":
                return {
                    title: t("settings.localPlugins.title", "本地插件"),
                    description: t(
                        "settings.localPlugins.desc",
                        "已安装在当前设备上的插件；无需登录即可使用和管理。",
                    ),
                };
            default:
                return { title: t("settings.title"), description: "" };
        }
    }, [currentKey, pluginSettings, signedIn, t]);

    const renderContentBody = () => {
        const plugin = pluginSettings.find((p) => p.key === currentKey);
        if (plugin) {
            const Component = plugin.component;
            return (
                <Suspense fallback={<LoadingSpinner />}>
                    <Component pluginKey={plugin.key} />
                </Suspense>
            );
        }
        if (!signedIn && (currentKey === "Subscription" || currentKey === "Member")) {
            return <MyAccount />;
        }
        switch (currentKey) {
            case "Subscription":
                return <SubscriptionPanel />;
            case "MySetting":
                return <MySetting />;
            case "AIModels":
                return <AIProviderSettings />;
            case "Member":
                return <Member />;
            case "MyAgents":
                return <AgentManager focusAgentId={agentFocusId} />;
            case "MyProfile":
                return <MyProfile />;
            case "MyMemory":
                return <MyMemory />;
            case "AgentAutomation":
                return <AgentAutomation />;
            case "LocalData":
                return <LocalData />;
            case "LocalPlugins":
                return <LocalPluginManager showHeader={false} showMarketplaceHint />;
            case "MyAccount":
            default:
                return <MyAccount />;
        }
    };

    const selectItem = (item: NavItem) => {
        if (item.onClick) {
            item.onClick();
            return;
        }
        if (item.contentKey) {
            setCurrentKey(item.contentKey);
            setMobileDetail(true);
        }
    };

    // —— 侧边栏导航 ——（用 JSX 值而非内部组件，避免每次 render 重挂导致输入框失焦）
    const sidebarNav = (
        <nav className="space-y-5">
            {/* 账号迷你卡片 */}
            <button
                onClick={() => selectItem({ id: "MyAccount", label: "", icon: null, contentKey: "MyAccount" })}
                className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors",
                    currentKey === "MyAccount" && !isMobile ? "bg-accent" : "hover:bg-accent/60",
                )}
            >
                <Avatar className="h-8 w-8">
                    <AvatarImage src={usePath(userInfo?.avatar as string)} />
                    <AvatarFallback className="bg-muted text-xs font-medium">
                        {signedIn ? userInfo?.account?.slice(0, 2).toUpperCase() : "本"}
                    </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-foreground">
                        {signedIn ? userInfo?.name : t("userMenu.localWorkspace")}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                        {signedIn ? userInfo?.account : t("userMenu.notSignedIn")}
                    </div>
                </div>
                {signedIn && <PlanBadge className="shrink-0 px-1.5 text-[10px] font-normal" />}
            </button>

            {navGroups.map((group) => (
                <div key={group.id} className="space-y-0.5">
                    {group.label && (
                        <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground/70">
                            {group.label}
                        </div>
                    )}
                    {group.items.map((item) => {
                        const active = !isMobile && item.contentKey === currentKey;
                        return (
                            <button
                                key={item.id}
                                onClick={() => selectItem(item)}
                                className={cn(
                                    "group flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-colors lg:min-h-0",
                                    item.tone === "brand"
                                        ? active
                                            ? "bg-accent font-medium text-[hsl(212_90%_62%)]"
                                            : "text-[hsl(212_90%_62%)] hover:bg-accent/60"
                                        : active
                                            ? "bg-accent font-medium text-foreground"
                                            : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                                )}
                            >
                                <span className="flex h-4 w-4 shrink-0 items-center justify-center [&_svg]:h-4 [&_svg]:w-4">
                                    {item.icon}
                                </span>
                                <span className="flex-1 truncate text-left">{item.label}</span>
                            </button>
                        );
                    })}
                </div>
            ))}
        </nav>
    );

    // —— 内容区 ——（函数返回 JSX，避免内部组件每次 render 重挂）
    const renderContent = (showHeader = true) => {
        return (
            <ScrollArea className="min-h-0 flex-1">
                <div className="px-5 py-6 md:px-8">
                    {showHeader && (
                        <div
                            className={cn(
                                "mb-6 w-full space-y-0.5 text-left",
                                // 订阅页是满宽内容，标题跟随满宽左对齐；其余页保持居中窄栏。
                                currentKey === "Subscription" ? "" : "mx-auto max-w-2xl",
                            )}
                        >
                            <h2 className="text-lg font-semibold text-foreground">{meta.title}</h2>
                            {meta.description && (
                                <p className="text-sm text-muted-foreground">{meta.description}</p>
                            )}
                        </div>
                    )}
                    {renderContentBody()}
                </div>
            </ScrollArea>
        );
    };

    // —— 移动端布局：列表 ↔ 详情 ——
    const MobileBody = (
        <div className="flex h-full flex-col">
            {!mobileDetail ? (
                <>
                    <DialogHeader className="border-b px-4 py-3 text-left">
                        <DialogTitle className="text-base font-semibold">{t("settings.title")}</DialogTitle>
                    </DialogHeader>
                    <ScrollArea className="flex-1">
                        <div className="p-3">{sidebarNav}</div>
                    </ScrollArea>
                </>
            ) : (
                <>
                    <DialogHeader className="flex-row items-center gap-1 space-y-0 border-b px-2 py-2.5 text-left">
                        <button
                            onClick={() => setMobileDetail(false)}
                            className="flex h-11 w-11 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent"
                            aria-label={t("settings.back")}
                        >
                            <ChevronLeft className="h-5 w-5" />
                        </button>
                        <DialogTitle className="text-base font-semibold">{meta.title}</DialogTitle>
                    </DialogHeader>
                    <div className="flex min-h-0 flex-1 flex-col">{renderContent(false)}</div>
                </>
            )}
        </div>
    );

    // —— 桌面/平板布局：左右分栏 ——
    // 用 flex（交叉轴 stretch 给到确定高度），grid 单行会被内容撑高导致 ScrollArea 失效。
    const DesktopBody = (
        <div className="flex h-full">
            <div className="flex w-[232px] min-h-0 shrink-0 flex-col border-r bg-muted/30">
                <DialogHeader className="px-4 pb-2 pt-4 text-left">
                    <DialogTitle className="px-2 text-base font-semibold">{t("settings.title")}</DialogTitle>
                </DialogHeader>
                <ScrollArea className="flex-1">
                    <div className="p-3 pt-2">{sidebarNav}</div>
                </ScrollArea>
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">{renderContent()}</div>
        </div>
    );

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            {children ? <DialogTrigger asChild>{children}</DialogTrigger> : null}
            <DialogContent
                aria-describedby={undefined}
                className={cn(
                    // 覆盖 DialogContent 默认的 grid/gap/padding，改为 flex 列布局，
                    // 让内部 body 拿到确定高度（否则 grid auto 行会按内容撑高，ScrollArea 失效）。
                    "flex flex-col gap-0 overflow-hidden p-0",
                    // 移动端全屏；桌面端是「居中大弹窗」——按视口留白（92vw / 86vh），
                    // 四周可见背景与圆角，不铺满整屏（参考 Notion Explore plans）。
                    "h-[100dvh] w-full max-w-full rounded-none border-0 pt-safe pb-safe",
                    "md:h-[86vh] md:max-h-[760px] md:w-[92vw] md:max-w-[1120px] md:rounded-xl md:border",
                )}
            >
                {isMobile ? MobileBody : DesktopBody}
            </DialogContent>
        </Dialog>
    );
};
