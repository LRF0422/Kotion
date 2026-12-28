/**
 * The full-page AI assistant is the workspace home.
 *
 * `/home` is the canonical homepage address. `/ai` is kept as an alias for
 * existing links and editor entry points, and both render the same surface.
 */
export const KERNEL_HOME_PATH = '/home'
export const KERNEL_HOME_ALIAS_PATH = '/ai'
export const KERNEL_HOME_PATHS = [KERNEL_HOME_PATH, KERNEL_HOME_ALIAS_PATH] as const

/** True for both addresses that render the full-page AI assistant. */
export const isKernelHomePath = (pathname: string): boolean => {
    const normalized = pathname.replace(/\/+$/, '') || '/'
    return (KERNEL_HOME_PATHS as readonly string[]).includes(normalized)
}
