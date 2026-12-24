import React, { useContext, useMemo, useState } from "react";
import {
    AppContext,
    GlobalState,
    usePluginState,
    useSelector,
    useTranslation,
    type PluginManagementEntry,
} from "@kn/common";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Badge,
    Button,
    toast,
} from "@kn/ui";
import { Puzzle, Trash2 } from "@kn/icon";

export interface LocalPluginManagerProps {
    /** Render the section heading; Settings already supplies one above the body. */
    showHeader?: boolean;
    /** Show the "marketplace needs sign-in" note when signed out. */
    showMarketplaceHint?: boolean;
}

/**
 * Locally installed plugins, available without an account or network.
 *
 * The plugin bundle store already keeps the code; this surface only reads the
 * authoritative active registry and lets the user remove a local plugin. The
 * marketplace stays an optional cloud feature (the Shop route renders this view
 * when signed out).
 */
export const LocalPluginManager: React.FC<LocalPluginManagerProps> = ({
    showHeader = true,
    showMarketplaceHint = false,
}) => {
    const { pluginManager } = useContext(AppContext);
    const { pluginVersion } = usePluginState();
    const { t } = useTranslation();
    const signedIn = useSelector((state: GlobalState) => Boolean(state.userInfo?.id));
    const [pending, setPending] = useState<PluginManagementEntry | null>(null);

    const entries = useMemo(
        () => (pluginManager?.getPluginEntries() ?? [])
            .filter((entry) => entry.source !== "system")
            .sort((left, right) => left.name.localeCompare(right.name)),
        // Registry changes bump pluginVersion; getPluginEntries itself is not reactive.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [pluginManager, pluginVersion],
    );

    const sourceLabel = (source: PluginManagementEntry["source"]): string => {
        if (source === "dev") {
            return t("pluginHub.local.source.dev", { defaultValue: "本地开发" });
        }
        if (source === "installed") {
            return t("pluginHub.local.source.installed", { defaultValue: "市场安装" });
        }
        return t("pluginHub.local.source.system", { defaultValue: "内置" });
    };

    const confirmUninstall = () => {
        if (!pluginManager || !pending) return;
        const uninstalled = pluginManager.uninstallPlugin(pending.name);
        if (uninstalled) {
            toast.success(t("pluginHub.uninstall.success", { defaultValue: "插件已卸载" }));
        } else {
            toast.error(t("pluginHub.uninstall.failed", { defaultValue: "卸载失败，请重试" }));
        }
        setPending(null);
    };

    return (
        <div className="space-y-4">
            {showHeader && (
                <div>
                    <h2 className="text-lg font-semibold">
                        {t("settings.localPlugins.title", { defaultValue: "本地插件" })}
                    </h2>
                    <p className="mt-1 text-sm text-muted-foreground">
                        {t("settings.localPlugins.desc", {
                            defaultValue: "已安装在当前设备上的插件；无需登录即可使用和管理。",
                        })}
                    </p>
                </div>
            )}

            {entries.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
                    <div>{t("pluginHub.local.empty", { defaultValue: "还没有安装本地插件" })}</div>
                    <div className="mt-1 text-xs">
                        {t("pluginHub.local.emptyHint", {
                            defaultValue: "登录后可从插件市场安装，或通过插件开发台安装本地构建。",
                        })}
                    </div>
                </div>
            ) : (
                <div className="space-y-2">
                    {entries.map((entry) => (
                        <div
                            key={entry.pluginKey}
                            className="flex items-center gap-3 rounded-lg border border-border/70 p-3"
                        >
                            <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                                <Puzzle className="size-4" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 items-center gap-2">
                                    <span className="truncate text-sm font-medium">{entry.name}</span>
                                    <Badge variant="secondary" className="shrink-0 text-[10px]">
                                        {sourceLabel(entry.source)}
                                    </Badge>
                                    {entry.desktopOnly && (
                                        <Badge variant="outline" className="shrink-0 text-[10px]">
                                            {t("pluginHub.local.desktopOnly", { defaultValue: "桌面" })}
                                        </Badge>
                                    )}
                                </div>
                                <div className="truncate text-xs text-muted-foreground">
                                    {entry.pluginKey}
                                    {entry.version ? ` · ${entry.version}` : ""}
                                </div>
                            </div>
                            {pluginManager?.isPluginRemovable(entry.name) && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="shrink-0 text-muted-foreground hover:text-destructive"
                                    onClick={() => setPending(entry)}
                                >
                                    <Trash2 className="mr-1 size-3.5" />
                                    {t("pluginHub.sidebar.uninstall", { defaultValue: "卸载" })}
                                </Button>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {showMarketplaceHint && !signedIn && (
                <p className="text-xs text-muted-foreground">
                    {t("pluginHub.local.marketplaceRequiresLogin", {
                        defaultValue: "插件市场需要登录；本地已安装插件仍可离线管理和使用。",
                    })}
                </p>
            )}

            <AlertDialog
                open={Boolean(pending)}
                onOpenChange={(open) => {
                    if (!open) setPending(null);
                }}
            >
                <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-md">
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {t("pluginHub.uninstall.title", { defaultValue: "卸载插件" })}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {t("pluginHub.local.uninstallDesc", {
                                name: pending?.name ?? "",
                                defaultValue: "卸载 {{name}}？插件将从本机移除，重启后不会加载。",
                            })}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter className="gap-2 sm:gap-2">
                        <AlertDialogCancel className="h-11 sm:h-10">
                            {t("pluginHub.uninstall.cancel", { defaultValue: "取消" })}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            className="h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90 sm:h-10"
                            onClick={(event) => {
                                event.preventDefault();
                                confirmUninstall();
                            }}
                        >
                            <Trash2 className="mr-2 size-4" />
                            {t("pluginHub.uninstall.confirm", { defaultValue: "卸载" })}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
};
