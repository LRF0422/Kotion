import {
  AlertTriangle,
  BoxIcon,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  DownloadIcon,
  ExternalLink,
  Github,
  LayoutGrid,
  List,
  Loader2,
  Monitor,
  SearchIcon,
  SlidersHorizontal,
  Star,
  X,
} from "@kn/icon";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  cn,
} from "@kn/ui";
import React, {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AppContext,
  APIS,
  PLUGIN_CHANGED,
  event,
  logger,
  useApi,
  useDebounce,
  useNavigator,
  usePluginState,
  useTranslation,
  useUploadFile,
} from "@kn/common";
import { PluginIcon } from "../PluginIcon";
import {
  enumValue,
  getPluginInstallState,
  isDesktopOnlyPlugin,
  isHttpUrl,
  PluginRecord,
  toFiniteNumber,
  toRemotePluginDescriptor,
} from "../plugin-model";

/** True when running inside the Electron shell (desktop capabilities present). */
const isDesktopHost =
  typeof window !== "undefined" && Boolean((window as any).knDesktop);

const CATEGORIES = ["All", "App", "Feature", "Connector"] as const;
type SortKey = "relevance" | "popular" | "recent" | "rating";
type ViewMode = "grid" | "list";
const PAGE_SIZE = 12;
const RECENT_LIMIT = 8;
const VIEW_STORAGE_KEY = "kn:marketplace-view";
const RECENT_HIDDEN_KEY = "kn:plugin-market:recent-hidden";
const RECENT_COLLAPSED_KEY = "kn:plugin-market:recent-collapsed";

const readFlag = (key: string) => {
  try {
    return typeof window !== "undefined" && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

const writeFlag = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Storage is optional; the in-memory state still works.
  }
};

/** 1234 -> 1.2k, so the meta row stays a single compact line. */
const formatCount = (n?: number) => {
  const value = n ?? 0;
  if (value < 1000) return String(value);
  if (value < 1_000_000)
    return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
};

const pluginCreatedAt = (plugin: PluginRecord) => {
  const raw =
    plugin.createTime ??
    plugin.createdAt ??
    plugin.updateTime ??
    plugin.updatedAt;
  const time = raw ? new Date(raw).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
};

const pluginVersionLabel = (plugin: PluginRecord) =>
  plugin.currentVersion?.version ?? plugin.currentVersionNumber;

interface PluginMetaProps {
  version?: string;
  rating?: number | string;
  downloads?: number | string;
}

/** Version, downloads and rating in the compact DSH card style. */
const PluginMeta: React.FC<PluginMetaProps> = ({
  version,
  rating,
  downloads,
}) => {
  const parts: React.ReactNode[] = [];
  if (version) parts.push(<span key="version">v{version}</span>);
  parts.push(
    <span key="downloads" className="inline-flex items-center gap-0.5">
      <DownloadIcon className="size-3" />
      {formatCount(toFiniteNumber(downloads))}
    </span>,
  );
  parts.push(
    <span key="rating" className="inline-flex items-center gap-0.5">
      <Star className="size-3" />
      {toFiniteNumber(rating).toFixed(1)}
    </span>,
  );

  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] leading-[18px] text-muted-foreground">
      {parts.map((part, index) => (
        <React.Fragment key={index}>
          {index > 0 && <span aria-hidden="true">·</span>}
          {part}
        </React.Fragment>
      ))}
    </span>
  );
};

interface InstallButtonProps {
  installed: boolean;
  active: boolean;
  incompatible: boolean;
  installing: boolean;
  onInstall: () => void;
  installLabel: string;
  installedLabel: string;
  activeLabel: string;
  incompatibleLabel: string;
  incompatibleHint: string;
  /** Plugin needs desktop capabilities and this is the web app. */
  desktopOnlyBlocked?: boolean;
  desktopOnlyLabel: string;
  compact?: boolean;
}

