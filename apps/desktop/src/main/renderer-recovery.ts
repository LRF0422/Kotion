/**
 * Pure helpers for the renderer recovery flow (unresponsive / crashed page).
 *
 * Kept separate from Electron wiring so the URL rules are unit-testable without
 * starting the app: safe mode is expressed solely as `?knSafeMode=1` on the
 * renderer URL, and normal reloads preserve whatever mode the page is already in.
 */

export const SAFE_MODE_PARAM = 'knSafeMode'
export const SAFE_MODE_VALUE = '1'

/** Whether a renderer URL is currently in safe mode. Invalid URLs are not. */
export const isSafeModeUrl = (url: string | undefined | null): boolean => {
  if (!url) return false
  try {
    return new URL(url).searchParams.get(SAFE_MODE_PARAM) === SAFE_MODE_VALUE
  } catch {
    return false
  }
}

/**
 * Add or remove the safe-mode marker while preserving the current path/query/hash
 * (the app is a SPA, so the URL can carry the route the user was on when the
 * renderer died or hung).
 */
export const withSafeMode = (url: string, enabled: boolean): string => {
  try {
    const target = new URL(url)
    if (enabled) target.searchParams.set(SAFE_MODE_PARAM, SAFE_MODE_VALUE)
    else target.searchParams.delete(SAFE_MODE_PARAM)
    return target.toString()
  } catch {
    return url
  }
}
