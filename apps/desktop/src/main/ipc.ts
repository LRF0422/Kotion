import { ipcMain, dialog, app, BrowserWindow, desktopCapturer, nativeImage, screen, systemPreferences } from 'electron';
import * as fs from 'fs-extra';
import { lstatSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { join } from 'node:path';
import * as dns from 'node:dns';
import { isIP } from 'node:net';
import { setupDevIpcHandlers } from './plugin-dev/index';
import { setupSshIpcHandlers } from './ssh/index';
import { setupStorageHandlers } from './storage/index';
import { setupCapabilityHandlers, createElectronConfirm } from './capabilities/handlers';
import { setupConfirmIpcHandlers } from './confirm/index';
import { guardIpcHandler } from './ipc-guard';
import { setupPluginSandboxNodeIpc } from './plugin-sandbox/index';
import {
  chooseBodyRepresentation,
  decodeBody,
  detectCharset,
} from './capabilities/http-body.mjs';
import { classifyAddress, decideResolvedAddress, decideTarget } from './net-policy';
import { getNetPolicy, setNetPolicy } from './net-policy-store';
import { setupDomainHandlers } from './domain/index';
import { setupFileHandlers } from './files/index';
import {
  clearCredentials,
  isEncryptionAvailable,
  loadCredentials,
  saveCredentials,
} from './credentials';

/**
 * Desktop capability IPC handlers.
 *
 * The preload bridge only forwards the fixed desktop:<capability> channels, and
 * every handler validates its arguments here. File-system access is limited to
 * an allowlist of roots expressed as absolute paths + path.sep, which is
 * portable across macOS / Windows / Linux / HarmonyOS. Any path returned by a
 * native dialog is granted into the runtime allowlist.
 *
 * Both sides of the comparison are canonicalised (`realpath`) first: a prefix
 * check on the literal string would let a symlink inside an allowed root point
 * the read/write/remove anywhere on disk. Canonicalising the roots as well is
 * what keeps legitimate system links (macOS `/var` → `/private/var`, where the
 * temp dir lives) from being judged out of bounds.
 */

const isMissingPathError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * Resolve `resolved` to the path the kernel will actually touch. A path that
 * does not exist yet (the target of `fs.writeFile` / `fs.mkdir`) is
 * canonicalised up to its deepest existing ancestor and the missing tail is
 * re-appended; a dangling symlink anywhere on the way is refused, because the
 * write would otherwise land wherever that link points.
 */
const canonicalizePath = (resolved: string): string => {
  let base = resolved;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(base);
      return missing.length ? path.join(real, ...missing) : real;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    let dangling = false;
    try {
      dangling = lstatSync(base).isSymbolicLink();
    } catch {
      // Genuinely absent: keep walking up.
    }
    if (dangling) {
      throw new Error('desktop fs: path goes through a broken symbolic link: ' + base);
    }
    const parent = path.dirname(base);
    if (parent === base) return resolved;
    missing.unshift(path.basename(base));
    base = parent;
  }
};

const resolveAllowedRoots = (): string[] => {
  const names = ['documents', 'downloads', 'desktop', 'temp', 'userData'] as const;
  const roots: string[] = [];
  for (const name of names) {
    try {
      roots.push(canonicalizePath(path.resolve(app.getPath(name))));
    } catch {
      // Some platforms lack a given standard directory; skip it.
    }
  }
  return roots;
};

const allowedRoots = resolveAllowedRoots();
const grantedPaths = new Set<string>();

const grantPath = (target?: string | null): void => {
  if (!target) return;
  try {
    grantedPaths.add(canonicalizePath(path.resolve(target)));
  } catch {
    // ignore malformed paths
  }
};

const isWithin = (root: string, target: string): boolean =>
  target === root || target.startsWith(root + path.sep);

const assertAllowedPath = (target: unknown, field = 'path'): string => {
  if (typeof target !== 'string' || !target.trim()) {
    throw new Error('desktop fs: "' + field + '" must be a non-empty string');
  }
  const resolved = canonicalizePath(path.resolve(target));
  const allowed =
    allowedRoots.some((root) => isWithin(root, resolved)) ||
    [...grantedPaths].some((root) => isWithin(root, resolved));
  if (!allowed) {
    throw new Error('desktop fs: path is outside the allowed roots: ' + resolved);
  }
  return resolved;
};