const InstallButton: React.FC<InstallButtonProps> = ({
  installed,
  active,
  incompatible,
  installing,
  onInstall,
  installLabel,
  installedLabel,
  activeLabel,
  incompatibleLabel,
  incompatibleHint,
  desktopOnlyBlocked,
  desktopOnlyLabel,
  compact,
}) => {
  const height = compact ? "h-7" : "h-8";
  if (desktopOnlyBlocked) {
    return (
      <Badge
        variant="outline"
        className={cn(
          "shrink-0 gap-1 px-2 text-[11px] font-medium text-muted-foreground",
          height,
        )}
      >
        <Monitor className="size-3.5" />
        {desktopOnlyLabel}
      </Badge>
    );
  }
  if (installed) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-lg font-medium",
          height,
          compact ? "px-1.5 text-[11px]" : "px-2 text-xs",
          active && "text-green-600 dark:text-green-400",
          incompatible && "text-amber-600 dark:text-amber-400",
          !active && !incompatible && "text-muted-foreground",
        )}
        title={incompatible ? incompatibleHint : undefined}
        aria-label={incompatible ? incompatibleHint : undefined}
      >
        {incompatible ? (
          <AlertTriangle className="size-3.5" />
        ) : (
          <Check className="size-3.5" />
        )}
        {incompatible
          ? incompatibleLabel
          : active
            ? activeLabel
            : installedLabel}
      </span>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      className={cn(
        "shrink-0 gap-1.5 rounded-lg px-3 text-xs font-medium",
        compact && "h-7 px-2.5 text-[11px]",
        !compact && height,
      )}
      disabled={installing}
      onClick={(e) => {
        e.stopPropagation();
        onInstall();
      }}
    >
      {installing && <Loader2 className="size-3.5 animate-spin" />}
      <span>{installLabel}</span>
    </Button>
  );
};

const RepositoryMark: React.FC<{
  plugin: PluginRecord;
  label: string;
}> = ({ plugin, label }) => {
  const repoUrl = isHttpUrl(plugin.gitPath) ? plugin.gitPath : undefined;
  if (!repoUrl) return null;
  const Icon = repoUrl.toLowerCase().includes("github.com")
    ? Github
    : ExternalLink;
  return (
    <a
      href={repoUrl}
      target="_blank"
      rel="noreferrer"
      aria-label={`${plugin.name} — ${label}`}
      title={label}
      onClick={(event) => event.stopPropagation()}
      className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
    >
      <Icon className="size-3.5" />
    </a>
  );
};

interface TagPillProps {
  children: React.ReactNode;
  onClick?: () => void;
  title?: string;
}

const TagPill: React.FC<TagPillProps> = ({ children, onClick, title }) => {
  const className =
    "inline-flex h-5 items-center rounded-full border border-border/70 px-2 text-[11px] font-medium leading-none text-muted-foreground";
  if (onClick) {
    return (
      <button
        type="button"
        title={title}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
        className={cn(
          className,
          "transition-colors hover:border-foreground/30 hover:text-foreground",
        )}
      >
        {children}
      </button>
    );
  }
  return (
    <span className={className} title={title}>
      {children}
    </span>
  );
};

interface CardProps extends InstallButtonProps {
  plugin: PluginRecord;
  iconUrl?: string;
  onOpen: () => void;
  repositoryLabel: string;
  onSelectCategory?: (category: string) => void;
}

