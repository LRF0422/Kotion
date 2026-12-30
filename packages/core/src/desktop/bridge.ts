import { DESKTOP_BRIDGE_VERSION } from '@kn/plugin-api'
// Claims the host-internal channel (remembered credentials) while the app
// bundle evaluates, before any plugin can. See ./host-channel.ts.
import './host-channel'
import { createStorageBridge, type StorageHostBridge } from './storage-bridge'
import { createSpacePageBridge } from './space-page-bridge'
import type {
    BackgroundBridge,
    BrowserBridge,
    DesktopBackgroundTickEvent,
    DesktopBridge,
    DesktopCapability,
    DesktopCapabilityContract,
    DesktopNetSocketEvent,
    DesktopOAuthCallbackResult,
    DesktopPlatform,
    DevBridge,
    DevScaffoldOptions,
    DevScaffoldResult,
    DevProjectEntry,
    DevListOptions,
    DevFileOptions,
    DevSessionStatus,
    DevStartOptions,
    DevBuildOptions,
    DevStatusOptions,
    DevLogsOptions,
    DevLogEntry,
    DevLogsSinceOptions,
    DevLogsPage,
    DevHostApiOptions,
    DevHostApiResult,
    DevFilesOptions,
    DevFilesResult,
    DevInstallOptions,
    DevInstallResult,
    DevRemoveOptions,
    DevRemoveResult,
    DevDeleteFileOptions,
    DevDeleteFileResult,
    TaskBridge,
    DesktopTaskStartOptions,
    DesktopTaskReportOptions,
    DesktopTaskReportResult,
    DesktopTaskLogsSinceOptions,
    DesktopTaskLogsPage,
    DesktopTaskListOptions,
    DesktopTaskGetOptions,
    DesktopTaskTouchOptions,
    DesktopTaskRemoveOptions,
    DesktopTaskRemoveResult,
    DesktopTaskFinishOptions,
    DesktopTaskCancelOptions,
    DesktopTaskCancelResult,
    DesktopTaskSnapshot,
    DesktopTaskEvent,
    NetBridge,
    SqliteBridge,
    DesktopSqliteOpenOptions,
    DesktopSqliteQueryOptions,
    DesktopSqliteExecOptions,
    NotificationBridge,
    SecretBridge,
    SshBridge,
    SshExecOptions,
    SshExecResult,
    SshForgetOptions,
    SshGrant,
    SshTransferOptions,
    SshTransferResult,
    SshSftpListOptions,
    SshSftpListResult,
    SshSftpMkdirOptions,
    SshSftpMutationResult,
    SshSftpPathOptions,
    SshSftpRemoveOptions,
    SshSftpRenameOptions,
    SshSftpStatResult,
    SshShellEvent,
    SshShellOpenOptions,
    SshShellResizeOptions,
    SshShellSession,
    SshShellTarget,
    SshShellWriteOptions,
    SshTunnelCloseOptions,
    SshTunnelEvent,
    SshTunnelOptions,
    SshTunnelSession,
    SshCredentialInput,
    SshCredentialMetadata,
    SshCredentialMutationResult,
} from '@kn/common'

/**
 * The raw bridge exposed by apps/desktop's preload script. Deliberately narrow:
 * a fixed capability list plus invoke/on — no ipcRenderer, no arbitrary channel.
 */
interface DesktopHostBridge {
    platform: string
    capabilities: readonly string[]
    invoke(capability: string, params?: unknown): Promise<unknown>
    on(event: string, listener: (value: unknown) => void): () => void
}

const readDesktopHost = (): DesktopHostBridge | undefined => {
    if (typeof window === 'undefined') return undefined
    const host = (window as unknown as { knDesktop?: DesktopHostBridge }).knDesktop
    return host && typeof host.invoke === 'function' ? host : undefined
}

/** Capabilities the studio runtime adds; their presence gates {@link DevBridge}. */
const DEV_CAPABILITIES: DesktopCapability[] = [
    'dev.start',
    'dev.stop',
    'dev.build',
    'dev.status',
    'dev.logs',
    'dev.logsSince',
    'dev.scaffold',
    'dev.list',
    'dev.readFile',
    'dev.writeFile',
    'dev.hostApi',
    'dev.files',
    'dev.installDependencies',
    'dev.remove',
    'dev.deleteFile',
]

const createDevBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): DevBridge | undefined => {
    if (!DEV_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        // A desktop build without the studio runtime: `desktop.dev` stays
        // undefined so the studio plugin can degrade instead of throwing.
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    const requireCapability = (capability: DesktopCapability) => {
        if (!capabilities.includes(capability)) {
            throw new Error(
                `This desktop build has no "${capability}" capability; update the desktop app to use the plugin studio.`,
            )
        }
    }

    return {
        start: (options: DevStartOptions): Promise<DevSessionStatus> => {
            requireCapability('dev.start')
            return invoke('dev.start', options)
        },
        stop: (options): Promise<boolean> => {
            requireCapability('dev.stop')
            return invoke('dev.stop', options)
        },
        build: (options: DevBuildOptions): Promise<DevSessionStatus> => {
            requireCapability('dev.build')
            return invoke('dev.build', options)
        },
        status: (options?: DevStatusOptions): Promise<DevSessionStatus[]> => {
            requireCapability('dev.status')
            return invoke('dev.status', options)
        },
        logs: (options: DevLogsOptions): Promise<DevLogEntry[]> => {
            requireCapability('dev.logs')
            return invoke('dev.logs', options)
        },
        logsSince: (options: DevLogsSinceOptions): Promise<DevLogsPage> => {
            requireCapability('dev.logsSince')
            return invoke('dev.logsSince', options)
        },
        scaffold: (options: DevScaffoldOptions): Promise<DevScaffoldResult> => {
            requireCapability('dev.scaffold')
            return invoke('dev.scaffold', options)
        },
        list: (options?: DevListOptions): Promise<DevProjectEntry[]> => {
            requireCapability('dev.list')
            return invoke('dev.list', options)
        },
        readFile: (options): Promise<string> => {
            requireCapability('dev.readFile')
            return invoke('dev.readFile', options)
        },
        writeFile: (options): Promise<void> => {
            requireCapability('dev.writeFile')
            return invoke('dev.writeFile', options)
        },
        hostApi: (options?: DevHostApiOptions): Promise<DevHostApiResult> => {
            requireCapability('dev.hostApi')
            return invoke('dev.hostApi', options)
        },
        files: (options: DevFilesOptions): Promise<DevFilesResult> => {
            requireCapability('dev.files')
            return invoke('dev.files', options)
        },
        installDependencies: (options: DevInstallOptions): Promise<DevInstallResult> => {
            requireCapability('dev.installDependencies')
            return invoke('dev.installDependencies', options)
        },
        removeProject: (options: DevRemoveOptions): Promise<DevRemoveResult> => {
            requireCapability('dev.remove')
            return invoke('dev.remove', options)
        },
        deleteFile: (options: DevDeleteFileOptions): Promise<DevDeleteFileResult> => {
            requireCapability('dev.deleteFile')
            return invoke('dev.deleteFile', options)
        },
        /**
         * The main process broadcasts one `dev` event channel; filtering by root
         * happens here so a studio panel only sees its own project's rebuilds.
         */
        onBuild: (listener, root) =>
            host.on('dev', (value) => {
                const payload = value as { type?: string; status?: DevSessionStatus }
                if (payload?.type !== 'build' || !payload.status) return
                if (root && payload.status.root !== root) return
                listener(payload.status)
            }),
    }
}

/** Capabilities the ssh group adds; their presence gates {@link SshBridge}. */
const SSH_CAPABILITIES: DesktopCapability[] = [
    'ssh.exec',
    'ssh.put',
    'ssh.get',
    'ssh.hosts',
    'ssh.forget',
    'ssh.sftpList',
    'ssh.sftpStat',
    'ssh.sftpMkdir',
    'ssh.sftpRename',
    'ssh.sftpRemove',
    'ssh.shellOpen',
    'ssh.shellWrite',
    'ssh.shellResize',
    'ssh.shellClose',
    'ssh.shells',
    'ssh.tunnelOpen',
    'ssh.tunnelClose',
    'ssh.tunnels',
    'ssh.credentialsAvailable',
    'ssh.credentialsList',
    'ssh.credentialsSet',
    'ssh.credentialsRemove',
]

const createSshBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): SshBridge | undefined => {
    if (!SSH_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        // A desktop build that predates the ssh group: `desktop.ssh` stays
        // undefined so plugins degrade instead of throwing per call.
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        exec: (options: SshExecOptions): Promise<SshExecResult> => invoke('ssh.exec', options),
        put: (options: SshTransferOptions): Promise<SshTransferResult> => invoke('ssh.put', options),
        get: (options: SshTransferOptions): Promise<SshTransferResult> => invoke('ssh.get', options),
        list: (options: SshSftpListOptions): Promise<SshSftpListResult> => invoke('ssh.sftpList', options),
        stat: (options: SshSftpPathOptions): Promise<SshSftpStatResult> => invoke('ssh.sftpStat', options),
        mkdir: (options: SshSftpMkdirOptions): Promise<SshSftpMutationResult> => invoke('ssh.sftpMkdir', options),
        rename: (options: SshSftpRenameOptions): Promise<SshSftpMutationResult> => invoke('ssh.sftpRename', options),
        remove: (options: SshSftpRemoveOptions): Promise<SshSftpMutationResult> => invoke('ssh.sftpRemove', options),
        shell: (options: SshShellOpenOptions): Promise<SshShellSession> => invoke('ssh.shellOpen', options),
        shellWrite: (options: SshShellWriteOptions): Promise<boolean> => invoke('ssh.shellWrite', options),
        shellResize: (options: SshShellResizeOptions): Promise<boolean> => invoke('ssh.shellResize', options),
        shellClose: (options: SshShellTarget): Promise<boolean> => invoke('ssh.shellClose', options),
        shellSessions: (): Promise<SshShellSession[]> => invoke('ssh.shells'),
        /**
         * One event channel for every session; filter by `sessionId` here so a
         * component only sees its own terminal.
         */
        onShell: (listener) =>
            host.on('ssh', (value) => {
                const payload = value as SshShellEvent
                // Tunnels share the channel; a terminal listener must not see
                // their lifecycle events (and vice versa in onTunnel below).
                if (!String(payload?.type ?? '').startsWith('shell-')) return
                listener(payload)
            }),
        tunnel: (options: SshTunnelOptions): Promise<SshTunnelSession> =>
            invoke('ssh.tunnelOpen', options),
        closeTunnel: (options: SshTunnelCloseOptions): Promise<boolean> =>
            invoke('ssh.tunnelClose', options),
        tunnels: (): Promise<SshTunnelSession[]> => invoke('ssh.tunnels'),
        /** Tunnel events ride the same `ssh` channel; filter to `tunnel-close`. */
        onTunnel: (listener) =>
            host.on('ssh', (value) => {
                const payload = value as SshTunnelEvent
                if (payload?.type !== 'tunnel-close') return
                listener(payload)
            }),
        hosts: (): Promise<SshGrant[]> => invoke('ssh.hosts'),
        forget: (options: SshForgetOptions): Promise<boolean> => invoke('ssh.forget', options),
        credentials: {
            available: (): Promise<boolean> => invoke('ssh.credentialsAvailable'),
            list: (): Promise<SshCredentialMetadata[]> => invoke('ssh.credentialsList'),
            set: (input: SshCredentialInput): Promise<SshCredentialMutationResult> =>
                invoke('ssh.credentialsSet', input),
            remove: (options: { id: string }): Promise<SshCredentialMutationResult> =>
                invoke('ssh.credentialsRemove', options),
        },
    }
}

