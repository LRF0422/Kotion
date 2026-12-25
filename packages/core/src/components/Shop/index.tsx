import {
  AppContext,
  APIS,
  event,
  getApiErrorMessage,
  GlobalState,
  PLUGIN_CHANGED,
  Outlet,
  useApi,
  useLocation,
  useNavigator,
  usePluginState,
  useSelector,
  useTranslation,
} from "@kn/common";
import { AlertCircle, Loader2, Trash2 } from "@kn/icon";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  toast,
} from "@kn/ui";
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { InstalledPluginsPanel } from "./InstalledPluginsPanel";
import { LocalPluginManager } from "./LocalPluginManager";
import { PluginMarketHead, type PluginMarketTab } from "./PluginMarketHead";
import {
  isPluginUpdateAvailable,
  PluginVersionRecord,
  pluginRuntimeIdentity,
} from "./plugin-model";

/**
 * Plugin hub route. Signed-out users get the local, offline plugin list; the
 * marketplace (and its server calls) is an optional cloud feature and only
 * mounts after an account is present.
 */
export const PluginHub: React.FC = () => {
  const signedIn = useSelector((state: GlobalState) => Boolean(state.userInfo?.id));
  if (signedIn) return <Shop />;
  return (
    <div className="h-full w-full overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-3xl p-6">
        <LocalPluginManager showMarketplaceHint />
      </div>
    </div>
  );
};

const pluginVersionKey = (plugin: PluginVersionRecord) =>
  String(plugin.id ?? plugin.subjectId ?? plugin.pluginKey ?? plugin.name);

