/**
 * URL policy for images the agent may load.
 *
 * `authorizedFetch` attaches the user's OAuth bearer token to whatever URL it
 * receives. That is correct for the app's own API origins, but an image `src`
 * can come from an untrusted document or a model-supplied tool argument, so it
 * must never reach the authenticated wrapper unless it is on a trusted origin.
 *
 * Classification:
 *  - `data:` — inline payload, no network;
 *  - `blob:` / `knfile:` / `app:` — app-local, never authenticated;
 *  - `trusted` — http(s) on this document's origin or the configured API origin;
 *  - `remote` — any other public http(s) host, fetched without credentials.
 *
 * Unsupported schemes and literal loopback/private/link-local hosts are
 * rejected (SSRF). DNS answers cannot be inspected synchronously in a renderer;
 * remote images being credential-less and trusted origins being explicit are
 * the primary boundaries here.
 */

export interface ImageUrlPolicyOptions {
    /** The document base (normally `location.href`). Used to resolve relative srcs. */
    baseUrl?: string | null
    /** The configured API base; its origin is the only cross-origin trusted one. */
    apiBaseUrl?: string | null
}

export type ImageUrlKind = 'data' | 'local' | 'trusted' | 'remote'

export type ImageUrlPolicy =
    | { ok: true; kind: ImageUrlKind; href: string }
    | { ok: false; error: string }

function defaultBaseUrl(): string | undefined {
    const location = typeof globalThis !== 'undefined' ? (globalThis as any).location : undefined
    return typeof location?.href === 'string' ? location.href : undefined
}

function originKey(url: URL): string {
    return url.origin && url.origin !== 'null' ? url.origin : `${url.protocol}//${url.host}`
}

function trustedOrigins(options: ImageUrlPolicyOptions): Set<string> {
    const origins = new Set<string>()
    const baseRaw = options.baseUrl ?? defaultBaseUrl()
    let base: URL | null = null
    if (baseRaw) {
        try {
            base = new URL(baseRaw)
            origins.add(originKey(base))
        } catch {
            // A malformed base cannot make a URL trusted.
        }
    }
    if (options.apiBaseUrl) {
        try {
            const api = base ? new URL(options.apiBaseUrl, base) : new URL(options.apiBaseUrl)
            origins.add(originKey(api))
        } catch {
            // Relative API bases are resolved against the document when possible.
        }
    }
    return origins
}

function ipv4FromEmbedded(host: string): number[] | null {
    const groups = host.split(':').filter(Boolean)
    if (groups.length < 2) return null
    const tail = groups.slice(-2)
    if (!tail.every(part => /^[0-9a-f]{1,4}$/i.test(part))) return null
    const high = parseInt(tail[0], 16)
    const low = parseInt(tail[1], 16)
    return [(high >> 8) & 255, high & 255, (low >> 8) & 255, low & 255]
}

function isPrivateIpv4(parts: number[]): boolean {
    if (parts.length !== 4) return false
    const [a, b, c] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 192 && b === 0 && c === 0) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true
    return false
}

function isPrivateIpv6(hostname: string): boolean {
    const host = hostname.split('%')[0]
    if (!host) return true
    if (host === '::' || host === '::1') return true

    // IPv4-mapped / IPv4-compatible forms, compressed by the URL parser.
    if (host.startsWith('::ffff:') || host.startsWith('::')) {
        const embedded = ipv4FromEmbedded(host)
        if (embedded) return isPrivateIpv4(embedded)
        if (host.startsWith('::ffff:')) return false
        // Any other `::x` address is loopback/unspecified/reserved-shaped.
        return true
    }

    // Transition prefixes embed an IPv4 address; reject the whole prefix rather
    // than trying to route it.
    if (host.startsWith('2002:') || host.startsWith('2001:0:') || host === '2001::') return true

    const first = parseInt(host.split(':')[0] || '0', 16)
    if (!Number.isFinite(first)) return true
    if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true // ff00::/8 multicast
    return (first & 0xe000) !== 0x2000 // only global unicast (2000::/3) is public
}

/**
 * True for literal hosts that must not be fetched on behalf of the agent:
 * loopback, private, link-local, multicast, CGNAT and common internal names.
 *
 * This is intentionally conservative and only looks at the hostname; DNS
 * rebinding cannot be detected synchronously here.
 */
export function isPrivateOrLinkLocalHost(rawHostname: string): boolean {
    const hostname = rawHostname
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.+$/, '')
    if (!hostname) return true
    if (
        hostname === 'localhost'
        || hostname.endsWith('.localhost')
        || hostname === 'local'
        || hostname.endsWith('.local')
        || hostname.endsWith('.internal')
    ) {
        return true
    }
    if (hostname.includes(':')) return isPrivateIpv6(hostname)
    if (!hostname.includes('.')) return true

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
        const parts = hostname.split('.').map(Number)
        if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return true
        return isPrivateIpv4(parts)
    }
    return false
}

/**
 * Classify an image source before it is handed to fetch. Returning `kind`
 * instead of a boolean keeps the "never send credentials remotely" rule
 * explicit at the call site.
 */
export function classifyImageUrl(
    source: string,
    options: ImageUrlPolicyOptions = {},
): ImageUrlPolicy {
    if (typeof source !== 'string') return { ok: false, error: '图片地址必须是字符串' }
    const src = source.trim()
    if (!src) return { ok: false, error: '图片地址不能为空' }
    if (src.startsWith('data:')) return { ok: true, kind: 'data', href: src }

    const baseRaw = options.baseUrl ?? defaultBaseUrl()
    let base: URL | null = null
    if (baseRaw) {
        try {
            base = new URL(baseRaw)
        } catch {
            base = null
        }
    }
    let url: URL
    try {
        url = base ? new URL(src, base) : new URL(src)
    } catch {
        return { ok: false, error: '无法解析图片地址' }
    }

    const protocol = url.protocol.toLowerCase()
    if (protocol === 'blob:' || protocol === 'knfile:' || protocol === 'app:') {
        return { ok: true, kind: 'local', href: url.href }
    }
    if (protocol !== 'http:' && protocol !== 'https:') {
        return { ok: false, error: `不支持的图片地址协议：${protocol}` }
    }
    if (url.username || url.password) {
        return { ok: false, error: '图片地址不能包含用户名或密码' }
    }
    if (!url.hostname) return { ok: false, error: '图片地址缺少主机名' }

    if (trustedOrigins(options).has(originKey(url))) {
        return { ok: true, kind: 'trusted', href: url.href }
    }
    if (isPrivateOrLinkLocalHost(url.hostname)) {
        return { ok: false, error: `图片地址指向本机或内网，已拒绝：${url.hostname}` }
    }
    return { ok: true, kind: 'remote', href: url.href }
}
