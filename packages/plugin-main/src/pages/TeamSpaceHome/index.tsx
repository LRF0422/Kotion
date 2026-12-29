import React, { useCallback } from "react";
import {
    Button, Card, CardContent, CardHeader, CardTitle,
    Skeleton, cn, toast, Avatar, AvatarFallback, AvatarImage,
    Badge, Tabs, TabsContent, TabsList, TabsTrigger
} from "@kn/ui";
import {
    Clock, FileText, Plus, Settings, Users, UserPlus, ArrowRight, Activity, Pin,
    LayoutDashboard, TrendingUp, FolderOpen, MessageSquare
} from "@kn/icon";
import {
    getAccessToken,
    useCloudSpaceService,
    useSpacePageService, useNavigator, useTranslation, useRouteCacheResource, useParams,
    type Space, type SpaceMember, type PageSummary, type ResolvedPageType
} from "@kn/common";
import { ActivityFeed } from "../SpaceDetail/ActivityFeed";
import { PageItemIcon } from "../SpaceDetail/components/PageItemIcon";
import { CreatePageTypeMenu, createPageByType } from "../../components/CreatePageTypeMenu";

const getIcon = (icon: unknown) => icon as any

interface TeamSpaceHomeData {
    space: Space | undefined
    members: SpaceMember[]
    recentPages: PageSummary[]
    pinnedPages: PageSummary[]
    pageCount: number
}

const EMPTY_MEMBERS: SpaceMember[] = []
const EMPTY_PAGES: PageSummary[] = []

