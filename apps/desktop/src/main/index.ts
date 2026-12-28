import { app, shell, BrowserWindow, dialog, ipcMain, protocol, net, session } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { pathToFileURL } from 'url'
import { setupIpcHandlers } from './ipc'
import { isSafeModeUrl, withSafeMode } from './renderer-recovery'

// Cloud API origin the renderer talks to directly (no local data layer).
// The renderer runs on the `app://` origin in production, so responses from the
// cloud are cross-origin — inject permissive CORS headers in the main process.
const CLOUD_API_ORIGIN = 'https://kotion.top:888'

function setupCorsBypass(): void {
  const filter = { urls: [`${CLOUD_API_ORIGIN}/*`] }

  // Drop the `app://` Origin so the backend doesn't reject it by origin.
  session.defaultSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const requestHeaders = { ...details.requestHeaders }
    delete requestHeaders['Origin']
    delete requestHeaders['origin']
    callback({ requestHeaders })
  })

  // Allow the renderer to read cross-origin responses and pass CORS preflight.
  session.defaultSession.webRequest.onHeadersReceived(filter, (details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Access-Control-Allow-Origin': ['*'],
        'Access-Control-Allow-Methods': ['GET,POST,PUT,DELETE,PATCH,OPTIONS'],
        'Access-Control-Allow-Headers': ['*, Authorization, Content-Type']
      }
    })
  })
}

