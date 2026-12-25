import {
  type PluginApiIncompatibility,
  useTranslation,
  useUploadFile,
} from "@kn/common";
import {
  AlertCircleIcon,
  AlertTriangle,
  CheckCircleIcon,
  Loader2Icon,
  MoreVerticalIcon,
  Package,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
} from "@kn/icon";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  Input,
  Skeleton,
  cn,
} from "@kn/ui";
import React, { useMemo, useState } from "react";
import { PluginIcon } from "./PluginIcon";
import {
  getPluginInstallState,
  isPluginUpdateAvailable,
  PluginRecord,
  PluginVersionRecord,
} from "./plugin-model";

interface InstalledPluginsPanelProps {
  plugins: PluginVersionRecord[];
  loading: boolean;
  error?: string;
  refreshing: boolean;
  loadedPluginNames: ReadonlySet<string>;
  incompatiblePlugins: readonly PluginApiIncompatibility[];
  pendingUpdateId?: string;
  pendingUninstallId?: string;
  onRefresh: () => void;
  onRetry: () => void;
  onBrowse: () => void;
  onNavigate: (plugin: PluginVersionRecord) => void;
  onUpdate: (plugin: PluginVersionRecord) => void;
  onUninstall: (plugin: PluginVersionRecord) => void;
}

const pluginKey = (plugin: PluginVersionRecord) =>
  String(plugin.id ?? plugin.subjectId ?? plugin.pluginKey ?? plugin.name);

/**
 * The Installed tab. Keeps the install-state, update and uninstall actions
 * that used to live in the hub's left sidebar, but presents them as a
 * full-width list so the market's Discover surface can use the whole pane.
 */
