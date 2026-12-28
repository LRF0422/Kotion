/**
 * Headless NetEase Cloud Music tasks — executed in the plugin's sandbox Worker.
 *
 * Every handler below MUST be self-contained. The host runs `handler.toString()`
 * inside a Web Worker, so module imports, shared constants and closures are not
 * available there. Use only function arguments, globals, and the supplied
 * `PluginSandboxContext` (`ctx.fetch` goes through host `http.request`).
 */
import type { PluginSandboxConfig, PluginSandboxContext } from "@kn/common"

export interface SearchResult {
    id: number
    name: string
    artists: Array<{ id: number; name: string }>
    album: { id: number; name: string; picUrl?: string }
    duration: number
}

export interface SongDetail {
    id: number
    name: string
    artists: string
    album: string
    coverUrl: string
    duration: number
}

export interface NeteaseConnectionResult {
    success: boolean
    error?: string
}

export interface SearchSongsInput {
    apiBaseUrl: string
    keywords: string
    limit?: number
}

export interface SongDetailInput {
    apiBaseUrl: string
    id: string
}

export interface TestConnectionInput {
    apiBaseUrl: string
}

/** Search songs via a self-hosted NeteaseCloudMusicApi service. */
export async function searchSongsTask(
    input: SearchSongsInput,
    ctx: PluginSandboxContext,
): Promise<SearchResult[]> {
    const base = String(input.apiBaseUrl || "").replace(/\/+$/, "")
    const limit = typeof input.limit === "number" && input.limit > 0 ? input.limit : 20
    const response = await ctx.fetch(
        base + "/search?keywords=" + encodeURIComponent(String(input.keywords || "")) + "&limit=" + String(limit),
        { method: "GET" },
    )
    if (!response.ok) throw new Error("Search failed: HTTP " + String(response.status))
    const data: any = await response.json()
    return (data && data.result && data.result.songs) || []
}

/** Fetch one song's display metadata. */
export async function getSongDetailTask(
    input: SongDetailInput,
    ctx: PluginSandboxContext,
): Promise<SongDetail | null> {
    const base = String(input.apiBaseUrl || "").replace(/\/+$/, "")
    const response = await ctx.fetch(
        base + "/song/detail?ids=" + encodeURIComponent(String(input.id || "")),
        { method: "GET" },
    )
    if (!response.ok) return null
    const data: any = await response.json()
    const song = data && data.songs && data.songs[0]
    if (!song) return null
    return {
        id: song.id,
        name: song.name,
        artists: Array.isArray(song.ar)
            ? song.ar.map((artist: any) => (artist && artist.name ? artist.name : "")).filter(Boolean).join(", ")
            : "",
        album: song.al && song.al.name ? song.al.name : "",
        coverUrl: song.al && song.al.picUrl ? song.al.picUrl : "",
        duration: typeof song.dt === "number" ? song.dt : 0,
    }
}

/** Probe a self-hosted NeteaseCloudMusicApi base URL. */
export async function testApiConnectionTask(
    input: TestConnectionInput,
    ctx: PluginSandboxContext,
): Promise<NeteaseConnectionResult> {
    try {
        const base = String(input.apiBaseUrl || "").replace(/\/+$/, "")
        const response = await ctx.fetch(base + "/search?keywords=test&limit=1", { method: "GET" })
        if (!response.ok) return { success: false, error: "HTTP " + String(response.status) }
        const data: any = await response.json()
        if (data && (data.code === 200 || data.result)) return { success: true }
        return { success: false, error: "Unexpected response format" }
    } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "Connection failed" }
    }
}

export const neteaseSandbox: PluginSandboxConfig = {
    tasks: {
        searchSongs: {
            handler: searchSongsTask,
            runtime: "node",
            permissions: ["http.request"],
            timeoutMs: 20_000,
            description: "Search songs through the configured NeteaseCloudMusicApi service.",
        },
        getSongDetail: {
            handler: getSongDetailTask,
            runtime: "node",
            permissions: ["http.request"],
            timeoutMs: 20_000,
            description: "Fetch display metadata for one song.",
        },
        testApiConnection: {
            handler: testApiConnectionTask,
            runtime: "node",
            permissions: ["http.request"],
            timeoutMs: 10_000,
            description: "Check whether the configured API service responds.",
        },
    },
}