const PluginCard: React.FC<CardProps> = ({
  plugin,
  iconUrl,
  onOpen,
  repositoryLabel,
  onSelectCategory,
  ...install
}) => {
  const category = enumValue(plugin.category);
  const tags = (plugin.tags ?? []).filter(
    (tag) =>
      Boolean(tag) &&
      tag.toLowerCase() !== (category?.toLowerCase() ?? ""),
  );
  const shownTags = tags.slice(0, 2);
  const hiddenTagCount = tags.length - shownTags.length;
  const version = pluginVersionLabel(plugin);
  const developer = plugin.developer ?? plugin.maintainer;
  const desktopOnly = isDesktopOnlyPlugin(plugin);

  return (
    <article
      role="button"
      tabIndex={0}
      aria-label={plugin.name}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-[20px] border border-border/60 bg-muted/30 p-3.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium" title={plugin.name}>
              {plugin.name}
            </span>
            <RepositoryMark plugin={plugin} label={repositoryLabel} />
          </div>
          {(developer || iconUrl) && (
            <div className="mt-1 flex min-w-0 items-center gap-1.5">
              <PluginIcon
                src={iconUrl}
                name={plugin.name}
                className="size-4 rounded-full border-0 bg-transparent [&>span]:text-[8px]"
              />
              {developer && (
                <span
                  className="truncate text-[11px] leading-[18px] text-muted-foreground"
                  title={developer}
                >
                  {developer}
                </span>
              )}
            </div>
          )}
          <div className="mt-0.5">
            <PluginMeta
              version={version}
              rating={plugin.rating}
              downloads={plugin.downloads}
            />
          </div>
        </div>
        <div className="flex shrink-0 items-start">
          <InstallButton {...install} />
        </div>
      </div>

      {plugin.description && (
        <p
          className="line-clamp-5 text-xs leading-[18px] text-muted-foreground"
          title={plugin.description}
        >
          {plugin.description}
        </p>
      )}

      {(desktopOnly || category || tags.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {desktopOnly && (
            <TagPill>
              <Monitor className="mr-1 size-3" />
              {install.desktopOnlyLabel}
            </TagPill>
          )}
          {category && (
            <TagPill
              title={category}
              onClick={
                onSelectCategory
                  ? () => onSelectCategory(category)
                  : undefined
              }
            >
              {category}
            </TagPill>
          )}
          {shownTags.map((tag) => (
            <TagPill key={tag} title={tag}>
              {tag}
            </TagPill>
          ))}
          {hiddenTagCount > 0 && (
            <span className="text-[11px] text-muted-foreground">
              +{hiddenTagCount}
            </span>
          )}
        </div>
      )}
    </article>
  );
};

const RecentTile: React.FC<CardProps> = ({
  plugin,
  iconUrl,
  onOpen,
  repositoryLabel,
  onSelectCategory: _onSelectCategory,
  ...install
}) => (
  <article
    role="button"
    tabIndex={0}
    aria-label={plugin.name}
    onClick={onOpen}
    onKeyDown={(event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onOpen();
      }
    }}
    className="flex h-[128px] w-full cursor-pointer flex-col justify-between gap-2 overflow-hidden rounded-2xl border border-border/60 bg-muted/30 p-3 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
  >
    <div className="flex min-w-0 items-center gap-2.5">
      <PluginIcon
        src={iconUrl}
        name={plugin.name}
        className="size-10 shrink-0 rounded-xl"
      />
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="truncate text-sm font-medium" title={plugin.name}>
          {plugin.name}
        </span>
        <RepositoryMark plugin={plugin} label={repositoryLabel} />
      </div>
      <InstallButton {...install} compact />
    </div>
    {plugin.description && (
      <p
        className="line-clamp-3 text-xs leading-[18px] text-muted-foreground"
        title={plugin.description}
      >
        {plugin.description}
      </p>
    )}
  </article>
);

interface MasonryGridProps {
  items: PluginRecord[];
  render: (plugin: PluginRecord, index: number) => React.ReactNode;
}

/**
 * Column masonry, matching the market reference's card wall: cards stack
 * independently per column instead of leaving a gap under every short card
 * when one long description makes a whole CSS grid row tall. Cards keep their
 * rank order as they move into a column (`index % columns`).
 */
const MasonryGrid: React.FC<MasonryGridProps> = ({ items, render }) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(3);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const apply = () => {
      const width = root.clientWidth;
      setColumns(width >= 1024 ? 3 : width >= 640 ? 2 : 1);
    };
    apply();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", apply);
      return () => window.removeEventListener("resize", apply);
    }
    const observer = new ResizeObserver(apply);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const layoutColumns = Math.min(columns, Math.max(1, items.length));

  return (
    <div ref={rootRef} className="flex items-start gap-3">
      {Array.from({ length: layoutColumns }).map((_, column) => (
        <div key={column} className="flex min-w-0 flex-1 flex-col gap-3">
          {items.map((item, index) =>
            index % layoutColumns === column ? render(item, index) : null,
          )}
        </div>
      ))}
    </div>
  );
};