// Register custom scheme before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true
    }
  },
  {
    // Local file blobs (`knfile://files/<id>`): rendered by <img>/<video>/fetch
    // from the local file store; never leaves the machine.
    scheme: 'knfile',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

/** Set while the app is shutting down so a dying renderer is not "recovered". */
let isQuitting = false
app.on('before-quit', () => {
  isQuitting = true
})

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: true, // Show immediately
    autoHideMenuBar: true,
    // Use hidden title bar for seamless integration with app UI
    titleBarStyle: 'hiddenInset',
    // Position traffic lights (macOS window controls) with proper spacing
    trafficLightPosition: { x: 16, y: 13 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // The renderer runs on the app:// origin while the API lives on
      // https://kotion.top:888, and the gateway answers CORS preflight OPTIONS
      // with 401, so cross-origin XHR is blocked. Disable web security for the
      // trusted app shell. Replace with a main-process API proxy if/when the
      // gateway gains proper CORS handling.
      webSecurity: false,
    }
  })

  // Open DevTools in development mode
  if (is.dev) {
    mainWindow.webContents.openDevTools()
  }

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('Failed to load:', errorCode, errorDescription)
  })

  // Mirror the macOS fullscreen state into the renderer. Native fullscreen hides
  // the traffic lights, so the shell can drop its reserved title band.
  const sendFullscreen = (isFullscreen: boolean) =>
    mainWindow.webContents.send('desktop:event:fullscreen', isFullscreen)
  mainWindow.on('enter-full-screen', () => sendFullscreen(true))
  mainWindow.on('leave-full-screen', () => sendFullscreen(false))
  mainWindow.webContents.on('did-finish-load', () => sendFullscreen(mainWindow.isFullScreen()))

  // ---- renderer recovery -------------------------------------------------
  // Plugin UI still runs in this renderer. If it hangs or takes the process
  // down, the main process (which stays alive) offers a reload or a safe-mode
  // reload that starts with third-party plugins disabled.
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  const defaultRendererUrl = is.dev && rendererUrl ? rendererUrl : 'app://./'

  const loadRenderer = (safeMode: boolean): void => {
    if (mainWindow.isDestroyed()) return
    const target = withSafeMode(defaultRendererUrl, safeMode)
    console.log('Loading URL:', target)
    void mainWindow.loadURL(target).catch((error) => {
      console.error('Failed to load renderer:', error)
    })
  }

  const reloadRenderer = (safeMode: boolean): void => {
    if (mainWindow.isDestroyed()) return
    const current = mainWindow.webContents.getURL()
    // A normal reload of a page already in safe mode must not silently re-enable
    // plugins. Passing `safeMode: true` always writes the marker.
    const next = current
      ? withSafeMode(current, safeMode || isSafeModeUrl(current))
      : withSafeMode(defaultRendererUrl, safeMode)
    console.log('Reloading URL:', next)
    void mainWindow.loadURL(next).catch((error) => {
      console.error('Failed to reload renderer:', error)
    })
  }

  let recoveryPromptOpen = false
  const promptRecovery = async (kind: 'unresponsive' | 'crashed'): Promise<void> => {
    if (recoveryPromptOpen || mainWindow.isDestroyed()) return
    recoveryPromptOpen = true
    try {
      const zh = app.getLocale().toLowerCase().startsWith('zh')
      const safeNow = isSafeModeUrl(mainWindow.webContents.getURL())
      const message = kind === 'unresponsive'
        ? (zh ? 'Kotion 当前无响应' : 'Kotion is not responding')
        : (zh ? '页面进程已崩溃' : 'The page process crashed')
      const detail = safeNow
        ? (zh
            ? '当前已处于安全模式。可以重新加载页面，或继续等待。'
            : 'Safe mode is already active. Reload the page or keep waiting.')
        : (zh
            ? '可能是某个插件导致的。可以重新加载，或以安全模式重新加载（停用第三方插件）。'
            : 'A plugin may be responsible. Reload normally, or reload in safe mode (third-party plugins disabled).')
      const wait = zh ? '等待' : 'Wait'
      const reload = zh ? '重新加载' : 'Reload'
      const safeReload = zh ? '以安全模式重新加载' : 'Reload in safe mode'
      const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: zh ? 'Kotion 需要恢复' : 'Kotion needs recovery',
        message,
        detail,
        buttons: safeNow ? [wait, reload] : [wait, reload, safeReload],
        defaultId: 1,
        cancelId: 0,
        noLink: true,
      })
      if (mainWindow.isDestroyed()) return
      if (safeNow) {
        if (result.response === 1) reloadRenderer(true)
      } else if (result.response === 1) {
        reloadRenderer(false)
      } else if (result.response === 2) {
        reloadRenderer(true)
      }
    } catch (error) {
      console.error('Renderer recovery dialog failed:', error)
    } finally {
      recoveryPromptOpen = false
    }
  }

  let unresponsiveTimer: ReturnType<typeof setTimeout> | undefined
  mainWindow.on('unresponsive', () => {
    // Electron fires this when the renderer stops answering; wait a few more
    // seconds so a short legitimate blocking task does not prompt.
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer)
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = undefined
      if (!mainWindow.isDestroyed()) void promptRecovery('unresponsive')
    }, 4_000)
  })
  mainWindow.on('responsive', () => {
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer)
    unresponsiveTimer = undefined
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') return
    void promptRecovery('crashed')
  })
  mainWindow.on('closed', () => {
    if (unresponsiveTimer) clearTimeout(unresponsiveTimer)
    unresponsiveTimer = undefined
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Load the root path, not '/index.html': the SPA router derives its route
  // from window.location.pathname, and '/index.html' matches no route.
  loadRenderer(false)
}

// Optional remote-debugging port for local diagnostics (disabled by default).
if (process.env.KN_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.KN_DEBUG_PORT)
}

// The local-first store (including agent run/lease state) is owned by one app
// process. A second process would race the same SQLite rows outside the
// renderer's per-run serialization, so a second launch focuses the existing
// window instead of starting another writer.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed())
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })

  app.whenReady().then(async () => {
    // Allow the renderer to call the cloud API directly across origins.
    setupCorsBypass()

    // Setup IPC handlers (desktop-native capabilities only: fs/dialog/system)
    setupIpcHandlers()

    // Register custom protocol handler for SPA routing.
    protocol.handle('app', (request) => {
      const url = new URL(request.url)

      let filePath = url.pathname

      // For SPA routing: if the path doesn't have an extension, serve index.html
      if (!filePath.includes('.') || filePath === '/') {
        filePath = '/index.html'
      }

      const fullPath = join(__dirname, '../renderer', filePath)
      return net.fetch(pathToFileURL(fullPath).toString())
    })

    // Set app user model id for windows
    electronApp.setAppUserModelId('com.kn.desktop')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // IPC handlers
    ipcMain.on('ping', () => console.log('pong'))

    createWindow()

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

// Quit when all windows are closed, except on macOS.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
