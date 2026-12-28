/**
 * NetEase Cloud Music client (renderer side).
 *
 * The actual HTTP calls live in `netease-tasks.ts` and run inside the plugin's
 * sandbox Worker. This module is a thin facade that keeps the component API
 * unchanged: callers still ask for `searchSongs` / `getSongDetail` /
 * `testApiConnection`. The worker's `ctx.fetch` is host-mediated, so on desktop
 * these requests go through the network policy instead of renderer CORS.
 */
import { resolveOptionalService, type PluginSandboxHandler } from "@kn/common"
import {
    getSongDetailTask,
    searchSongsTask,
    testApiConnectionTask,
    type NeteaseConnectionResult,
    type SongDetail,
    type SearchResult,
} from "./netease-tasks"

export type { SearchResult, SongDetail, NeteaseConnectionResult } from "./netease-tasks"

async function runInSandbox<T>(handler: PluginSandboxHandler, input: unknown): Promise<T> {
    const sandbox = resolveOptionalService("pluginSandbox")
    if (!sandbox) {
        throw new Error("This host does not provide the plugin sandbox runtime")
    }
    return await sandbox.run(handler, input) as T
}

/**
 * Search songs via NeteaseCloudMusicApi proxy.
 */
export function searchSongs(apiBaseUrl: string, keywords: string, limit = 20): Promise<SearchResult[]> {
    return runInSandbox<SearchResult[]>(searchSongsTask, { apiBaseUrl, keywords, limit })
}

/**
 * Get song detail via NeteaseCloudMusicApi proxy.
 */
export function getSongDetail(apiBaseUrl: string, id: string): Promise<SongDetail | null> {
    return runInSandbox<SongDetail | null>(getSongDetailTask, { apiBaseUrl, id })
}

/**
 * Test connection to a NeteaseCloudMusicApi service.
 */
export function testApiConnection(apiBaseUrl: string): Promise<NeteaseConnectionResult> {
    return runInSandbox<NeteaseConnectionResult>(testApiConnectionTask, { apiBaseUrl })
}