/** Capabilities the net.socket group adds; their presence gates {@link NetBridge}. */
const NET_CAPABILITIES: DesktopCapability[] = [
    'net.socketOpen',
    'net.socketStartTls',
    'net.socketWrite',
    'net.socketClose',
    'net.socketSessions',
]

const createNetBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): NetBridge | undefined => {
    if (!NET_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        // A host without the raw-socket group (or a web build): `desktop.net`
        // stays undefined so a plugin degrades instead of throwing per call.
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        open: (options) => invoke('net.socketOpen', options),
        startTls: (options) => invoke('net.socketStartTls', options),
        write: (options) => invoke('net.socketWrite', options),
        close: (options) => invoke('net.socketClose', options),
        sessions: () => invoke('net.socketSessions'),
        onEvent: (listener) => host.on('net', (value) => listener(value as DesktopNetSocketEvent)),
    }
}

/** Capabilities the sqlite group adds; their presence gates {@link SqliteBridge}. */
const SQLITE_CAPABILITIES: DesktopCapability[] = [
    'sqlite.open',
    'sqlite.query',
    'sqlite.exec',
    'sqlite.close',
    'sqlite.sessions',
]

const createSqliteBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): SqliteBridge | undefined => {
    if (!SQLITE_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        // A host without the sqlite group (or a web build): `desktop.sqlite`
        // stays undefined so a plugin degrades instead of throwing per call.
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        open: (options: DesktopSqliteOpenOptions) => invoke('sqlite.open', options),
        query: (options: DesktopSqliteQueryOptions) => invoke('sqlite.query', options),
        exec: (options: DesktopSqliteExecOptions) => invoke('sqlite.exec', options),
        close: (options) => invoke('sqlite.close', options),
        sessions: () => invoke('sqlite.sessions'),
    }
}