// ---- http.request guards (SSRF) ------------------------------------------
// The Postman-style plugin proxies arbitrary APIs through the main process.
// Loopback / private / link-local / metadata targets are refused, on every
// redirect hop. Trusted-plugin model, but a compromised plugin must not reach
// the LAN — unless the user lifted that refusal themselves: the decision lives
// in ./net-policy and the user-facing switch in Settings (`net.policy.*`).
// Cloud metadata endpoints stay refused either way.
//
// `assertTargetAllowed` is exported because the other outbound capabilities
// (`ssh.*` in ./ssh, `net.socket*` in ./capabilities) must make the *same*
// decision; re-implementing it per capability is how a guard quietly diverges.

export const assertTargetAllowed = async (
    raw: string,
    denyMessage?: (detail: { resolved: boolean }) => string,
): Promise<URL> => {
    const policy = getNetPolicy()
    const decision = decideTarget(raw, policy)
    if (decision.action === 'deny') throw new Error(decision.reason)
    if (decision.action === 'allow') return decision.url

    // A hostname: resolve once, then judge every answer. Refusing when *any*
    // answer is blocked keeps a round-robin/dns-rebinding record from being the
    // one the connection happens to land on.
    const records = await dns.promises.lookup(decision.host, { all: true })
    if (!records.length) throw new Error('desktop http: cannot resolve host')
    for (const record of records) {
        const verdict = decideResolvedAddress(record.address, policy)
        if (verdict.action === 'deny') {
            // A capability with its own wording (ssh / net.socket) supplies its
            // own message; `http.request` keeps the guard's.
            throw new Error(denyMessage?.({ resolved: true }) ?? verdict.reason)
        }
    }
    return decision.url
}

/**
 * The same policy check for a bare `host` instead of a URL — what the raw-socket
 * capability needs. Kept next to `assertTargetAllowed` so both paths read the
 * same policy and the same address classifier.
 */
export const assertBareHostAllowed = async (
    host: string,
    reason: (detail: { resolved: boolean }) => string,
): Promise<string> => {
    const policy = getNetPolicy()
    if (isIP(host) !== 0) {
        const verdict = classifyAddress(host)
        if (verdict === 'metadata') throw new Error(reason({ resolved: false }))
        if (verdict === 'private' && !policy.allowPrivateNetwork) throw new Error(reason({ resolved: false }))
        return host
    }
    let records: Array<{ address: string }>
    try {
        records = await dns.promises.lookup(host, { all: true })
    } catch {
        throw new Error(`net.socket: cannot resolve host "${host}"`)
    }
    if (!records.length) throw new Error(`net.socket: cannot resolve host "${host}"`)
    for (const record of records) {
        const verdict = classifyAddress(record.address)
        if (verdict === 'metadata') throw new Error(reason({ resolved: true }))
        if (verdict === 'private' && !policy.allowPrivateNetwork) throw new Error(reason({ resolved: true }))
    }
    return host
}

const toHeaderRecord = (value: unknown): Record<string, string> => {
  const result: Record<string, string> = {};
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') result[key] = entry;
    }
  }
  return result;
};

const asRecord = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' ? (value as Record<string, any>) : {};

// ---- http.request response decoding --------------------------------------
// `bodyText` alone cannot carry a PNG or a PDF: the bytes are not UTF-8, so
// every binary consumer had to route through some other service. The helpers
// that decide text-vs-bytes (and which charset) live in
// ./capabilities/http-body.mjs, so they can be exercised directly by the
// capability smoke test. Re-exported below for that test's convenience.

type CapabilityHandler = (event: Electron.IpcMainInvokeEvent, params: unknown) => unknown;

/** Re-exported so the capability smoke test can exercise them directly. */
export {
  chooseBodyRepresentation as httpChooseBodyRepresentation,
  decodeBody as httpDecodeBody,
  detectCharset as httpDetectCharset,
};

/**
 * The few plugin-facing handlers that are also safe to call from the main-owned
 * sandbox process lane. Stored before the IPC wrapper so the process lane reuses
 * the exact same implementation (and network policy) as a renderer invoke.
 */
