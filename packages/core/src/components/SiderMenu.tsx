import { GlobalState, useNavigator, useSelector } from "@kn/common";
import { Blocks, Settings, Github } from "@kn/icon";
import React, { useMemo, useCallback, memo } from "react";
import {
    Tooltip, TooltipContent, TooltipTrigger, TooltipProvider, useIsMobile, Button, ModeToggle,
    ContextMenu, ContextMenuContent, ContextMenuTrigger,
} from "@kn/ui";
import { useLocation } from "@kn/common";
import { cn } from "@kn/ui";
import { RuntimeMenuItem, SiderMenuItemProps, usePluginMenus, useRuntimeMenus } from "@kn/common";
import { SettingDlg } from "./settings/SeetingDlg";
import { LanguageToggle } from "../locales/LanguageToggle";
import { MessageBox } from "./MessageBox";
import { UserMenu } from "./UserMenu";
import { usePinnedPagesPresentation } from "./pinned-pages";

const GITHUB_URL = "https://github.com/LRF0422/knowledge-repo";

// Memoized menu item component for better performance
interface MenuItemProps {
    item: SiderMenuItemProps;
    isActive: boolean;
    onClick: () => void;
    isMobile?: boolean;
    /** Body of the entry's right-click menu; absent for static rail entries. */
    contextMenu?: React.ReactNode;
}

const MenuItem = memo<MenuItemProps>(({ item, isActive, onClick, isMobile, contextMenu }) => {
    // Mobile layout with text labels
    if (isMobile) {
        return (
            <button
                type="button"
                onClick={onClick}
                data-tour={item.key}
                className={cn(
                    "w-full rounded-lg flex items-center gap-3 px-4 py-3 cursor-pointer",
                    "hover:bg-muted transition-all duration-200 ease-in-out",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "active:scale-[0.98]",
                    isActive && "bg-muted shadow-sm",
                    item.className
                )}
                aria-label={typeof item.name === 'string' ? item.name : item.key}
                aria-current={isActive ? 'page' : undefined}
            >
                <span className="flex-shrink-0">{item.icon}</span>
                <span className="text-sm font-medium">{item.name}</span>
            </button>
        );
    }

    const button = (
        <button
            type="button"
            onClick={onClick}
            data-tour={item.key}
            data-active={isActive}
            data-tone={item.id === '/ai-assistant' ? 'ai' : undefined}
            className={cn(
                "kn-rail-control flex h-11 w-11 cursor-pointer items-center justify-center rounded-lg lg:h-9 lg:w-9",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                item.className
            )}
            aria-label={typeof item.name === 'string' ? item.name : item.key}
            aria-current={isActive ? 'page' : undefined}
        >
            {item.icon}
        </button>
    )

    // Desktop layout with tooltip. Entries with a context menu (pinned pages
    // today) compose Radix's ContextMenu *around* the trigger: the trigger has
    // to wrap the same button the tooltip wraps, so one button is both.
    if (contextMenu) {
        return (
            <ContextMenu>
                <Tooltip>
                    <ContextMenuTrigger asChild>
                        <TooltipTrigger asChild>{button}</TooltipTrigger>
                    </ContextMenuTrigger>
                    <TooltipContent side="right" className="font-medium">
                        {item.name}
                    </TooltipContent>
                </Tooltip>
                {/* No `side`: Radix positions a top-level context menu at the
                    pointer (side/sideOffset are sub-content props and are
                    dropped from ContextMenuContent's type). */}
                <ContextMenuContent className="w-48">
                    {contextMenu}
                </ContextMenuContent>
            </ContextMenu>
        )
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent side="right" className="font-medium">
                {item.name}
            </TooltipContent>
        </Tooltip>
    );
});

MenuItem.displayName = 'MenuItem';