export const TeamSpaceHome: React.FC<{ space?: Space; spaceId?: string; onCreatePage?: (pageType?: ResolvedPageType) => void; onNavigateSettings?: () => void }> = (props) => {
    const { t, i18n } = useTranslation()
    const navigator = useNavigator()
    const params = useParams()
    const spacePageService = useSpacePageService()
    const cloudService = useCloudSpaceService()
    const signedIn = Boolean(getAccessToken())

    const spaceId = props.spaceId || params.id
    const normalizedSpaceId = spaceId ? String(spaceId) : undefined

    // The space overview is a kept-alive route: one resource owns the initial
    // load, visible-only change subscriptions, and the "refresh on return"
    // fallback. Previous values stay on screen while a refresh is in flight.
    const { data, loading } = useRouteCacheResource<TeamSpaceHomeData>(
        async () => {
            const id = normalizedSpaceId
            const spacePromise = props.space
                ? Promise.resolve(props.space)
                : id
                    ? spacePageService.spaces.getSpace(id).catch(() => undefined)
                    : Promise.resolve(undefined)
            const membersPromise = id && signedIn
                ? cloudService.members.listSpaceMembers(id).catch(() => [] as SpaceMember[])
                : Promise.resolve([] as SpaceMember[])
            const recentPromise = id
                ? spacePageService.pages.queryRecentPages({ spaceId: id, pageSize: 8 }).catch(() => undefined)
                : Promise.resolve(undefined)
            const pinnedPromise = id
                ? spacePageService.pages.getPinnedPages(id).catch(() => [] as PageSummary[])
                : Promise.resolve([] as PageSummary[])
            const [space, members, recent, pinned] = await Promise.all([
                spacePromise,
                membersPromise,
                recentPromise,
                pinnedPromise,
            ])
            const recentPages = recent?.records ?? []
            return {
                space,
                members,
                recentPages,
                pinnedPages: pinned,
                pageCount: recent ? (recent.total || recentPages.length) : 0,
            }
        },
        {
            enabled: Boolean(normalizedSpaceId),
            deps: [normalizedSpaceId, signedIn, props.space, spacePageService, cloudService],
            debounceMs: 200,
            subscribe: (refresh) => {
                const id = normalizedSpaceId
                if (!id) return
                const matchesSpace = (changedSpaceId?: string) => !changedSpaceId || changedSpaceId === id
                const unsubscribers = [
                    spacePageService.changes.subscribe("space.updated", ({ payload }) => {
                        if ((payload.space?.id ?? payload.spaceId) === id) refresh()
                    }),
                    spacePageService.changes.subscribe("space.deleted", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    spacePageService.changes.subscribe("space.archived", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    spacePageService.changes.subscribe("space.unarchived", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    spacePageService.changes.subscribe("page.created", ({ payload }) => {
                        if (matchesSpace(payload.spaceId ?? payload.page.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.updated", ({ payload }) => {
                        if (matchesSpace(payload.spaceId ?? payload.page.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.deleted", ({ payload }) => {
                        if (matchesSpace(payload.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.moved", ({ payload }) => {
                        if (matchesSpace(payload.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.trashed", ({ payload }) => {
                        if (matchesSpace(payload.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.restoredFromTrash", ({ payload }) => {
                        if (matchesSpace(payload.spaceId)) refresh()
                    }),
                    spacePageService.changes.subscribe("page.tree.changed", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    spacePageService.changes.subscribe("page.pin.changed", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    cloudService.changes.subscribe("space.members.changed", ({ payload }) => {
                        if (payload.spaceId === id) refresh()
                    }),
                    cloudService.changes.subscribe("collaboration.changed", ({ payload }) => {
                        if (matchesSpace(payload.spaceId)) refresh()
                    }),
                ]
                return () => unsubscribers.forEach(unsubscribe => unsubscribe())
            },
        },
    )

    const space = data?.space ?? props.space
    const members = data?.members ?? EMPTY_MEMBERS
    const recentPages = data?.recentPages ?? EMPTY_PAGES
    const pinnedPages = data?.pinnedPages ?? EMPTY_PAGES
    const pageCount = data?.pageCount ?? 0
    const loadingMembers = loading && members.length === 0
    const loadingPages = loading && recentPages.length === 0
    const loadingPinned = loading && pinnedPages.length === 0
    const activityCount = 0

    const handleNavigateMembers = useCallback(() => {
        navigator.go({ to: `/space-detail/${spaceId}/settings` })
    }, [navigator, spaceId])

    const handleNavigateSettings = useCallback(() => {
        if (props.onNavigateSettings) {
            props.onNavigateSettings()
        } else {
            navigator.go({ to: `/space-detail/${spaceId}/settings` })
        }
    }, [navigator, spaceId, props.onNavigateSettings])

    const onCreatePage = useCallback((pageType?: ResolvedPageType) => {
        if (props.onCreatePage) {
            props.onCreatePage(pageType)
        } else {
            // Default: create a page in this space
            if (!spaceId) return
            createPageByType({
                service: spacePageService,
                spaceId: String(spaceId),
                parentId: "0",
                pageType,
                locale: i18n?.language,
                translate: (key, fallback) => t(key, fallback),
            }).then(page => {
                if (page.id) navigator.go({ to: `/space-detail/${spaceId}/page/edit/${page.id}` })
            }).catch((error) => {
                console.error('Failed to create team-space page:', error)
                toast.error(t('page.createFailed', 'Failed to create page'))
            })
        }
    }, [spaceId, navigator, props.onCreatePage, spacePageService, t, i18n?.language])

    const handlePageClick = useCallback((pageId: string) => {
        navigator.go({ to: `/space-detail/${spaceId}/page/edit/${pageId}` })
    }, [navigator, spaceId])

    const getRoleColor = (role: string) => {
        switch (role) {
            case 'OWNER': return 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
            case 'ADMIN': return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300'
            case 'GUEST': return 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400'
            default: return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
        }
    }

    if (!space) {
        return (
            <div className="w-full h-full flex items-center justify-center">
                <div className="space-y-4 w-64">
                    <Skeleton className="h-14 w-14 rounded-xl" />
                    <Skeleton className="h-8 w-48" />
                    <Skeleton className="h-4 w-64" />
                </div>
            </div>
        )
    }

    return (
        <div className="w-full h-full overflow-auto">
            <div className="max-w-5xl mx-auto px-6 py-8 space-y-8">
                {/* Space Header */}
                <div className="flex items-start justify-between">
                    <div className="flex items-center gap-4">
                        <div className="flex h-14 w-14 items-center justify-center rounded-xl bg-primary/10">
                            {getIcon(space.icon)?.icon ? <PageItemIcon icon={getIcon(space.icon)} size={28} /> : <FileText className="h-7 w-7 text-primary" />}
                        </div>
                        <div>
                            <h1 className="text-2xl font-bold tracking-tight">{space.name}</h1>
                            {space.description && (
                                <p className="text-sm text-muted-foreground mt-0.5 max-w-lg">
                                    {space.description}
                                </p>
                            )}
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <Button variant="outline" size="sm" onClick={handleNavigateSettings}>
                            <Settings className="h-4 w-4 mr-1.5" />
                            {t('teamSpace.settings', 'Settings')}
                        </Button>
                    </div>
                </div>

                {/* Quick Actions */}
                <div className="flex items-center gap-3">
                    <CreatePageTypeMenu onCreate={onCreatePage}>
                        <Button size="sm" className="gap-1.5">
                            <Plus className="h-4 w-4" />
                            {t('teamSpace.newPage', 'New Page')}
                        </Button>
                    </CreatePageTypeMenu>
                    {signedIn && (
                        <Button variant="outline" size="sm" onClick={handleNavigateMembers} className="gap-1.5">
                            <UserPlus className="h-4 w-4" />
                            {t('teamSpace.inviteMember', 'Invite Member')}
                        </Button>
                    )}
                </div>

                <div className={cn("grid grid-cols-1 gap-6", signedIn && "lg:grid-cols-3")}>
                    {/* Main Content Area - takes 2 cols */}
                    <div className={cn(signedIn && "lg:col-span-2")}>
                        <Tabs defaultValue="overview" className="w-full">
                            <TabsList className="mb-3">
                                <TabsTrigger value="overview" className="gap-1.5">
                                    <LayoutDashboard className="h-3.5 w-3.5" />
                                    {t('teamSpace.overview', 'Overview')}
                                </TabsTrigger>
                                <TabsTrigger value="recent" className="gap-1.5">
                                    <Clock className="h-3.5 w-3.5" />
                                    {t('teamSpace.recentPages', 'Recent Pages')}
                                </TabsTrigger>
                                <TabsTrigger value="activity" className="gap-1.5">
                                    <Activity className="h-3.5 w-3.5" />
                                    {t('teamSpace.activity', 'Activity')}
                                </TabsTrigger>
                                <TabsTrigger value="pinned" className="gap-1.5">
                                    <Pin className="h-3.5 w-3.5" />
                                    {t('teamSpace.pinned', 'Pinned')}
                                </TabsTrigger>
                            </TabsList>

                            {/* Overview Tab */}
                            <TabsContent value="overview">
                                <div className="space-y-4">
                                    {/* Statistics Cards */}
                                    <div className={cn("grid grid-cols-2 gap-3", signedIn ? "md:grid-cols-4" : "md:grid-cols-3")}>
                                        <Card className="border-border/60">
                                            <CardContent className="pt-4 pb-3 px-4">
                                                <div className="flex items-center gap-2.5">
                                                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-100 dark:bg-blue-900/30">
                                                        <FileText className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                                                    </div>
                                                    <div>
                                                        <p className="text-lg font-bold leading-none">{pageCount}</p>
                                                        <p className="text-[11px] text-muted-foreground mt-0.5">{t('teamSpace.stat.pages', 'Pages')}</p>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                        {signedIn && (
                                        <Card className="border-border/60">
                                            <CardContent className="pt-4 pb-3 px-4">
                                                <div className="flex items-center gap-2.5">
                                                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-green-100 dark:bg-green-900/30">
                                                        <Users className="h-4 w-4 text-green-600 dark:text-green-400" />
                                                    </div>
                                                    <div>
                                                        <p className="text-lg font-bold leading-none">{members.length}</p>
                                                        <p className="text-[11px] text-muted-foreground mt-0.5">{t('teamSpace.stat.members', 'Members')}</p>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                        )}
                                        <Card className="border-border/60">
                                            <CardContent className="pt-4 pb-3 px-4">
                                                <div className="flex items-center gap-2.5">
                                                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-100 dark:bg-amber-900/30">
                                                        <Pin className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                                                    </div>
                                                    <div>
                                                        <p className="text-lg font-bold leading-none">{pinnedPages.length}</p>
                                                        <p className="text-[11px] text-muted-foreground mt-0.5">{t('teamSpace.stat.pinned', 'Pinned')}</p>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                        <Card className="border-border/60">
                                            <CardContent className="pt-4 pb-3 px-4">
                                                <div className="flex items-center gap-2.5">
                                                    <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-purple-100 dark:bg-purple-900/30">
                                                        <Activity className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                                                    </div>
                                                    <div>
                                                        <p className="text-lg font-bold leading-none">{activityCount || '-'}</p>
                                                        <p className="text-[11px] text-muted-foreground mt-0.5">{t('teamSpace.stat.activities', 'Activities')}</p>
                                                    </div>
                                                </div>
                                            </CardContent>
                                        </Card>
                                    </div>

                                    {/* Recent Activity Summary */}
                                    <Card className="border-border/60">
                                        <CardHeader className="pb-2 pt-4 px-4">
                                            <CardTitle className="text-sm font-medium flex items-center gap-2">
                                                <TrendingUp className="h-4 w-4 text-muted-foreground" />
                                                {t('teamSpace.recentActivity', 'Recent Activity')}
                                            </CardTitle>
                                        </CardHeader>
                                        <CardContent className="px-4 pb-4">
                                            <ActivityFeed spaceId={spaceId!} className="max-h-[280px]" />
                                        </CardContent>
                                    </Card>

                                    {/* Quick Pages List */}
                                    {recentPages.length > 0 && (
                                        <Card className="border-border/60">
                                            <CardHeader className="pb-2 pt-4 px-4">
                                                <CardTitle className="text-sm font-medium flex items-center gap-2">
                                                    <Clock className="h-4 w-4 text-muted-foreground" />
                                                    {t('teamSpace.recentlyEdited', 'Recently Edited')}
                                                </CardTitle>
                                            </CardHeader>
                                            <CardContent className="px-4 pb-4">
                                                <div className="space-y-0.5">
                                                    {recentPages.slice(0, 5).map((page: any) => (
                                                        <div
                                                            key={page.id}
                                                            role="button"
                                                            tabIndex={0}
                                                            onClick={() => handlePageClick(page.id)}
                                                            onKeyDown={(e) => e.key === 'Enter' && handlePageClick(page.id)}
                                                            className="flex items-center gap-3 p-2 rounded-md cursor-pointer transition-colors hover:bg-muted/60"
                                                        >
                                                            <div className="flex h-7 w-7 items-center justify-center rounded bg-muted shrink-0">
                                                                {page.icon?.icon ? <PageItemIcon icon={page.icon} size={14} /> : <FileText className="h-3.5 w-3.5 text-muted-foreground" />}
                                                            </div>
                                                            <p className="text-sm truncate flex-1">{page.title || t('teamSpace.untitled', 'Untitled')}</p>
                                                            <p className="text-[11px] text-muted-foreground shrink-0">
                                                                {page.updateTime && new Date(page.updateTime).toLocaleDateString()}
                                                            </p>
                                                        </div>
                                                    ))}
                                                </div>
                                            </CardContent>
                                        </Card>
                                    )}
                                </div>
                            </TabsContent>

                            {/* Recent Pages Tab */}
                            <TabsContent value="recent">
                                <Card>
                                    <CardContent className="pt-4">
                                        {loadingPages ? (
                                            <div className="space-y-3">
                                                {Array.from({ length: 4 }).map((_, i) => (
                                                    <Skeleton key={i} className="h-12 w-full rounded-lg" />
                                                ))}
                                            </div>
                                        ) : recentPages.length > 0 ? (
                                            <div className="space-y-1">
                                                {recentPages.map((page: any) => (
                                                    <div
                                                        key={page.id}
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={() => handlePageClick(page.id)}
                                                        onKeyDown={(e) => e.key === 'Enter' && handlePageClick(page.id)}
                                                        className="flex items-center gap-3 p-2.5 rounded-lg cursor-pointer transition-colors hover:bg-muted/60"
                                                    >
                                                        <div className="flex h-8 w-8 items-center justify-center rounded-md bg-muted shrink-0">
                                                            {page.icon?.icon ? <PageItemIcon icon={page.icon} size={16} /> : <FileText className="h-4 w-4 text-muted-foreground" />}
                                                        </div>
                                                        <div className="flex-1 min-w-0">
                                                            <p className="text-sm font-medium truncate">
                                                                {page.title || t('teamSpace.untitled', 'Untitled')}
                                                            </p>
                                                            {page.updateTime && (
                                                                <p className="text-xs text-muted-foreground">
                                                                    {new Date(page.updateTime).toLocaleDateString()}
                                                                </p>
                                                            )}
                                                        </div>
                                                        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground/50 opacity-0 group-hover:opacity-100" />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="flex flex-col items-center justify-center py-10 text-center">
                                                <FileText className="h-10 w-10 text-muted-foreground/40 mb-2" />
                                                <p className="text-sm text-muted-foreground">
                                                    {t('teamSpace.noPages', 'No pages yet. Create your first page!')}
                                                </p>
                                                <CreatePageTypeMenu onCreate={onCreatePage}>
                                                    <Button variant="outline" size="sm" className="mt-3">
                                                        <Plus className="h-3.5 w-3.5 mr-1" />
                                                        {t('teamSpace.createFirst', 'Create Page')}
                                                    </Button>
                                                </CreatePageTypeMenu>
                                            </div>
                                        )}
                                    </CardContent>
                                </Card>
                            </TabsContent>

                            {/* Activity Feed Tab */}
                            <TabsContent value="activity">
                                <Card>
                                    <CardContent className="pt-4">
                                        <ActivityFeed spaceId={spaceId!} />
                                    </CardContent>
                                </Card>
                            </TabsContent>

                            {/* Pinned Pages Tab */}
                            <TabsContent value="pinned">
                                <Card>
                                    <CardContent className="pt-4">
                                        {loadingPinned ? (
                                            <div className="space-y-3">
                                                {Array.from({ length: 3 }).map((_, i) => (
                                                    <Skeleton key={i} className="h-12 w-full rounded-lg" />
                                                ))}
                                            </div>
                                        ) : pinnedPages.length > 0 ? (
                                            <div className="space-y-1">
                                                {pinnedPages.map((page: any) => (
                                                    <div
                                                        key={page.id}
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={() => handlePageClick(page.id)}
                                                        onKeyDown={(e) => e.key === 'Enter' && handlePageClick(page.id)}
                                                        className="flex items-center gap-3 p-2.5 rounded-lg cursor-pointer transition-colors hover:bg-muted/60"
                                                    >
                                                        <div className="flex h-8 w-8 items-center justify-center rounded-md bg-amber-50 dark:bg-amber-900/20 text-sm shrink-0">
                                                            <Pin className="h-4 w-4 text-amber-500" />
                                                        </div>
                                                        <div className="flex-1 min-w-0">
                                                            <p className="text-sm font-medium truncate">
                                                                {page.title || t('teamSpace.untitled', 'Untitled')}
                                                            </p>
                                                        </div>
                                                        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground/50" />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="flex flex-col items-center justify-center py-10 text-center">
                                                <Pin className="h-8 w-8 text-muted-foreground/40 mb-2" />
                                                <p className="text-sm text-muted-foreground">
                                                    {t('teamSpace.noPinned', 'No pinned pages yet')}
                                                </p>
                                            </div>
                                        )}
                                    </CardContent>
                                </Card>
                            </TabsContent>
                        </Tabs>
                    </div>

                    {signedIn && (
                    <Card>
                        <CardHeader className="flex flex-row items-center justify-between pb-3">
                            <CardTitle className="text-base font-semibold flex items-center gap-2">
                                <Users className="h-4 w-4 text-muted-foreground" />
                                {t('teamSpace.members', 'Members')}
                                {!loadingMembers && (
                                    <span className="text-xs text-muted-foreground font-normal">
                                        ({members.length})
                                    </span>
                                )}
                            </CardTitle>
                            <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs"
                                onClick={handleNavigateMembers}
                            >
                                {t('teamSpace.manage', 'Manage')}
                            </Button>
                        </CardHeader>
                        <CardContent>
                            {loadingMembers ? (
                                <div className="space-y-3">
                                    {Array.from({ length: 3 }).map((_, i) => (
                                        <div key={i} className="flex items-center gap-3">
                                            <Skeleton className="h-8 w-8 rounded-full" />
                                            <div className="flex-1">
                                                <Skeleton className="h-3.5 w-24" />
                                                <Skeleton className="h-3 w-16 mt-1" />
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            ) : members.length > 0 ? (
                                <div className="space-y-2">
                                    {members.slice(0, 8).map((member) => (
                                        <div key={member.id} className="flex items-center gap-2.5 py-1.5">
                                            <Avatar className="h-8 w-8">
                                                <AvatarImage src={member.avatar} />
                                                <AvatarFallback className="text-xs">
                                                    {member.name?.charAt(0)?.toUpperCase() || '?'}
                                                </AvatarFallback>
                                            </Avatar>
                                            <div className="flex-1 min-w-0">
                                                <p className="text-sm font-medium truncate">{member.name}</p>
                                            </div>
                                            <span className={cn(
                                                "text-[10px] font-medium px-1.5 py-0.5 rounded",
                                                getRoleColor(member.role)
                                            )}>
                                                {member.role}
                                            </span>
                                        </div>
                                    ))}
                                    {members.length > 8 && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="w-full h-8 text-xs text-muted-foreground"
                                            onClick={handleNavigateMembers}
                                        >
                                            {t('teamSpace.viewAll', 'View all {{count}} members', { count: members.length })}
                                        </Button>
                                    )}
                                </div>
                            ) : (
                                <div className="flex flex-col items-center justify-center py-8 text-center">
                                    <Users className="h-8 w-8 text-muted-foreground/40 mb-2" />
                                    <p className="text-xs text-muted-foreground">
                                        {t('teamSpace.noMembers', 'No members yet')}
                                    </p>
                                </div>
                            )}
                        </CardContent>
                    </Card>
                    )}
                </div>
            </div>
        </div>
    )
}