/** Capabilities the browser/OAuth group adds; gates {@link BrowserBridge}. */
const BROWSER_CAPABILITIES: DesktopCapability[] = [
    'shell.browserOpen',
    'shell.oauthStart',
    'shell.oauthWait',
    'shell.oauthSessions',
    'shell.oauthCancel',
]

const createBrowserBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): BrowserBridge | undefined => {
    if (!BROWSER_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        open: (options) => invoke('shell.browserOpen', options),
        /**
         * The one-call round trip: bind the listener, open the authorization
         * URL, then await the redirect. The main process correlates the two
         * halves (it owns the pending wait), so this needs no `shell.oauthWait`
         * capability — an unclaimed session is simply cancelled on timeout.
         */
        oauth: async (options) => {
            const session = await invoke('shell.oauthStart', options)
            const wait = invoke('shell.oauthWait', { sessionId: session.sessionId }) as Promise<DesktopOAuthCallbackResult>
            if (options?.authorizeUrl) {
                try {
                    await invoke('shell.browserOpen', { url: options.authorizeUrl })
                } catch (error) {
                    // The URL never reached the browser: stop waiting instead of
                    // making the plugin sit out the full timeout.
                    await invoke('shell.oauthCancel', { sessionId: session.sessionId }).catch(() => false)
                    throw error
                }
            }
            return wait
        },
        startOAuth: (options) => invoke('shell.oauthStart', options),
        waitForOAuth: (options) =>
            invoke('shell.oauthWait', options) as Promise<DesktopOAuthCallbackResult>,
        oauthSessions: () => invoke('shell.oauthSessions'),
        cancelOAuth: (options) => invoke('shell.oauthCancel', options),
    }
}

/** Capabilities the secret-keychain group adds; gates {@link SecretBridge}. */
const SECRET_CAPABILITIES: DesktopCapability[] = [
    'storage.secretAvailable',
    'storage.secretSet',
    'storage.secretGet',
    'storage.secretHas',
    'storage.secretList',
    'storage.secretRemove',
    'storage.secretClear',
    'storage.secretNamespaces',
]

const createSecretBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): SecretBridge | undefined => {
    if (!SECRET_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        available: () => invoke('storage.secretAvailable'),
        set: (options) => invoke('storage.secretSet', options),
        get: (options) => invoke('storage.secretGet', options),
        has: (options) => invoke('storage.secretHas', options),
        list: (options) => invoke('storage.secretList', options),
        remove: (options) => invoke('storage.secretRemove', options),
        clear: (options) => invoke('storage.secretClear', options),
        namespaces: () => invoke('storage.secretNamespaces'),
    }
}

/** Capabilities the notification group adds; gates {@link NotificationBridge}. */
const NOTIFICATION_CAPABILITIES: DesktopCapability[] = [
    'notification.available',
    'notification.show',
    'notification.setBadge',
    'notification.clear',
]

const createNotificationBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): NotificationBridge | undefined => {
    if (!NOTIFICATION_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        available: () => invoke('notification.available'),
        show: (options) => invoke('notification.show', options),
        setBadge: (options) => invoke('notification.setBadge', options),
        clear: () => invoke('notification.clear'),
    }
}

/** Capabilities the background-timer group adds; gates {@link BackgroundBridge}. */
const BACKGROUND_CAPABILITIES: DesktopCapability[] = [
    'background.schedule',
    'background.list',
    'background.cancel',
    'background.cancelAll',
]

const createBackgroundBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): BackgroundBridge | undefined => {
    if (!BACKGROUND_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        schedule: (options) => invoke('background.schedule', options),
        list: () => invoke('background.list'),
        cancel: (options) => invoke('background.cancel', options),
        cancelAll: (options) => invoke('background.cancelAll', options),
        onTick: (listener) =>
            host.on('background', (value) => {
                const payload = value as DesktopBackgroundTickEvent
                if (payload?.taskId) listener(payload)
            }),
    }
}

