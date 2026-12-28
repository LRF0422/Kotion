import React from 'react'
import { Navigate, pinnedPageRoute, usePinnedPages } from '@kn/common'

/**
 * What `/` opens: either the user's startup page, or the home page.
 *
 * The home page is the full-page AI assistant owned by plugin-ai at `/home`.
 * plugin-main only owns this entry redirect, so the surface stays with the
 * plugin that implements it (and plugin-main does not depend on plugin-ai).
 * The rail's Home entry still navigates to `/home` when a startup page is set.
 *
 * The redirect target is the standalone page route (`/page/…`), so the app opens
 * on the *page*: no page tree, no tab strip, nothing from the workspace to read
 * around. Getting to the space from there is the breadcrumb's job.
 *
 * Nothing renders until the stored choice has been read: painting the home
 * first and then replacing the history entry would flash (and fetch) the wrong
 * page on every launch. A host without the service never hydrates, so the
 * home page is the fallback there.
 */
export const StartPage: React.FC = () => {
    const { available, hydrated, home } = usePinnedPages()
    // Nothing until the stored choice is read: painting the home first and
    // then replacing the history entry would flash (and fetch) the wrong page.
    if (available && !hydrated) return null
    if (home) return <Navigate to={pinnedPageRoute(home)} replace />
    return <Navigate to="/home" replace />
}