const PluginRow: React.FC<CardProps> = ({
  plugin,
  iconUrl,
  onOpen,
  repositoryLabel,
  onSelectCategory,
  ...install
}) => {
  const category = enumValue(plugin.category);
  const version = pluginVersionLabel(plugin);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={plugin.name}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className="flex cursor-pointer items-center gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <PluginIcon
        src={iconUrl}
        name={plugin.name}
        className="size-10 shrink-0 rounded-xl"
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium" title={plugin.name}>
            {plugin.name}
          </span>
          <RepositoryMark plugin={plugin} label={repositoryLabel} />
          {category && (
            <TagPill
              title={category}
              onClick={
                onSelectCategory
                  ? () => onSelectCategory(category)
                  : undefined
              }
            >
              {category}
            </TagPill>
          )}
        </div>
        <p
          className="truncate text-xs text-muted-foreground"
          title={plugin.description}
        >
          {plugin.description}
        </p>
      </div>
      <div className="hidden shrink-0 sm:block">
        <PluginMeta
          version={version}
          rating={plugin.rating}
          downloads={plugin.downloads}
        />
      </div>
      <div className="shrink-0">
        <InstallButton {...install} />
      </div>
    </div>
  );
};

export const Marketplace: React.FC = () => {
  const { usePath } = useUploadFile();
  // Plain URL resolver (not a hook) — aliased so it can be called per plugin in loops.
  const resolveUrl = usePath;
  const navigator = useNavigator();
  const { t } = useTranslation();
  const { pluginManager } = useContext(AppContext);

  const [rawPlugins, setRawPlugins] = useState<PluginRecord[]>([]);
  const [catalogTotal, setCatalogTotal] = useState(0);
  const [selectCategory, setSelectCategory] = useState<string>("All");
  const [keyword, setKeyword] = useState("");
  const [sort, setSort] = useState<SortKey>("popular");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [view, setView] = useState<ViewMode>(() =>
    typeof window !== "undefined" &&
    localStorage.getItem(VIEW_STORAGE_KEY) === "list"
      ? "list"
      : "grid",
  );
  const [recentHidden, setRecentHidden] = useState(() =>
    readFlag(RECENT_HIDDEN_KEY),
  );
  const [recentCollapsed, setRecentCollapsed] = useState(() =>
    readFlag(RECENT_COLLAPSED_KEY),
  );
  const [recentScroll, setRecentScroll] = useState({
    left: false,
    right: false,
  });
  const searchRef = useRef<HTMLInputElement>(null);
  const recentRowRef = useRef<HTMLDivElement>(null);

  const [installing, setInstalling] = useState(false);
  const [installingPluginId, setInstallingPluginId] = useState<string>();
  const [showLoading, setShowLoading] = useState(false);
  const [refetchKey, setRefetchKey] = useState(0);

  // Runtime state for "Active" badge on loaded plugins
  const { loadedPluginNames, incompatiblePlugins, pluginVersion } =
    usePluginState();

  const debouncedKeyword = useDebounce(keyword, { wait: 300 });

  const changeView = useCallback((next: ViewMode) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {}
  }, []);

  // Server fetch: only the proven params (category + a generous pageSize).
  // Keyword search and sort are applied client-side below so they always work
  // regardless of backend support. NOTE: pageSize:200 ceiling — if the catalog
  // grows beyond this, switch to server-side search.
  useEffect(() => {
    const loadingTimer = setTimeout(() => setShowLoading(true), 300);
    useApi(APIS.GET_PLUGIN_LIST, {
      pageSize: 200,
      category:
        selectCategory === "All" ? null : selectCategory.toLocaleUpperCase(),
    })
      .then((res) => {
        const records = res.data?.records ?? [];
        setRawPlugins(records);
        if (selectCategory === "All") {
          const total = Number(
            (res.data as { total?: unknown } | undefined)?.total,
          );
          setCatalogTotal(
            Number.isFinite(total) && total >= records.length
              ? total
              : records.length,
          );
        }
      })
      .finally(() => {
        clearTimeout(loadingTimer);
        setShowLoading(false);
      });
  }, [selectCategory, pluginVersion, refetchKey]);

  // Single refetch mechanism on plugin changes (install / uninstall / update)
  useEffect(() => {
    const handlePluginChange = () => setRefetchKey((k) => k + 1);
    event.on(PLUGIN_CHANGED, handlePluginChange);
    return () => {
      event.off(PLUGIN_CHANGED, handlePluginChange);
    };
  }, []);

  // "/" focuses search, Escape clears it — store-style keyboard affordance.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Client-side keyword filter + sort — the reliable source of truth.
  const filtered = useMemo(() => {
    const q = debouncedKeyword.trim().toLowerCase();
    let list = rawPlugins;
    if (q) {
      list = list.filter((p) =>
        [
          p.name,
          p.description,
          p.developer,
          p.maintainer,
          enumValue(p.category),
        ]
          .filter(Boolean)
          .some((s) => String(s).toLowerCase().includes(q)),
      );
    }
    const out = [...list];
    switch (sort) {
      case "popular":
        out.sort(
          (a, b) => toFiniteNumber(b.downloads) - toFiniteNumber(a.downloads),
        );
        break;
      case "rating":
        out.sort((a, b) => toFiniteNumber(b.rating) - toFiniteNumber(a.rating));
        break;
      case "recent":
        out.sort((a, b) => pluginCreatedAt(b) - pluginCreatedAt(a));
        break;
      case "relevance":
      default:
        // With a query, surface name-prefix matches first; otherwise keep server order.
        if (q) {
          out.sort(
            (a, b) =>
              Number(b.name?.toLowerCase().startsWith(q)) -
              Number(a.name?.toLowerCase().startsWith(q)),
          );
        }
    }
    return out;
  }, [rawPlugins, debouncedKeyword, sort]);

  const hasFilters = !!debouncedKeyword.trim() || selectCategory !== "All";

  // The recent strip is a front-page teaser for the unfiltered default view:
  // it disappears as soon as the reader searches, narrows a category or
  // re-sorts the grid, so it never sits between a control and its result.
  const recentPlugins = useMemo(() => {
    if (hasFilters || sort !== "popular") return [];
    return [...rawPlugins]
      .sort((a, b) => pluginCreatedAt(b) - pluginCreatedAt(a))
      .slice(0, RECENT_LIMIT);
  }, [hasFilters, rawPlugins, sort]);

  const recentAvailable = recentPlugins.length > 0;
  const listed = filtered;

  const visible = useMemo(
    () => listed.slice(0, visibleCount),
    [listed, visibleCount],
  );

  // Reset paging whenever the filter inputs change.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [debouncedKeyword, sort, selectCategory]);

  const updateRecentScroll = useCallback(() => {
    const el = recentRowRef.current;
    if (!el) {
      setRecentScroll({ left: false, right: false });
      return;
    }
    const max = el.scrollWidth - el.clientWidth;
    setRecentScroll({
      left: el.scrollLeft > 1,
      right: max > 1 && el.scrollLeft < max - 1,
    });
  }, []);

  useEffect(() => {
    if (recentHidden || recentCollapsed) return;
    const raf = requestAnimationFrame(updateRecentScroll);
    window.addEventListener("resize", updateRecentScroll);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateRecentScroll);
    };
  }, [
    recentHidden,
    recentCollapsed,
    recentPlugins.length,
    updateRecentScroll,
  ]);

  const scrollRecent = useCallback((direction: -1 | 1) => {
    const el = recentRowRef.current;
    if (!el) return;
    el.scrollBy({
      left: direction * Math.max(260, el.clientWidth * 0.9),
      behavior: "smooth",
    });
  }, []);

  const toggleRecentCollapsed = useCallback(() => {
    const next = !recentCollapsed;
    setRecentCollapsed(next);
    writeFlag(RECENT_COLLAPSED_KEY, next);
  }, [recentCollapsed]);

  const hideRecent = useCallback(() => {
    setRecentHidden(true);
    writeFlag(RECENT_HIDDEN_KEY, true);
  }, []);

  const showRecent = useCallback(() => {
    setRecentHidden(false);
    writeFlag(RECENT_HIDDEN_KEY, false);
    setRecentCollapsed(false);
    writeFlag(RECENT_COLLAPSED_KEY, false);
  }, []);

  const installPlugin = async (plugin: PluginRecord) => {
    const payload = toRemotePluginDescriptor(plugin);
    if (!payload || payload.versionId === undefined || payload.versionId === null) {
      logger.warn("Cannot install plugin without a backend version id", {
        name: plugin.name,
        pluginKey: plugin.pluginKey,
        currentVersionId: plugin.currentVersionId,
      });
      return;
    }
    if (installing) return;

    setInstalling(true);
    setInstallingPluginId(String(payload.versionId));
    try {
      await useApi(APIS.INSTALL_PLUGIN, { versionId: payload.versionId });
      await pluginManager?.installPlugin(payload);
      event.emit(PLUGIN_CHANGED, { source: "install" });
    } finally {
      setInstallingPluginId(undefined);
      setInstalling(false);
    }
  };

  const clearFilters = () => {
    setKeyword("");
    setSelectCategory("All");
    setSort("popular");
  };

  const isFirstLoad = showLoading && rawPlugins.length === 0;
  const hasRawData = rawPlugins.length > 0;

  // Shared per-plugin props for card, recent tile and list row presentations.
  const cardProps = (plugin: PluginRecord): CardProps => {
    const installState = getPluginInstallState(
      plugin,
      loadedPluginNames,
      incompatiblePlugins,
    );
    return {
      plugin,
      iconUrl: plugin.icon ? resolveUrl(plugin.icon) : undefined,
      installed: installState.installed,
      active: installState.active,
      incompatible: installState.incompatible,
      installing:
        installing &&
        installingPluginId ===
          String(plugin.currentVersionId ?? plugin.currentVersion?.id),
      onInstall: () => installPlugin(plugin),
      onOpen: () => navigator.go({ to: `/plugin-hub/${plugin.id}` }),
      installLabel: t("marketplace.install", "Install"),
      installedLabel: t("marketplace.installed", "Installed"),
      activeLabel: t("marketplace.active", "Active"),
      incompatibleLabel: t("marketplace.incompatible", "Incompatible"),
      incompatibleHint: t(
        "marketplace.incompatibleHint",
        "This plugin is installed but was skipped because its API version is incompatible.",
      ),
      desktopOnlyLabel: t("marketplace.desktopOnly", "Desktop only"),
      desktopOnlyBlocked: isDesktopOnlyPlugin(plugin) && !isDesktopHost,
      repositoryLabel: t("marketplace.repository", "Open repository"),
      onSelectCategory: (category) => setSelectCategory(category),
    };
  };

  const gridClass = "grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-3";

  return (
    <div className="flex min-h-full w-full flex-col bg-background">
      <div className="sticky top-0 z-10 bg-background">
        <div className="mx-auto w-full max-w-6xl px-4 pb-2 pt-3 sm:px-6">
          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative min-w-[180px] flex-1">
              <SearchIcon className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                placeholder={t(
                  "marketplace.search-placeholder",
                  "Search plugins...",
                )}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setKeyword("");
                }}
                className="h-9 rounded-lg border-border/70 bg-muted/20 pl-9 pr-9 text-xs shadow-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0"
              />
              {keyword ? (
                <button
                  onClick={() => setKeyword("")}
                  aria-label={t("marketplace.clear-search", "Clear search")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              ) : (
                <kbd className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border px-1 text-[10px] text-muted-foreground sm:block">
                  /
                </kbd>
              )}
            </div>

            {/* Sort */}
            <Select value={sort} onValueChange={(v: SortKey) => setSort(v)}>
              <SelectTrigger className="h-9 w-[150px] shrink-0 rounded-lg border-border/70 bg-muted/20 px-3 text-xs shadow-none">
                <div className="flex min-w-0 items-center gap-1.5">
                  <SlidersHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
                  <SelectValue />
                </div>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="relevance" className="text-xs">
                  {t("marketplace.sort.relevance", "Relevance")}
                </SelectItem>
                <SelectItem value="popular" className="text-xs">
                  {t("marketplace.sort.popular", "Most Popular")}
                </SelectItem>
                <SelectItem value="recent" className="text-xs">
                  {t("marketplace.sort.recent", "Recently Added")}
                </SelectItem>
                <SelectItem value="rating" className="text-xs">
                  {t("marketplace.sort.rating", "Highest Rated")}
                </SelectItem>
              </SelectContent>
            </Select>

            {/* View switch */}
            <TooltipProvider delayDuration={300}>
              <div className="hidden h-9 shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/20 p-0.5 sm:flex">
                {[
                  {
                    mode: "grid" as ViewMode,
                    icon: LayoutGrid,
                    label: t("marketplace.view.grid", "Grid view"),
                  },
                  {
                    mode: "list" as ViewMode,
                    icon: List,
                    label: t("marketplace.view.list", "List view"),
                  },
                ].map(({ mode, icon: Icon, label }) => (
                  <Tooltip key={mode}>
                    <TooltipTrigger asChild>
                      <button
                        onClick={() => changeView(mode)}
                        aria-label={label}
                        aria-pressed={view === mode}
                        className={cn(
                          "flex size-8 items-center justify-center rounded-md transition-colors",
                          view === mode
                            ? "bg-background text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <Icon className="size-4" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent>{label}</TooltipContent>
                  </Tooltip>
                ))}
              </div>
            </TooltipProvider>
          </div>

          {/* Categories */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {CATEGORIES.map((cat) => {
              const active = selectCategory === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectCategory(cat)}
                  aria-pressed={active}
                  className={cn(
                    "inline-flex h-7 shrink-0 items-center rounded-full border px-2.5 text-xs transition-colors",
                    active
                      ? "border-foreground/20 bg-muted text-foreground"
                      : "border-transparent bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {t(`marketplace.category.${cat.toLowerCase()}`, cat)}
                  {cat === "All" && catalogTotal > 0 && (
                    <span className="ml-1 tabular-nums text-muted-foreground">
                      ({formatCount(catalogTotal)})
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="mx-auto w-full max-w-6xl flex-1 px-4 pb-10 pt-2 sm:px-6">
        {isFirstLoad ? (
          <div className={gridClass}>
            {Array.from({ length: 6 }).map((_, index) => (
              <div
                key={index}
                className="rounded-[20px] border border-border/60 bg-muted/20 p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 space-y-1.5">
                    <Skeleton className="h-4 w-36" />
                    <Skeleton className="h-3 w-24" />
                    <Skeleton className="h-3 w-28" />
                  </div>
                  <Skeleton className="h-8 w-20 rounded-lg" />
                </div>
                <div className="mt-3 space-y-1.5">
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-5/6" />
                  <Skeleton className="h-3 w-3/5" />
                </div>
                <div className="mt-3 flex gap-1.5">
                  <Skeleton className="h-5 w-16 rounded-full" />
                  <Skeleton className="h-5 w-20 rounded-full" />
                </div>
              </div>
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            className="min-h-[40vh] w-full max-w-none flex-col justify-center border-none hover:bg-background"
            title={
              hasRawData
                ? t("marketplace.empty.no-match", "No matches for your search")
                : t("marketplace.empty.none", "No plugins found")
            }
            icons={[BoxIcon]}
            description={
              hasRawData
                ? t(
                    "marketplace.empty.no-match-desc",
                    "Try a different keyword or sort option",
                  )
                : t(
                    "marketplace.empty.none-desc",
                    "Try adjusting your category filter",
                  )
            }
            action={
              hasFilters
                ? {
                    label: t("marketplace.clear-filters", "Clear filters"),
                    onClick: clearFilters,
                  }
                : undefined
            }
          />
        ) : (
          <div className="space-y-5">
            {/* Recently added (default view only) */}
            {recentAvailable &&
              (recentHidden ? (
                <button
                  type="button"
                  onClick={showRecent}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ChevronRight className="size-3.5" />
                  {t("marketplace.recent-show", "Show recently added")}
                </button>
              ) : (
                <section
                  aria-labelledby="marketplace-recent-heading"
                  className="space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 id="marketplace-recent-heading">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-sm font-medium"
                        aria-expanded={!recentCollapsed}
                        aria-controls="marketplace-recent-grid"
                        onClick={toggleRecentCollapsed}
                      >
                        {recentCollapsed ? (
                          <ChevronRight className="size-3.5" />
                        ) : (
                          <ChevronDown className="size-3.5" />
                        )}
                        {t("marketplace.recently-added", "Recently added")}
                      </button>
                    </h2>
                    <div className="flex items-center gap-1">
                      {!recentCollapsed && (
                        <div className="hidden items-center gap-1 sm:flex">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7 text-muted-foreground"
                            disabled={!recentScroll.left}
                            onClick={() => scrollRecent(-1)}
                            aria-label={t(
                              "marketplace.scroll-left",
                              "Scroll left",
                            )}
                          >
                            <ChevronLeft className="size-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7 text-muted-foreground"
                            disabled={!recentScroll.right}
                            onClick={() => scrollRecent(1)}
                            aria-label={t(
                              "marketplace.scroll-right",
                              "Scroll right",
                            )}
                          >
                            <ChevronRight className="size-4" />
                          </Button>
                        </div>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        onClick={hideRecent}
                      >
                        {t("marketplace.recent-hide", "Hide this block")}
                      </Button>
                    </div>
                  </div>
                  <div
                    id="marketplace-recent-grid"
                    ref={recentRowRef}
                    onScroll={updateRecentScroll}
                    className={cn(
                      "flex snap-x gap-2 overflow-x-auto pb-1",
                      recentCollapsed && "hidden",
                    )}
                  >
                    {recentPlugins.map((plugin, index) => (
                      <div
                        key={plugin.id ?? index}
                        className="w-full shrink-0 snap-start sm:w-[calc((100%-0.5rem)/2)] lg:w-[calc((100%-1rem)/3)]"
                      >
                        <RecentTile {...cardProps(plugin)} />
                      </div>
                    ))}
                  </div>
                </section>
              ))}

            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium">
                  {hasFilters
                    ? t("marketplace.results", "Results")
                    : t("marketplace.all-plugins", "All plugins")}
                  <span className="ml-1.5 font-normal text-muted-foreground">
                    {listed.length}
                  </span>
                </h2>
                {hasFilters && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-muted-foreground"
                    onClick={clearFilters}
                  >
                    <X className="mr-1 size-3" />
                    {t("marketplace.clear-filters", "Clear filters")}
                  </Button>
                )}
              </div>

              {view === "grid" ? (
                <MasonryGrid
                  items={visible}
                  render={(plugin, index) => (
                    <PluginCard
                      key={plugin.id ?? index}
                      {...cardProps(plugin)}
                    />
                  )}
                />
              ) : (
                <div className="space-y-2">
                  {visible.map((plugin, index) => (
                    <PluginRow
                      key={plugin.id ?? index}
                      {...cardProps(plugin)}
                    />
                  ))}
                </div>
              )}

              {visibleCount < listed.length && (
                <div className="flex justify-center pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 rounded-lg text-xs"
                    onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                  >
                    {t("marketplace.load-more", "Load more")}
                    <span className="ml-1 text-muted-foreground">
                      ({listed.length - visibleCount})
                    </span>
                  </Button>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  );
};
