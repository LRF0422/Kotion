/**
 * Local-first Space/Page/Block local-store capability contract (`spacepage.*`).
 *
 * The main process answers with an envelope (not a thrown error) for the same
 * reason `storage.*` does: Electron flattens a rejected `ipcMain.handle` into
 * a message string, which would lose the {@link LocalStoreErrorCode} the
 * renderer needs in order to degrade deliberately.
 */

import type { LocalStoreErrorCode } from '../../domain/space-page/local-store'

/** Envelope every `spacepage.*` capability answers with. */
export type DesktopSpacePageEnvelope<T> =
    | { ok: true; value: T }
    | { ok: false; code: LocalStoreErrorCode; message: string }
