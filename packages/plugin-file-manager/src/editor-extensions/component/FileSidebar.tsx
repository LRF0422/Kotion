import React, { useCallback, useMemo, useState } from "react";
import {
    Button,
    Checkbox,
    cn,
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger,
    TreeView,
    Skeleton,
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
    type TreeViewElement,
} from "@kn/ui";
import {
    HomeIcon,
    ClockIcon,
    StarIcon,
    Trash2,
    PanelLeftClose,
    PanelLeftOpen,
    FolderIcon,
    FolderPlusIcon,
    UploadIcon,
    FolderUpIcon,
} from "@kn/icon";
import type { FileItem, FileView } from "./FileContext";
import { useFileManagerState } from "./FileContext";
import { getFolderActions } from "./fileActions";
import { FileActionsMenu } from "./ActionMenu";
import { useI18n } from "../../i18n/use-i18n";

export interface FileSidebarProps {
    view: FileView;
    currentFolderId: string;
    rootFolderId?: string;
    folders: FileItem[];
    loading: boolean;
    selectable?: boolean;
    collapsed?: boolean;
    collapsible?: boolean;
    onToggleCollapsed?: () => void;
    onHome: () => void;
    onSelectView: (view: FileView) => void;
    onAfterNavigate?: () => void;
}

type LibraryView = 'home' | 'recent' | 'favorites' | 'trash';

const LIBRARY_ICONS: Record<LibraryView, React.ReactNode> = {
    home: <HomeIcon className="h-4 w-4" />,
    recent: <ClockIcon className="h-4 w-4" />,
    favorites: <StarIcon className="h-4 w-4" />,
    trash: <Trash2 className="h-4 w-4" />,
};

const LIBRARY_KEYS: Record<LibraryView, string> = {
    home: 'sidebar.home',
    recent: 'sidebar.recent',
    favorites: 'sidebar.favorites',
    trash: 'sidebar.trash',
};

const SectionLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <div className="px-3 pb-1.5 pt-4 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/70">
        {children}
    </div>
);

const findFolder = (folders: FileItem[], id: string): FileItem | null => {
    for (const folder of folders) {
        if (folder.id === id) return folder;
        const nested = folder.children ? findFolder(folder.children, id) : null;
        if (nested) return nested;
    }
    return null;
};

/** 侧栏每一行末尾：选择器里是复选框，普通模式是「更多操作」菜单。 */
const FolderTreeTrailing: React.FC<{ file: FileItem }> = ({ file }) => {
    const ctx = useFileManagerState();

    if (ctx.selectable) {
        if (!ctx.isItemSelectable(file)) return null;
        const checked = ctx.isSelected(file.id);
        return (
            <span
                className="flex h-11 w-11 items-center justify-center lg:h-8 lg:w-8"
                onClick={(event) => event.stopPropagation()}
            >
                <Checkbox
                    checked={checked}
                    onCheckedChange={() => ctx.selectItem(file, { metaKey: true }, [file])}
                    disabled={ctx.loading}
                    aria-label={ctx.t(checked ? 'actions.deselect' : 'actions.select')}
                />
            </span>
        );
    }

    const actions = getFolderActions(file, ctx);
    return (
        <FileActionsMenu
            actions={actions}
            triggerClassName={cn(
                "h-11 w-11 shrink-0 rounded-md text-muted-foreground transition-[color,background-color,opacity] duration-150 motion-reduce:transition-none hover:text-foreground active:bg-muted/70 lg:h-7 lg:w-7",
                "lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100",
            )}
        />
    );
};

const buildFolderElements = (folders: FileItem[]): TreeViewElement[] => folders.map((file) => {
    const children = (file.children ?? []).filter((child) => child.isFolder);
    return {
        id: file.id,
        name: file.name,
        icon: <FolderIcon className="h-4 w-4" />,
        isFolder: true,
        rowClassName: "group",
        trailing: <FolderTreeTrailing file={file} />,
        ...(children.length ? { children: buildFolderElements(children) } : {}),
    };
});

