import { useTranslation } from "@kn/common";
import { ArrowUpRight, Grid3x3, Settings } from "@kn/icon";
import { cn } from "@kn/ui";
import React from "react";
import { PluginManager } from "./PluginManager";
import { PluginUploader } from "./PluginUploader";

export type PluginMarketTab = "discover" | "installed";

interface PluginMarketHeadProps {
  installedCount: number;
  installedHasUpdate: boolean;
  activeTab: PluginMarketTab;
  onTabChange: (tab: PluginMarketTab) => void;
}

/**
 * Title, primary actions and the Discover / Installed tabs for the plugin
 * market. Mirrors the compact DSH market header: a quiet title line, inline
 * actions, and tabs that carry their own underline instead of a heavy bar.
 */
export const PluginMarketHead: React.FC<PluginMarketHeadProps> = ({
  installedCount,
  installedHasUpdate,
  activeTab,
  onTabChange,
}) => {
  const { t } = useTranslation();

  const tab = (
    key: PluginMarketTab,
    label: string,
    trailing?: React.ReactNode,
  ) => {
    const active = activeTab === key;
    return (
      <button
        type="button"
        aria-current={active ? "page" : undefined}
        onClick={() => onTabChange(key)}
        className={cn(
          "relative inline-flex h-8 items-center rounded-lg px-2.5 text-[13px] leading-5 transition-colors",
          active
            ? "font-semibold text-foreground after:absolute after:bottom-[3px] after:left-2.5 after:right-2.5 after:h-0.5 after:rounded-full after:bg-foreground after:content-['']"
            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        {label}
        {trailing}
      </button>
    );
  };

  return (
    <header>
      <div className="mx-auto w-full max-w-6xl px-4 pt-4 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <Grid3x3 className="size-[18px] shrink-0" />
            <h1 className="text-[15px] font-semibold leading-[22px]">
              {t("pluginHub.title")}
            </h1>
            <p className="text-xs leading-[18px] text-muted-foreground">
              {t("pluginHub.subtitle")}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-3 sm:gap-4">
            <PluginUploader>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs leading-[18px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {t("pluginHub.submit")}
                <ArrowUpRight className="size-3.5" />
              </button>
            </PluginUploader>
            <PluginManager>
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs leading-[18px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <Settings className="size-3.5" />
                {t("pluginHub.manage")}
              </button>
            </PluginManager>
          </div>
        </div>

        <nav
          className="-ml-2.5 mt-2 flex flex-wrap items-center gap-1"
          aria-label={t("pluginHub.title")}
        >
          {tab("discover", t("pluginHub.tabs.discover"))}
          {tab(
            "installed",
            t("pluginHub.tabs.installed"),
            <>
              {installedCount > 0 && (
                <span className="ml-1 tabular-nums">({installedCount})</span>
              )}
              {installedHasUpdate && (
                <>
                  <span
                    aria-hidden="true"
                    title={t("pluginHub.tabs.updatesAvailable")}
                    className="ml-1.5 inline-block size-1.5 rounded-full bg-amber-500"
                  />
                  <span className="sr-only">
                    {t("pluginHub.tabs.updatesAvailable")}
                  </span>
                </>
              )}
            </>,
          )}
        </nav>
      </div>
    </header>
  );
};
