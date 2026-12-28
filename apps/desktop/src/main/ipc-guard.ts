import type { IpcMainInvokeEvent } from 'electron'

export type DesktopIpcHandler = (event: IpcMainInvokeEvent, params: unknown) => unknown

/**
 * Wrap one `ipcMain.handle` implementation so a capability failure is logged
 * with the capability that caused it and always becomes a rejected invoke
 * promise (never an unhandled exception in the main process).
 *
 * Electron already routes a thrown handler error back to the renderer, so this
 * is deliberately not a behaviour change: the guard adds attribution and a
 * single place to enforce future per-capability budgets. We do NOT put a blanket
 * timeout here — `oauthWait`, `dialog.*`, large `fs.copy` and SSH/pty operations
 * legitimately wait for the user or a long transfer, and rejecting them early
 * would break working plugins. Per-capability budgets belong next to the
 * capability that owns them.
 */
export const guardIpcHandler = (capability: string, fn: DesktopIpcHandler): DesktopIpcHandler =>
  async (event, params) => {
    try {
      return await fn(event, params)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[desktop:${capability}] capability handler failed: ${message}`)
      throw error
    }
  }