export const FileSidebar: React.FC<FileSidebarProps> = ({
    view,
    currentFolderId,
    rootFolderId = '',
    folders,
    loading,
    selectable,
    collapsed = false,
    collapsible = false,
    onToggleCollapsed,
    onHome,
    onSelectView,
    onAfterNavigate,
}) => {
    const { t } = useI18n();
    const ctx = useFileManagerState();
    const [contextFile, setContextFile] = useState<FileItem | null>(null);

    const libraryItems: LibraryView[] = selectable
        ? ['home', 'recent', 'favorites']
        : ['home', 'recent', 'favorites', 'trash'];

    const navigateLibrary = (key: LibraryView) => {
        if (key === 'home') onHome();
        else onSelectView(key);
        onAfterNavigate?.();
    };

    const elements = useMemo(() => buildFolderElements(folders), [folders]);

    const handleTreeSelected = useCallback((id: string) => {
        const file = findFolder(folders, id);
        if (file) ctx.navigateToFolder(file.id, file.name);
        onAfterNavigate?.();
    }, [ctx, folders, onAfterNavigate]);

    const handleContextMenu = useCallback((event: React.MouseEvent) => {
        const target = event.target as HTMLElement | null;
        const row = target?.closest?.('[data-tree-item-id]');
        const id = row?.getAttribute('data-tree-item-id');
        setContextFile(id ? findFolder(folders, id) : null);
    }, [folders]);

    const contextActions = contextFile ? getFolderActions(contextFile, ctx) : [];
    const canCreateHere = !selectable && view === 'home';

    if (collapsed) {
        return (
            <TooltipProvider delayDuration={250}>
                <div className="flex h-full flex-col items-center border-r-0 bg-muted/20 px-1.5 py-2">
                    {collapsible && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="mb-2 h-11 w-11 rounded-lg text-muted-foreground transition-colors duration-150 hover:text-foreground active:bg-muted/70 motion-reduce:transition-none"
                                    onClick={onToggleCollapsed}
                                    aria-label={t('sidebar.expand')}
                                >
                                    <PanelLeftOpen className="h-4 w-4" />
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent side="right">{t('sidebar.expand')}</TooltipContent>
                        </Tooltip>
                    )}

                    <div className="flex w-full flex-col items-center gap-1">
                        {libraryItems.map((key) => {
                            const active = key === 'home'
                                ? view === 'home' && currentFolderId === rootFolderId
                                : view === key;
                            return (
                                <Tooltip key={key}>
                                    <TooltipTrigger asChild>
                                        <Button
                                            variant="ghost"
                                            size="icon"
                                            className={cn(
                                                "h-11 w-11 rounded-lg transition-colors duration-150 active:bg-muted/70 motion-reduce:transition-none",
                                                active
                                                    ? "bg-accent text-accent-foreground"
                                                    : "text-muted-foreground hover:text-foreground",
                                            )}
                                            aria-current={active ? 'page' : undefined}
                                            aria-label={t(LIBRARY_KEYS[key])}
                                            onClick={() => navigateLibrary(key)}
                                        >
                                            {LIBRARY_ICONS[key]}
                                        </Button>
                                    </TooltipTrigger>
                                    <TooltipContent side="right">{t(LIBRARY_KEYS[key])}</TooltipContent>
                                </Tooltip>
                            );
                        })}
                    </div>
                </div>
            </TooltipProvider>
        );
    }

    return (
        <div className="flex h-full min-w-0 flex-col bg-muted/20">
            {collapsible && (
                <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/60 px-3">
                    <span className="text-xs font-medium text-muted-foreground">{t('sidebar.library')}</span>
                    <Button
                        variant="ghost"
                        size="icon"
                        className="h-11 w-11 rounded-lg text-muted-foreground transition-colors duration-150 hover:text-foreground active:bg-muted/70 motion-reduce:transition-none"
                        onClick={onToggleCollapsed}
                        aria-label={t('sidebar.collapse')}
                    >
                        <PanelLeftClose className="h-4 w-4" />
                    </Button>
                </div>
            )}

            {!collapsible && <SectionLabel>{t('sidebar.library')}</SectionLabel>}
            <div className="space-y-0.5 px-2">
                {libraryItems.map((key) => {
                    const active = key === 'home'
                        ? view === 'home' && currentFolderId === rootFolderId
                        : view === key;
                    return (
                        <Button
                            key={key}
                            variant="ghost"
                            size="sm"
                            className={cn(
                                "h-11 w-full justify-start gap-2.5 rounded-md px-2.5 text-[13px] font-normal transition-colors duration-150 active:bg-muted/70 motion-reduce:transition-none lg:h-8",
                                active
                                    ? "bg-accent font-medium text-accent-foreground"
                                    : "text-foreground/80 hover:text-foreground",
                            )}
                            aria-current={active ? 'page' : undefined}
                            onClick={() => navigateLibrary(key)}
                        >
                            <span className={cn("flex items-center", active ? "text-foreground" : "text-muted-foreground")}>
                                {LIBRARY_ICONS[key]}
                            </span>
                            {t(LIBRARY_KEYS[key])}
                        </Button>
                    );
                })}
            </div>

            <SectionLabel>{t('sidebar.folders')}</SectionLabel>
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-1 pb-safe">
                {loading ? (
                    <div className="space-y-1 p-2">
                        <Skeleton className="h-11 w-full lg:h-8" />
                        <div className="space-y-1 pl-4">
                            <Skeleton className="h-11 w-[85%] lg:h-8" />
                            <Skeleton className="h-11 w-[90%] lg:h-8" />
                            <Skeleton className="h-11 w-[80%] lg:h-8" />
                            <Skeleton className="h-11 w-[70%] lg:h-8" />
                        </div>
                    </div>
                ) : (
                    <ContextMenu>
                        <ContextMenuTrigger asChild>
                            <div className="min-h-0 min-w-0" onContextMenu={handleContextMenu}>
                                <TreeView
                                    initialSelectedId={currentFolderId}
                                    selectParent
                                    size="sm"
                                    className="m-0 w-full [&_[data-tree-item-id]]:min-h-11 lg:[&_[data-tree-item-id]]:min-h-8"
                                    elements={elements}
                                    onTreeSelected={handleTreeSelected}
                                />
                            </div>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="w-[220px]">
                            {contextFile ? (
                                contextActions.map((action, index) => (
                                    <React.Fragment key={action.key}>
                                        {index > 0 && action.separatorBefore && <ContextMenuSeparator />}
                                        <ContextMenuItem
                                            onClick={action.run}
                                            disabled={ctx.loading}
                                            className={cn(
                                                "h-11 lg:h-8",
                                                action.destructive && "text-destructive focus:text-destructive",
                                            )}
                                        >
                                            <span className="mr-2 flex h-4 w-4 items-center justify-center">{action.icon}</span>
                                            {action.label}
                                        </ContextMenuItem>
                                    </React.Fragment>
                                ))
                            ) : canCreateHere ? (
                                <>
                                    <ContextMenuItem
                                        onClick={() => ctx.createFolderIn(currentFolderId)}
                                        disabled={ctx.loading}
                                        className="h-11 lg:h-8"
                                    >
                                        <FolderPlusIcon className="mr-2 h-4 w-4" /> {t('contextMenu.newFolder')}
                                    </ContextMenuItem>
                                    <ContextMenuItem
                                        onClick={() => ctx.uploadFileTo(currentFolderId)}
                                        disabled={ctx.loading}
                                        className="h-11 lg:h-8"
                                    >
                                        <UploadIcon className="mr-2 h-4 w-4" /> {t('contextMenu.uploadFile')}
                                    </ContextMenuItem>
                                    <ContextMenuItem
                                        onClick={() => ctx.uploadFolderTo(currentFolderId)}
                                        disabled={ctx.loading}
                                        className="h-11 lg:h-8"
                                    >
                                        <FolderUpIcon className="mr-2 h-4 w-4" /> {t('contextMenu.uploadFolder')}
                                    </ContextMenuItem>
                                </>
                            ) : null}
                        </ContextMenuContent>
                    </ContextMenu>
                )}
            </div>
        </div>
    );
};