export const InstalledPluginsPanel: React.FC<InstalledPluginsPanelProps> = ({
  plugins,
  loading,
  error,
  refreshing,
  loadedPluginNames,
  incompatiblePlugins,
  pendingUpdateId,
  pendingUninstallId,
  onRefresh,
  onRetry,
  onBrowse,
  onNavigate,
  onUpdate,
  onUninstall,
}) => {
  const { t } = useTranslation();
  const { usePath } = useUploadFile();
  const resolveUrl = usePath;
  const [keyword, setKeyword] = useState("");

  const filteredPlugins = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    if (!query) return plugins;
    return plugins.filter((plugin) =>
      [plugin.name, plugin.description, plugin.developer]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query)),
    );
  }, [keyword, plugins]);

  return (
    <div className="mx-auto w-full max-w-6xl px-4 pb-10 pt-3 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[15px] font-semibold leading-[22px]">
            {t("pluginHub.sidebar.title")}
          </h2>
          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px text-[10px] font-medium tabular-nums text-muted-foreground">
            {plugins.length}
          </span>
        </div>
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-9 rounded-lg border-border/70 bg-muted/30 pl-8 text-xs shadow-none"
              placeholder={t("pluginHub.sidebar.search")}
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-9 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t("pluginHub.sidebar.refresh")}
          >
            <RefreshCwIcon
              className={cn("size-3.5", refreshing && "animate-spin")}
            />
            <span className="hidden sm:inline">
              {t("pluginHub.sidebar.refresh")}
            </span>
          </Button>
        </div>
      </div>

      <div className="mt-4">
        {loading ? (
          <div className="space-y-2" aria-label={t("pluginHub.sidebar.title")}>
            {Array.from({ length: 5 }).map((_, index) => (
              <div
                key={index}
                className="flex items-center gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
              >
                <Skeleton className="size-10 shrink-0 rounded-xl" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3.5 w-2/5" />
                  <Skeleton className="h-3 w-4/5" />
                </div>
                <Skeleton className="h-8 w-16 rounded-lg" />
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex min-h-56 flex-col items-center justify-center gap-3 px-4 text-center">
            <div className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <AlertCircleIcon className="size-5" />
            </div>
            <p className="text-sm font-medium">
              {t("pluginHub.sidebar.loadFailed")}
            </p>
            <Button
              variant="outline"
              size="sm"
              className="h-9"
              onClick={onRetry}
            >
              {t("pluginHub.sidebar.retry")}
            </Button>
          </div>
        ) : filteredPlugins.length === 0 ? (
          keyword ? (
            <Empty
              title={t("pluginHub.sidebar.noResults", { query: keyword })}
              icon={<Package className="size-5" />}
            />
          ) : (
            <Empty
              title={t("pluginHub.sidebar.empty")}
              desc={t("pluginHub.sidebar.emptyDesc")}
              icon={<Package className="size-5" />}
              button={
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-1"
                  onClick={onBrowse}
                >
                  {t("pluginHub.sidebar.browse")}
                </Button>
              }
            />
          )
        ) : (
          <div className="space-y-2">
            {filteredPlugins.map((plugin) => {
              const id = pluginKey(plugin);
              const installState = getPluginInstallState(
                {
                  ...(plugin as PluginRecord),
                  installeddVersions: [plugin],
                },
                loadedPluginNames,
                incompatiblePlugins,
              );
              const updateAvailable = isPluginUpdateAvailable(plugin);
              const updating = pendingUpdateId === id;
              const uninstalling = pendingUninstallId === id;
              const pending = updating || uninstalling;
              const statusKey = installState.disabled
                ? "disabled"
                : installState.incompatible
                  ? "incompatible"
                  : installState.active
                    ? "active"
                    : "installed";

              return (
                <div
                  key={id}
                  className="group flex min-w-0 items-center gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 transition-colors hover:bg-muted/40"
                >
                  <PluginIcon
                    src={plugin.icon ? resolveUrl(plugin.icon) : undefined}
                    name={plugin.name}
                    className="size-10 shrink-0 rounded-xl"
                  />
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => onNavigate(plugin)}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium">
                        {plugin.name}
                      </span>
                      {plugin.version && (
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          v{plugin.version}
                        </span>
                      )}
                    </span>
                    <p className="min-w-0 truncate text-xs text-muted-foreground">
                      {plugin.description}
                    </p>
                  </button>

                  <span
                    className={cn(
                      "hidden shrink-0 items-center gap-1 text-[11px] font-medium sm:inline-flex",
                      statusKey === "active" &&
                        "text-green-600 dark:text-green-400",
                      statusKey === "disabled" &&
                        "text-orange-600 dark:text-orange-400",
                      statusKey === "incompatible" &&
                        "text-amber-600 dark:text-amber-400",
                      statusKey === "installed" && "text-muted-foreground",
                    )}
                    title={
                      installState.incompatible
                        ? t("pluginHub.sidebar.incompatibleHint")
                        : undefined
                    }
                  >
                    {installState.incompatible ? (
                      <AlertTriangle className="size-3" />
                    ) : (
                      <CheckCircleIcon className="size-3" />
                    )}
                    {t(`pluginHub.sidebar.${statusKey}`)}
                  </span>

                  {updateAvailable && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 shrink-0 rounded-lg px-2.5 text-xs"
                      disabled={pending}
                      onClick={() => onUpdate(plugin)}
                    >
                      {updating && (
                        <Loader2Icon className="mr-1 size-3.5 animate-spin" />
                      )}
                      {updating
                        ? t("pluginHub.sidebar.updating")
                        : t("pluginHub.sidebar.update")}
                    </Button>
                  )}

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0 text-muted-foreground"
                        disabled={pending}
                        aria-label={t("pluginHub.sidebar.moreActions", {
                          name: plugin.name,
                        })}
                      >
                        {pending ? (
                          <Loader2Icon className="size-4 animate-spin" />
                        ) : (
                          <MoreVerticalIcon className="size-4" />
                        )}
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-40">
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onSelect={() => onUninstall(plugin)}
                      >
                        <Trash2Icon className="mr-2 size-4" />
                        {t("pluginHub.sidebar.uninstall")}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