const UTILITY_CAPABILITY_HANDLERS = new Map<string, CapabilityHandler>();

const handle = (capability: string, fn: CapabilityHandler): void => {
  if (capability === 'http.request') UTILITY_CAPABILITY_HANDLERS.set(capability, fn);
  ipcMain.handle('desktop:' + capability, guardIpcHandler(capability, (event, params) => fn(event, params)));
};

export function setupIpcHandlers() {
  // ==================== host-owned confirmations ====================
  // Security gates (SSH, raw sockets, system browser) ask in their own
  // frameless window that renders the app's UI kit. Registered first so a gate
  // fired during plugin boot already has a place to ask.
  setupConfirmIpcHandlers();

  // ==================== plugin development (plugin-studio) ====================
  // Installed from here so it shares this module's fs allowlist: a dev project
  // root is only reachable if it lives in a standard user directory or in a
  // folder the user picked in a native dialog.
  const devManager = setupDevIpcHandlers({ assertAllowedPath });
  // The manager owns the dev-server child processes and nothing else calls
  // dispose(), so reap them on quit instead of leaving orphaned watchers.
  app.on('will-quit', () => devManager.dispose());

  // ==================== ssh ====================
  // The SSH capability (ssh2 in the main process, not the system ssh binary):
  // exec, SFTP, pty shells, and loopback port forwarding (-L tunnels and a -D
  // SOCKS5 proxy). Every target passes the network policy (private/loopback
  // refused by default) and the first use per host + operation class asks the
  // user in a host-owned dialog; local paths in transfer calls share this
  // module's fs allowlist. No credential ever enters the contract — auth is the
  // user's agent/keys or a host-stored credential resolved in the main process.
  setupSshIpcHandlers({ assertAllowedPath });

  // ==================== durable storage (SQLite) ====================
  // The main process is the database's only writer; the renderer reaches it
  // through the `storage.*` capability group (see ./storage). Opening here (and
  // never throwing) means a corrupt, locked or read-only file answers
  // `STORAGE_UNAVAILABLE` — the renderer service then degrades to session
  // memory, never to localStorage — instead of taking the window down with it.
  const storageRuntime = setupStorageHandlers();
  app.on('will-quit', () => storageRuntime.dispose());

  // ==================== generic plugin capabilities ====================
  // net.socket (raw TCP/TLS streams), shell (system browser + loopback OAuth
  // redirect), storage.secret (keychain-encrypted plugin KV), notification.*
  // and background.* (host-driven timers). All of it is protocol-agnostic: the
  // host moves bytes and owns the clock, a plugin owns the protocol. Outbound
  // connections go through `assertBareHostAllowed` so they obey the same
  // network policy (and the same switch) as http.request.
  const capabilityRuntime = setupCapabilityHandlers({
    assertAllowedPath,
    assertHostAllowed: (host, reason) => assertBareHostAllowed(host, reason),
    confirm: createElectronConfirm(),
  });
  app.on('will-quit', () => capabilityRuntime.dispose());

  // ==================== local-first domain data (SQLite) ====================
  // Its own file (`domain.db`): the domain schema has its own version, so a
  // different migration in another build cannot take the KV channel down, and
  // plugin databases stay independent. The renderer reads from here first and
  // never reaches the cloud for data it owns.
  const domainRuntime = setupDomainHandlers(storageRuntime.location);
  app.on('will-quit', () => domainRuntime.dispose());

  // ==================== local file store (SQLite + blobs) ====================
  // Its own database (`files.db`), kept apart from pages and KV. The capability
  // handlers back `file.*`; the same module registers the `knfile://` protocol
  // that serves blob bytes to media elements and fetch().
  const fileRuntime = setupFileHandlers(storageRuntime.location);
  app.on('will-quit', () => fileRuntime.dispose());

  // ==================== system ====================
  handle('system.info', () => ({
    version: app.getVersion(),
    name: app.getName(),
    platform: process.platform,
    arch: process.arch,
    userDataPath: app.getPath('userData'),
    locale: app.getLocale(),
  }));

  handle('system.paths', () => ({
    userData: app.getPath('userData'),
    downloads: app.getPath('downloads'),
    documents: app.getPath('documents'),
    desktop: app.getPath('desktop'),
    temp: app.getPath('temp'),
  }));

  // ==================== screen capture sources ====================
  // desktopCapturer is main-process only in Electron 17+. The renderer turns the
  // returned source ids into a MediaStream via getUserMedia(chromeMediaSource).
  handle('capture.sources', async (_event, raw) => {
    const params = asRecord(raw);
    const requested = Array.isArray(params.types) ? params.types : [];
    const types = requested.filter(
      (type: unknown) => type === 'screen' || type === 'window',
    ) as Array<'screen' | 'window'>;
    const thumbnailWidth = Math.min(Math.max(Number(params.thumbnailWidth) || 320, 64), 640);
    let sources: Electron.DesktopCapturerSource[];
    try {
      sources = await desktopCapturer.getSources({
        types: types.length ? types : ['screen', 'window'],
        thumbnailSize: { width: thumbnailWidth, height: Math.round(thumbnailWidth * 9 / 16) },
        fetchWindowIcons: false,
      });
    } catch (error) {
      // macOS gates screen capture behind TCC; surface an actionable message
      // instead of the raw "Failed to get sources." error.
      const status = process.platform === 'darwin'
        ? systemPreferences.getMediaAccessStatus('screen')
        : 'unknown';
      console.warn('[capture] getSources failed:', error);
      // The renderer localizes CAPTURE_PERMISSION:<status> into a full hint.
      throw new Error('CAPTURE_PERMISSION:' + status);
    }
    return sources.map((source) => ({
      id: source.id,
      name: source.name,
      displayId: source.display_id ?? '',
      thumbnail: source.thumbnail?.isEmpty() ? '' : source.thumbnail.toDataURL(),
    }));
  });

  // ==================== full-screen region capture ====================
  // Main captures the display at full resolution, opens an always-on-top window
  // covering it, and crops the selection itself — the frame never travels
  // through IPC and only the cropped PNG comes back.
  interface RegionSession {
    context: { url: string; width: number; height: number; locale: 'zh' | 'en' };
    resolve: (result: { imageDataUrl: string; width: number; height: number } | null) => void;
    win: BrowserWindow;
  }
  const regionSessions = new Map<number, RegionSession>();

  const permissionError = (): Error => {
    const status = process.platform === 'darwin'
      ? systemPreferences.getMediaAccessStatus('screen')
      : 'unknown';
    return new Error('CAPTURE_PERMISSION:' + status);
  };

  handle('capture.selectRegion', async (_event, raw) => {
    const params = asRecord(raw);
    const displays = screen.getAllDisplays();
    const display =
      displays.find((item) => params.displayId && String(item.id) === String(params.displayId)) ??
      screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const pixelWidth = Math.max(1, Math.round(display.bounds.width * display.scaleFactor));
    const pixelHeight = Math.max(1, Math.round(display.bounds.height * display.scaleFactor));

    let frame: Electron.NativeImage | undefined;
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: pixelWidth, height: pixelHeight },
      });
      const match = sources.find((item) => item.display_id === String(display.id)) ?? sources[0];
      frame = match?.thumbnail;
    } catch (error) {
      console.warn('[capture] region frame failed:', error);
    }
    if (!frame || frame.isEmpty()) throw permissionError();

    const size = frame.getSize();
    const context = {
      url: frame.toDataURL(),
      width: size.width,
      height: size.height,
      locale: (params.locale === 'en' ? 'en' : 'zh') as 'zh' | 'en',
    };

    return new Promise<{ imageDataUrl: string; width: number; height: number } | null>((resolve) => {
      const win = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        frame: false,
        show: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        backgroundColor: '#000000',
        webPreferences: {
          preload: join(__dirname, '../preload/index.js'),
          contextIsolation: true,
          sandbox: false,
        },
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      regionSessions.set(win.webContents.id, { context, resolve, win });

      win.on('closed', () => {
        const session = regionSessions.get(win.webContents.id);
        if (session) {
          regionSessions.delete(win.webContents.id);
          session.resolve(null);
        }
      });
      win.webContents.on('did-finish-load', () => {
        win.show();
        win.focus();
      });

      const devUrl = process.env['ELECTRON_RENDERER_URL'];
      if (!app.isPackaged && devUrl) {
        win.loadURL(devUrl + '/region.html');
      } else {
        win.loadURL('app://./region.html');
      }
    });
  });

  handle('capture.region.context', (event) => {
    const session = regionSessions.get(event.sender.id);
    if (!session) throw new Error('no active region session');
    return session.context;
  });

  handle('capture.region.submit', async (event, raw) => {
    const session = regionSessions.get(event.sender.id);
    if (!session) return;
    regionSessions.delete(event.sender.id);

    const rect =
      raw && typeof raw === 'object'
        ? (raw as { x: number; y: number; width: number; height: number })
        : null;

    try {
      if (!rect || rect.width < 1 || rect.height < 1) {
        session.resolve(null);
        return;
      }
      const x = Math.max(0, Math.round(rect.x));
      const y = Math.max(0, Math.round(rect.y));
      const width = Math.max(1, Math.min(Math.round(rect.width), session.context.width - x));
      const height = Math.max(1, Math.min(Math.round(rect.height), session.context.height - y));
      const cropped = nativeImage
        .createFromDataURL(session.context.url)
        .crop({ x, y, width, height });
      session.resolve({ imageDataUrl: cropped.toDataURL(), width, height });
    } catch (error) {
      console.warn('[capture] crop failed:', error);
      session.resolve(null);
    } finally {
      session.win.close();
    }
  });

  // ==================== http (main-process fetch; no CORS) ====================
  // Never injects the Kotion session token: the target is an arbitrary
  // third-party API, so credentials must come from the request itself.
  handle('http.request', async (_event, raw) => {
    const params = asRecord(raw);
    if (typeof params.url !== 'string' || !params.url.trim()) {
      throw new Error('desktop http: "url" is required');
    }
    const timeoutMs = Math.min(Math.max(Number(params.timeoutMs) || 30000, 1000), 120000);
    const maxBytes = Math.min(
      Math.max(Number(params.maxResponseBytes) || 5 * 1024 * 1024, 1024),
      20 * 1024 * 1024,
    );
    const method = String(params.method || 'GET').toUpperCase();
    const headers = toHeaderRecord(params.headers);
    const hasBody = method !== 'GET' && method !== 'HEAD';
    // Prefer a base64 binary body (e.g. release-asset uploads) over a text body.
    const body: string | Buffer | undefined = !hasBody
      ? undefined
      : typeof params.bodyBase64 === 'string' && params.bodyBase64.length > 0
        ? Buffer.from(params.bodyBase64, 'base64')
        : typeof params.body === 'string'
          ? params.body
          : undefined;

    const started = Date.now();
    const redirects: Array<{ status: number; location: string }> = [];
    let current = params.url;
    let response: Response | undefined;

    for (let hop = 0; hop <= 5; hop++) {
      const target = await assertTargetAllowed(current);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        response = await fetch(target, {
          method,
          headers,
          // Buffer is a valid undici BodyInit at runtime; the DOM lib types omit it.
          body: body as any,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        clearTimeout(timer);
        throw new Error('desktop http: request failed (' + (error as Error).message + ')');
      }
      clearTimeout(timer);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (location) {
          redirects.push({ status: response.status, location });
          current = new URL(location, target).toString();
          continue;
        }
      }
      break;
    }
    if (!response) throw new Error('desktop http: no response');

    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    const reader = response.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remaining = maxBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          total += remaining;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
    }

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    // ---- text or bytes? ------------------------------------------------
    // Attachments and inline images are not UTF-8, so a plugin that only has
    // `bodyText` cannot download them at all (the old shape forced every binary
    // consumer through a base64-JSON indirection in the backend). `auto` picks
    // by content type, with a UTF-8 sniff for undecidable ones; `text`/`base64`
    // override. Either way only ONE of the two fields carries the body, so a
    // 20 MB image does not also cost 20 MB of mojibake string.
    const responseBody = Buffer.concat(chunks);
    const contentType = response.headers.get('content-type') || '';
    const charset = detectCharset(contentType);
    const representation = chooseBodyRepresentation(
      params.responseType,
      contentType,
      responseBody,
    );
    const wantText = representation === 'text';

    return {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
      bodyText: wantText ? decodeBody(responseBody, charset) : '',
      bodyBase64: wantText ? '' : responseBody.toString('base64'),
      bodyEncoding: wantText ? 'text' : 'base64',
      isText: wantText,
      charset: wantText ? charset : '',
      bodyBytes: total,
      durationMs: Date.now() - started,
      truncated,
      redirects,
      finalUrl: current,
    };
  });

  // ==================== network policy (SSRF switch) ====================
  // Read/write the policy that `resolveAllowedTarget` consults. The switch is
  // what lets a LAN gateway (192.168.x / 10.x / a local dev service) be used at
  // all; it is a user preference, so the main process owns the file and the
  // settings UI only renders it. See ./net-policy-store.
  handle('net.policy.get', () => getNetPolicy());

  handle('net.policy.set', (_event, raw) => setNetPolicy(asRecord(raw)));

  // ==================== remembered login credentials ====================
  // The password is encrypted with the OS keychain by `safeStorage`; see
  // ./credentials.ts. These are host-internal channels, not plugin
  // capabilities: the preload keeps them out of the plugin whitelist and hands
  // them out once per renderer via `claimHost()`, which the app bundle takes
  // before any plugin code runs. The main process cannot tell plugin from app
  // code inside one window, so that claim is the gate.
  handle('credentials.available', () => isEncryptionAvailable());

  handle('credentials.load', () => loadCredentials());

  handle('credentials.save', (_event, raw) => {
    const params = asRecord(raw);
    return saveCredentials({
      account: params.account,
      password: params.password,
      autoLogin: params.autoLogin,
    });
  });

  handle('credentials.clear', () => clearCredentials());

  // ==================== dialog ====================
  handle('dialog.openFile', async (_event, raw) => {
    const options = asRecord(raw);
    const result = await dialog.showOpenDialog({
      title: typeof options.title === 'string' ? options.title : 'Select File',
      filters: Array.isArray(options.filters) ? options.filters : [{ name: 'All Files', extensions: ['*'] }],
      properties: options.multiSelections ? ['openFile', 'multiSelections'] : ['openFile'],
    });
    if (result.canceled) return { canceled: true, filePaths: [] };
    result.filePaths.forEach((filePath) => grantPath(filePath));
    return { canceled: false, filePaths: result.filePaths };
  });

  handle('dialog.openFolder', async (_event, raw) => {
    const options = asRecord(raw);
    const result = await dialog.showOpenDialog({
      title: typeof options.title === 'string' ? options.title : 'Select Folder',
      properties: ['openDirectory'],
    });
    if (result.canceled) return { canceled: true, folderPath: null };
    const folderPath = result.filePaths[0] ?? null;
    grantPath(folderPath);
    return { canceled: false, folderPath };
  });

  handle('dialog.saveFile', async (_event, raw) => {
    const options = asRecord(raw);
    const result = await dialog.showSaveDialog({
      title: typeof options.title === 'string' ? options.title : 'Save File',
      defaultPath: typeof options.defaultPath === 'string' ? options.defaultPath : app.getPath('downloads'),
      filters: Array.isArray(options.filters) ? options.filters : [{ name: 'All Files', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true, filePath: null };
    grantPath(result.filePath);
    return { canceled: false, filePath: result.filePath };
  });

  handle('dialog.message', async (_event, raw) => {
    const options = asRecord(raw);
    const result = await dialog.showMessageBox({
      type: options.type || 'info',
      title: typeof options.title === 'string' ? options.title : '',
      message: typeof options.message === 'string' ? options.message : '',
      detail: typeof options.detail === 'string' ? options.detail : undefined,
      buttons: Array.isArray(options.buttons) ? options.buttons : ['OK'],
    });
    return { response: result.response };
  });

  // ==================== fs (allowlisted) ====================
  handle('fs.readFile', async (_event, raw) => {
    try {
      const params = asRecord(raw);
      const filePath = assertAllowedPath(params.path);
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf-8';
      return { data: await fs.readFile(filePath, encoding as BufferEncoding) };
    } catch (error) {
      return { data: null, error: (error as Error).message };
    }
  });

  handle('fs.writeFile', async (_event, raw) => {
    try {
      const params = asRecord(raw);
      const filePath = assertAllowedPath(params.path);
      const encoding = params.encoding === 'base64' ? 'base64' : 'utf-8';
      await fs.writeFile(filePath, String(params.data ?? ''), encoding as BufferEncoding);
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('fs.exists', async (_event, raw) => {
    return fs.pathExists(assertAllowedPath(asRecord(raw).path));
  });

  handle('fs.mkdir', async (_event, raw) => {
    try {
      await fs.ensureDir(assertAllowedPath(asRecord(raw).path));
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('fs.remove', async (_event, raw) => {
    try {
      await fs.remove(assertAllowedPath(asRecord(raw).path));
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('fs.readdir', async (_event, raw) => {
    try {
      const dirPath = assertAllowedPath(asRecord(raw).path);
      const files = await fs.readdir(dirPath, { withFileTypes: true });
      return {
        data: files.map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
        })),
      };
    } catch (error) {
      return { data: [], error: (error as Error).message };
    }
  });

  handle('fs.stat', async (_event, raw) => {
    try {
      const stat = await fs.stat(assertAllowedPath(asRecord(raw).path));
      return {
        data: {
          size: stat.size,
          isDirectory: stat.isDirectory(),
          isFile: stat.isFile(),
          createdAt: stat.birthtime.getTime(),
          modifiedAt: stat.mtime.getTime(),
        },
      };
    } catch (error) {
      return { data: null, error: (error as Error).message };
    }
  });

  handle('fs.copy', async (_event, raw) => {
    try {
      const params = asRecord(raw);
      await fs.copy(assertAllowedPath(params.src, 'src'), assertAllowedPath(params.dest, 'dest'));
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('fs.move', async (_event, raw) => {
    try {
      const params = asRecord(raw);
      await fs.move(assertAllowedPath(params.src, 'src'), assertAllowedPath(params.dest, 'dest'));
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  // ==================== window (host controls) ====================
  handle('window.setFullScreen', (event, raw) => {
    BrowserWindow.fromWebContents(event.sender)?.setFullScreen(Boolean(asRecord(raw).value));
  });

  handle('window.isFullScreen', (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
  });

  // ==================== devtools (host controls) ====================
  handle('window.toggleDevTools', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.webContents.isDevToolsOpened()) win.webContents.closeDevTools();
    else win.webContents.openDevTools();
  });

  // ==================== app (host controls) ====================
  // The app menu's 退出 action. Quitting from the renderer keeps the menu a
  // single source of truth for the "leave the app" affordance.
  handle('app.quit', () => {
    app.quit();
  });

  handle('window.setTrafficLights', (event, raw) => {
    if (process.platform !== 'darwin') return;
    const win = BrowserWindow.fromWebContents(event.sender) as any;
    // Electron 33 exposes setWindowButtonPosition; older builds used
    // setTrafficLightPosition. Never throw here.
    const setPosition = win?.setWindowButtonPosition ?? win?.setTrafficLightPosition;
    if (typeof setPosition !== 'function') return;
    const { x, y } = asRecord(raw);
    if (typeof x !== 'number' || typeof y !== 'number') return;
    try {
      setPosition.call(win, { x, y });
    } catch (error) {
      console.warn('[desktop] failed to set traffic light position', error);
    }
  });

  // ==================== plugin sandbox process lane (host-internal) ====================
  // The renderer's PluginSandboxHost reaches these through the claimed host
  // channel only. The child process gets the same http.request implementation
  // registered above; no other capability is forwarded to it.
  setupPluginSandboxNodeIpc({
    invokeCapability: async (capability, params) => {
      if (capability !== 'http.request') {
        throw new Error(`Host capability "${capability}" is not available in the plugin process lane`);
      }
      const handler = UTILITY_CAPABILITY_HANDLERS.get(capability);
      if (!handler) throw new Error('desktop http.request handler is not registered');
      // The http.request handler never reads the IPC event (verified by its
      // signature); the process lane has no renderer event to provide.
      return await handler(undefined as unknown as Electron.IpcMainInvokeEvent, params);
    },
  });

  console.log('Desktop capability handlers ready');
}
