// Types for the narrow desktop capability bridge exposed by the preload script.
// Plugins must NOT use this global directly; they consume the `desktop` service
// from @kn/common (useOptionalService("desktop") / resolveOptionalService).

/** Host-internal channels (confirmation window, remembered credentials). */
interface DesktopHostInternalBridge {
  capabilities: readonly string[]
  invoke(capability: string, params?: unknown): Promise<unknown>
}

interface DesktopHostBridge {
  platform: string
  capabilities: readonly string[]
  invoke(capability: string, params?: unknown): Promise<unknown>
  on(event: string, listener: (value: unknown) => void): () => void
  /** Obtainable once per renderer; `undefined` on every later call. */
  claimHost(): DesktopHostInternalBridge | undefined
}

declare global {
  interface Window {
    knDesktop?: DesktopHostBridge
  }
}

export { }