export const SiderMenu: React.FC<{ size?: 'default' | 'md' | 'mini'; onItemClick?: () => void }> = ({ size = 'default', onItemClick }) => {

    const isMobile = useIsMobile()
    const navigator = useNavigator()
    const location = useLocation()

    // Memoized menus construction.
    //
    // The plugin entries come from the registry subscription, not from a
    // `pluginManager.plugins` read plus the global `PLUGIN_CHANGED`: a dev build
    // installed by the plugin studio never emits that event, so the sidebar used to
    // keep showing the menu set it had rendered last (the dev plugin's entry only
    // appeared after an unrelated plugin change or a window reload) — even though
    // its dock panel had already hot-reloaded.
    const pluginMenus = usePluginMenus()

    // Live entries the host publishes while the app runs — today the pages the
    // user pinned to the rail. They are user state, not a plugin declaration, so
    // they arrive through their own registry subscription and are merged next to
    // the plugin entries, above the fixed Shop/Message/Setting ones.
    const runtimeMenus: RuntimeMenuItem[] = useRuntimeMenus()
    const signedIn = useSelector((state: GlobalState) => Boolean(state.userInfo?.id))
    // Injects the shell's title/glyph/right-click menu into the pinned-page
    // service; the service re-publishes its rail entries once it is registered.
    usePinnedPagesPresentation()

    const menus: Array<SiderMenuItemProps & { contextMenu?: React.ReactNode }> = useMemo(() => {
        return [
            ...pluginMenus as SiderMenuItemProps[],
            ...runtimeMenus,
            {
                name: signedIn ? 'Plugin Market' : 'Plugins',
                icon: <Blocks className="h-5 w-5" id="welcome-title" />,
                key: '/plugin-hub',
                attachTabs: true,
                id: '/plugin-hub',
            },
            ...(signedIn ? [{
                name: 'Message',
                icon: <MessageBox />,
                key: '/message',
                attachTabs: true,
                id: '/message',
                onClick: () => { }
            }] : []),
            {
                name: 'Setting',
                icon: <SettingDlg>
                    <button type="button" className="flex items-center justify-center" aria-label="Settings">
                        <Settings className="h-5 w-5" />
                    </button>
                </SettingDlg>,
                key: '/setting',
                attachTabs: true,
                id: '/setting',
                isGroup: true,
                onClick: () => { }
            }
        ]
    }, [pluginMenus, runtimeMenus, signedIn])

    // Memoized click handler
    const handleMenuClick = useCallback((item: SiderMenuItemProps) => {
        if (item.onClick) {
            item.onClick(item);
        } else if (item.id && !item.isGroup) {
            navigator.go({ to: item.id });
        }
        // Call onItemClick callback if provided (for mobile drawer close)
        onItemClick?.();
    }, [navigator, onItemClick]);

    return (
        <>
            <TooltipProvider delayDuration={300}>
                <nav
                    data-tour="sidebar-nav"
                    className={cn(
                        "flex flex-col pt-1 pb-4 h-full",
                        isMobile ? "items-stretch px-2" : "items-center"
                    )}
                    aria-label="Main navigation"
                >
                    {/* Main menu items */}
                    <div className={cn(
                        "flex flex-col gap-1.5",
                        isMobile ? "items-stretch" : "items-center"
                    )}>
                        {menus.map((item, index) => {
                            const isActive = [item.id, ...(item.activePaths ?? [])].some(path =>
                                location.pathname === path ||
                                (path !== '/' && location.pathname.startsWith(`${path}/`))
                            );
                            return (
                                <MenuItem
                                    key={item.key || index}
                                    item={item}
                                    isActive={isActive}
                                    onClick={() => handleMenuClick(item)}
                                    isMobile={isMobile}
                                    contextMenu={item.contextMenu}
                                />
                            );
                        })}
                    </div>

                    {/* Spacer to push bottom items down */}
                    <div className="flex-1" />

                    {/* Bottom section: controls + user avatar (compact to fit the narrow rail) */}
                    <div className={cn(
                        "flex flex-col items-center gap-2",
                        !isMobile && "kn-rail-bottom kn-rail-utilities"
                    )}>
                        <div className={cn(
                            "flex gap-1.5 [&_button]:h-11 [&_button]:w-11 lg:[&_button]:h-8 lg:[&_button]:w-8",
                            isMobile ? "flex-row justify-center" : "flex-col items-center"
                        )}>
                            <ModeToggle />
                            <LanguageToggle />
                            <Button
                                type="button"
                                variant="outline"
                                size="icon"
                                className="rounded-full"
                                onClick={() => window.open(GITHUB_URL, "_blank")}
                                title="GitHub"
                                aria-label="GitHub"
                            >
                                <Github className="h-[1.2rem] w-[1.2rem]" />
                            </Button>
                        </div>
                        <UserMenu isMobile={isMobile} onNavigate={onItemClick} />
                    </div>
                </nav>
            </TooltipProvider>
        </>
    );
}