/**
 * Task-group bridge (`desktop.tasks`).
 *
 * Kept as a separate factory like the other groups so a host without the
 * `task.*` capabilities degrades to `undefined` instead of throwing on first
 * use. The `runLongTask` helper in `@kn/common` already treats `undefined` as
 * "no host support" and no-ops, which is what lets a plugin adopt long-task
 * reporting unconditionally.
 */
/** Capabilities the generic long-task group adds; gates {@link TaskBridge}. */
const TASK_CAPABILITIES: DesktopCapability[] = [
    'task.start',
    'task.report',
    'task.logsSince',
    'task.list',
    'task.get',
    'task.touch',
    'task.remove',
    'task.finish',
    'task.cancel',
]

const createTaskBridge = (
    host: DesktopHostBridge,
    capabilities: readonly string[],
): TaskBridge | undefined => {
    if (!TASK_CAPABILITIES.some((capability) => capabilities.includes(capability))) {
        return undefined
    }

    const invoke = <C extends DesktopCapability>(capability: C, params?: unknown) =>
        host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>

    return {
        start: (options: DesktopTaskStartOptions): Promise<DesktopTaskSnapshot> =>
            invoke('task.start', options),
        report: (options: DesktopTaskReportOptions): Promise<DesktopTaskReportResult> =>
            invoke('task.report', options),
        logsSince: (options: DesktopTaskLogsSinceOptions): Promise<DesktopTaskLogsPage> =>
            invoke('task.logsSince', options),
        list: (options?: DesktopTaskListOptions): Promise<DesktopTaskSnapshot[]> =>
            invoke('task.list', options),
        get: (options: DesktopTaskGetOptions): Promise<DesktopTaskSnapshot | null> =>
            invoke('task.get', options),
        touch: (options: DesktopTaskTouchOptions): Promise<DesktopTaskSnapshot> =>
            invoke('task.touch', options),
        remove: (options: DesktopTaskRemoveOptions): Promise<DesktopTaskRemoveResult> =>
            invoke('task.remove', options),
        finish: (options: DesktopTaskFinishOptions): Promise<DesktopTaskSnapshot> =>
            invoke('task.finish', options),
        cancel: (options: DesktopTaskCancelOptions): Promise<DesktopTaskCancelResult> =>
            invoke('task.cancel', options),
        /** One `task` event channel; filter here so a panel only sees its task. */
        onEvent: (listener) =>
            host.on('task', (value) => listener(value as DesktopTaskEvent)),
    }
}

/**
 * Build the `desktop` core service, or undefined on the web (where the preload
 * bridge is absent). The host registers it via PluginManager coreServices.
 */
export const createDesktopBridge = (): DesktopBridge | undefined => {
    const host = readDesktopHost()
    if (!host) return undefined

    const capabilities = (host.capabilities ?? []) as DesktopCapability[]
    const dev = createDevBridge(host, capabilities)
    const storage = createStorageBridge(host, capabilities)
    const ssh = createSshBridge(host, capabilities)
    const net = createNetBridge(host, capabilities)
    const sqlite = createSqliteBridge(host, capabilities)
    const browser = createBrowserBridge(host, capabilities)
    const secrets = createSecretBridge(host, capabilities)
    const notifications = createNotificationBridge(host, capabilities)
    const background = createBackgroundBridge(host, capabilities)
    const tasks = createTaskBridge(host, capabilities)
    const spacePage = createSpacePageBridge(host, capabilities)

    return {
        version: DESKTOP_BRIDGE_VERSION,
        platform: (host.platform ?? 'other') as DesktopPlatform,
        capabilities,
        has: (capability) => capabilities.includes(capability),
        invoke: <C extends DesktopCapability>(
            capability: C,
            params?: DesktopCapabilityContract[C]['params'],
        ) => host.invoke(capability, params) as Promise<DesktopCapabilityContract[C]['result']>,
        onFullScreenChange: (listener) =>
            host.on('fullscreen', (value) => listener(Boolean(value))),
        on: (event, listener) => host.on(event, listener),
        ...(dev ? { dev } : {}),
        ...(storage ? { storage } : {}),
        ...(ssh ? { ssh } : {}),
        ...(net ? { net } : {}),
        ...(sqlite ? { sqlite } : {}),
        ...(browser ? { browser } : {}),
        ...(secrets ? { secrets } : {}),
        ...(notifications ? { notifications } : {}),
        ...(background ? { background } : {}),
        ...(tasks ? { tasks } : {}),
        ...(spacePage ? { spacePage } : {}),
    }
}