export const Shop: React.FC = () => {
  const { t } = useTranslation();
  const navigator = useNavigator();
  const location = useLocation();
  const { pluginManager } = useContext(AppContext);
  const { loadedPluginNames, incompatiblePlugins } = usePluginState();

  const [installedPlugins, setInstalledPlugins] = useState<
    PluginVersionRecord[]
  >([]);
  const [installedLoading, setInstalledLoading] = useState(true);
  const [installedError, setInstalledError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  const [pendingUpdateId, setPendingUpdateId] = useState<string>();
  const [pendingUninstallId, setPendingUninstallId] = useState<string>();
  const [pluginToUninstall, setPluginToUninstall] =
    useState<PluginVersionRecord>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const suppressNextPluginEventRef = useRef(false);

  const currentPluginId = useMemo(() => {
    const match = /^\/plugin-hub\/([^/]+)/.exec(location.pathname);
    return match?.[1];
  }, [location.pathname]);

  const activeTab: PluginMarketTab =
    !currentPluginId &&
    new URLSearchParams(location.search).get("tab") === "installed"
      ? "installed"
      : "discover";

  const loadInstalled = useCallback(async (background = false) => {
    if (!background) setInstalledLoading(true);
    setInstalledError(undefined);
    try {
      const response = await useApi(APIS.GET_INSTALLED_PLUGINS);
      setInstalledPlugins(response.data ?? []);
    } catch (error) {
      setInstalledError(error instanceof Error ? error.message : "load-failed");
    } finally {
      if (!background) setInstalledLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInstalled();
  }, [loadInstalled]);

  useEffect(() => {
    const handlePluginChange = () => {
      if (suppressNextPluginEventRef.current) {
        suppressNextPluginEventRef.current = false;
        return;
      }
      void loadInstalled(true);
    };
    event.on(PLUGIN_CHANGED, handlePluginChange);
    return () => {
      event.off(PLUGIN_CHANGED, handlePluginChange);
    };
  }, [loadInstalled]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [location.pathname, location.search]);

  const navigateToPlugin = useCallback(
    (plugin: PluginVersionRecord) => {
      if (!plugin.subjectId) return;
      navigator.go({ to: `/plugin-hub/${plugin.subjectId}` });
    },
    [navigator],
  );

  const browseMarketplace = useCallback(() => {
    navigator.go({ to: "/plugin-hub" });
  }, [navigator]);

  const selectTab = useCallback(
    (tab: PluginMarketTab) => {
      navigator.go({
        to: tab === "installed" ? "/plugin-hub?tab=installed" : "/plugin-hub",
      });
    },
    [navigator],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      pluginManager?.clearPluginCache();
      await loadInstalled(true);
      suppressNextPluginEventRef.current = true;
      event.emit(PLUGIN_CHANGED, { source: "refresh" });
    } finally {
      setRefreshing(false);
    }
  }, [loadInstalled, pluginManager]);

  const handleUpdate = useCallback(
    async (plugin: PluginVersionRecord) => {
      if (!plugin.id) return;
      const key = pluginVersionKey(plugin);
      setPendingUpdateId(key);
      try {
        // silent: the failure toast below already carries the backend's reason.
        await useApi(APIS.UPDATE_PLUGIN, { versionId: plugin.id }, undefined, undefined, true);
        pluginManager?.clearPluginCache();
        await loadInstalled(true);
        suppressNextPluginEventRef.current = true;
        event.emit(PLUGIN_CHANGED, { source: "update" });
        toast.success(t("pluginHub.update.success"));
      } catch (error) {
        toast.error(getApiErrorMessage(error, t("pluginHub.update.failed")));
      } finally {
        setPendingUpdateId(undefined);
      }
    },
    [loadInstalled, pluginManager, t],
  );

  const confirmUninstall = useCallback(async () => {
    if (!pluginToUninstall?.id) return;
    const key = pluginVersionKey(pluginToUninstall);
    setPendingUninstallId(key);
    try {
      // silent: the failure toast below already carries the backend's reason.
      await useApi(APIS.UNINSTALL_PLUGIN, { versionId: pluginToUninstall.id }, undefined, undefined, true);
      pluginManager?.uninstallPlugin(pluginRuntimeIdentity(pluginToUninstall));
      await loadInstalled(true);
      suppressNextPluginEventRef.current = true;
      event.emit(PLUGIN_CHANGED, { source: "uninstall" });
      toast.success(t("pluginHub.uninstall.success"));
      setPluginToUninstall(undefined);
    } catch (error) {
      toast.error(getApiErrorMessage(error, t("pluginHub.uninstall.failed")));
    } finally {
      setPendingUninstallId(undefined);
    }
  }, [loadInstalled, pluginManager, pluginToUninstall, t]);

  const installedHasUpdate = useMemo(
    () => installedPlugins.some(isPluginUpdateAvailable),
    [installedPlugins],
  );

  const uninstalling = Boolean(
    pluginToUninstall &&
    pendingUninstallId === pluginVersionKey(pluginToUninstall),
  );

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-background">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        {currentPluginId ? (
          <Outlet />
        ) : (
          <>
            <PluginMarketHead
              activeTab={activeTab}
              installedCount={installedPlugins.length}
              installedHasUpdate={installedHasUpdate}
              onTabChange={selectTab}
            />
            {activeTab === "installed" ? (
              <InstalledPluginsPanel
                plugins={installedPlugins}
                loading={installedLoading}
                error={installedError}
                refreshing={refreshing}
                loadedPluginNames={loadedPluginNames}
                incompatiblePlugins={incompatiblePlugins}
                pendingUpdateId={pendingUpdateId}
                pendingUninstallId={pendingUninstallId}
                onRefresh={handleRefresh}
                onRetry={() => void loadInstalled()}
                onBrowse={browseMarketplace}
                onNavigate={navigateToPlugin}
                onUpdate={handleUpdate}
                onUninstall={setPluginToUninstall}
              />
            ) : (
              <Outlet />
            )}
          </>
        )}
      </div>

      <AlertDialog
        open={Boolean(pluginToUninstall)}
        onOpenChange={(open) => {
          if (!open && !uninstalling) setPluginToUninstall(undefined);
        }}
      >
        <AlertDialogContent className="max-w-[calc(100vw-2rem)] sm:max-w-md">
          <AlertDialogHeader>
            <div className="mb-2 flex items-start gap-3">
              <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-destructive">
                <AlertCircle className="size-5" />
              </div>
              <div className="min-w-0 flex-1">
                <AlertDialogTitle>
                  {t("pluginHub.uninstall.title")}
                </AlertDialogTitle>
                <AlertDialogDescription className="mt-1">
                  {t("pluginHub.uninstall.warning")}
                </AlertDialogDescription>
              </div>
            </div>
          </AlertDialogHeader>
          <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-sm leading-relaxed">
            {t("pluginHub.uninstall.description", {
              name:
                pluginToUninstall?.name ?? t("pluginHub.detail.unavailable"),
            })}
          </div>
          <AlertDialogFooter className="gap-2 sm:gap-2">
            <AlertDialogCancel disabled={uninstalling} className="h-11 sm:h-10">
              {t("pluginHub.uninstall.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className="h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90 sm:h-10"
              disabled={uninstalling}
              onClick={(event) => {
                event.preventDefault();
                void confirmUninstall();
              }}
            >
              {uninstalling ? (
                <Loader2 className="mr-2 size-4 animate-spin" />
              ) : (
                <Trash2 className="mr-2 size-4" />
              )}
              {uninstalling
                ? t("pluginHub.uninstall.pending")
                : t("pluginHub.uninstall.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
