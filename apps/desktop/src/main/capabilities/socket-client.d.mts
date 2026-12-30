/** Types for `socket-client.mjs`. Keep in step with the implementation. */

export interface OpenedSocket {
    socket: import('node:net').Socket
    encrypted: boolean
    remoteAddress: string
    remotePort: number
    markLocalClose: (graceful: boolean) => void
    /** Remove the lifecycle listeners from this socket (before a STARTTLS wrap). */
    detach: () => void
}

export function openSocket(options: {
    host: string
    port: number
    protocol: 'tcp' | 'tls'
    serverName: string
    tlsMode: 'strict' | 'relaxed'
    connectTimeoutMs: number
    ca?: string
    cert?: string
    key?: string
    passphrase?: string
    onData: (chunk: Buffer) => void
    onClose: (info: { local: boolean; graceful: boolean }) => void
    onError: (error: Error) => void
}): Promise<OpenedSocket>

export function startTlsSocket(
    socket: import('node:net').Socket,
    options: {
        host: string
        port: number
        serverName: string
        tlsMode: 'strict' | 'relaxed'
        connectTimeoutMs: number
        ca?: string
        cert?: string
        key?: string
        passphrase?: string
        onData: (chunk: Buffer) => void
        onClose: (info: { local: boolean; graceful: boolean }) => void
        onError: (error: Error) => void
    },
): Promise<OpenedSocket>

export function writeSocket(
    socket: import('node:net').Socket | undefined,
    buffer: Buffer,
): Promise<boolean>

export function closeSocket(
    socket: import('node:net').Socket | undefined,
    options?: { graceful?: boolean; markLocalClose?: (graceful: boolean) => void },
): boolean
