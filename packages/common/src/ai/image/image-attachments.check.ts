/**
 * Image URL safety checks.
 *
 * The reader must never hand an untrusted image URL to `authorizedFetch` and
 * must refuse loopback/private hosts and unsupported schemes. Uses the real
 * `urlToAgentImage` with a stubbed global fetch + FileReader.
 *
 * Run with: `pnpm --filter @kn/common check:image`
 */

import { strict as assert } from 'node:assert'
import { classifyImageUrl, isPrivateOrLinkLocalHost } from './image-url-policy'
import { urlToAgentImage } from './image-attachments'

const originalFetch = globalThis.fetch
const calls: Array<{ url: string; init?: RequestInit }> = []

function installFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
    ;(globalThis as any).fetch = async (input: any, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : String(input?.url ?? input)
        calls.push({ url, init })
        return handler(url, init)
    }
}

function imageResponse(): Response {
    return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), {
        status: 200,
    })
}

class FakeFileReader {
    result: string | null = null
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    readAsDataURL(blob: Blob): void {
        this.result = `data:${blob.type || 'image/png'};base64,QUJD`
        queueMicrotask(() => this.onload?.())
    }
}

async function expectRejects(fn: () => Promise<unknown>, pattern: RegExp): Promise<void> {
    let error: unknown
    try {
        await fn()
    } catch (caught) {
        error = caught
    }
    assert.ok(error instanceof Error, 'expected the image load to reject')
    assert.match(error.message, pattern)
}

async function checkHostClassification(): Promise<void> {
    assert.equal(isPrivateOrLinkLocalHost('example.com'), false)
    assert.equal(isPrivateOrLinkLocalHost('127.0.0.1'), true)
    assert.equal(isPrivateOrLinkLocalHost('10.0.0.1'), true)
    assert.equal(isPrivateOrLinkLocalHost('172.16.0.1'), true)
    assert.equal(isPrivateOrLinkLocalHost('192.168.1.1'), true)
    assert.equal(isPrivateOrLinkLocalHost('169.254.169.254'), true)
    assert.equal(isPrivateOrLinkLocalHost('8.8.8.8'), false)
    assert.equal(isPrivateOrLinkLocalHost('localhost'), true)
    assert.equal(isPrivateOrLinkLocalHost('metadata.google.internal'), true)
    assert.equal(isPrivateOrLinkLocalHost('intranet'), true)
    assert.equal(isPrivateOrLinkLocalHost('[::1]'), true)
    assert.equal(isPrivateOrLinkLocalHost('[::ffff:7f00:1]'), true)
    assert.equal(isPrivateOrLinkLocalHost('[fe80::1]'), true)
    assert.equal(isPrivateOrLinkLocalHost('[fc00::1]'), true)
    assert.equal(isPrivateOrLinkLocalHost('[2606:4700:4700::1111]'), false)

    assert.equal(
        classifyImageUrl('https://cdn.example.com/a.png', { baseUrl: 'https://app.example/page' }).ok,
        true
    )
    const trusted = classifyImageUrl('https://api.example/a.png', {
        baseUrl: 'https://app.example/page',
        apiBaseUrl: 'https://api.example/api',
    })
    assert.equal(trusted.ok && trusted.kind, 'trusted')
    const remote = classifyImageUrl('https://cdn.example.com/a.png', {
        baseUrl: 'https://app.example/page',
        apiBaseUrl: 'https://api.example/api',
    })
    assert.equal(remote.ok && remote.kind, 'remote')
    const sameOrigin = classifyImageUrl('/assets/a.png', { baseUrl: 'https://app.example/page' })
    assert.equal(sameOrigin.ok && sameOrigin.kind, 'trusted')
}

async function checkRemoteNeverGetsCredentials(): Promise<void> {
    calls.length = 0
    installFetch(async (url, init) => {
        assert.equal(url, 'https://images.example.com/pic.png')
        assert.equal(init?.credentials, 'omit')
        assert.equal(init?.referrerPolicy, 'no-referrer')
        assert.equal(new Headers(init?.headers as HeadersInit | undefined).has('authorization'), false)
        return imageResponse()
    })
    const image = await urlToAgentImage('https://images.example.com/pic.png', 'alt', undefined, {
        baseUrl: 'https://app.example/page',
        apiBaseUrl: 'https://api.example/api',
    })
    assert.equal(image.mimeType, 'image/png')
    assert.equal(image.alt, 'alt')
    assert.ok(image.data.length > 0)
    assert.equal(calls.length, 1)

    // A CORS/network failure on a remote image must not fall back to the
    // bearer-aware wrapper (which would send the token to that origin).
    calls.length = 0
    installFetch(async () => {
        throw new TypeError('Failed to fetch')
    })
    await expectRejects(
        () => urlToAgentImage('https://images.example.com/pic.png', undefined, undefined, {
            baseUrl: 'https://app.example/page',
            apiBaseUrl: 'https://api.example/api',
        }),
        /Failed to fetch/
    )
    assert.equal(calls.length, 1, 'remote CORS failure must not trigger a second authenticated fetch')

    // A remote 401 is also final; it must not trigger token refresh / retry.
    calls.length = 0
    installFetch(async () => new Response('no', { status: 401 }))
    await expectRejects(
        () => urlToAgentImage('https://images.example.com/pic.png', undefined, undefined, {
            baseUrl: 'https://app.example/page',
            apiBaseUrl: 'https://api.example/api',
        }),
        /401/
    )
    assert.equal(calls.length, 1, 'remote 401 must not fall back to the authenticated wrapper')
}

async function checkTrustedOriginsUseCredentials(): Promise<void> {
    calls.length = 0
    installFetch(async (url, init) => {
        assert.equal(url, 'https://api.example/pic.png')
        assert.equal(init?.credentials, 'include')
        return imageResponse()
    })
    const image = await urlToAgentImage('https://api.example/pic.png', undefined, undefined, {
        baseUrl: 'https://app.example/page',
        apiBaseUrl: 'https://api.example/api',
    })
    assert.ok(image.data.length > 0)
    assert.equal(calls.length, 1, 'a trusted API-origin image uses the authenticated origin')

    calls.length = 0
    installFetch(async (url, init) => {
        assert.equal(url, 'https://app.example/assets/pic.png')
        assert.equal(init?.credentials, 'include')
        return imageResponse()
    })
    const same = await urlToAgentImage('/assets/pic.png', undefined, undefined, {
        baseUrl: 'https://app.example/page',
        apiBaseUrl: 'https://api.example/api',
    })
    assert.ok(same.data.length > 0)
    assert.equal(calls.length, 1)
}

async function checkUnsupportedAndPrivateSourcesAreRejected(): Promise<void> {
    calls.length = 0
    installFetch(async () => imageResponse())

    for (const src of [
        'http://127.0.0.1/a.png',
        'http://10.0.0.2/a.png',
        'http://169.254.169.254/latest/meta-data',
        'http://[::1]/a.png',
        'http://localhost/a.png',
        'http://foo.local/a.png',
        'http://0x7f000001/a.png',
    ]) {
        await expectRejects(
            () => urlToAgentImage(src, undefined, undefined, {
                baseUrl: 'https://app.example/page',
                apiBaseUrl: 'https://api.example/api',
            }),
            /本机|内网/
        )
    }
    for (const src of ['file:///etc/passwd', 'ftp://example.com/a.png', 'javascript:alert(1)']) {
        await expectRejects(
            () => urlToAgentImage(src, undefined, undefined, {
                baseUrl: 'https://app.example/page',
                apiBaseUrl: 'https://api.example/api',
            }),
            /不支持的图片地址协议/
        )
    }
    assert.equal(calls.length, 0, 'rejected URLs must never reach fetch')
}

async function checkDataUrlsStillWork(): Promise<void> {
    calls.length = 0
    installFetch(async () => imageResponse())
    const image = await urlToAgentImage('data:image/png;base64,QUJD', 'inline')
    assert.equal(image.mimeType, 'image/png')
    assert.equal(image.data, 'QUJD')
    assert.equal(image.alt, 'inline')
    assert.equal(calls.length, 0, 'data URLs do not touch the network')
}

async function checkLocalSchemesStayUnauthenticated(): Promise<void> {
    calls.length = 0
    installFetch(async (url, init) => {
        assert.equal(url, 'blob:https://app.example/uuid')
        assert.equal(init?.credentials, 'omit')
        return imageResponse()
    })
    const image = await urlToAgentImage('blob:https://app.example/uuid', undefined, undefined, {
        baseUrl: 'https://app.example/page',
    })
    assert.ok(image.data.length > 0)
    assert.equal(calls.length, 1)
}

async function main(): Promise<void> {
    ;(globalThis as any).FileReader = FakeFileReader
    try {
        await checkHostClassification()
        await checkRemoteNeverGetsCredentials()
        await checkTrustedOriginsUseCredentials()
        await checkUnsupportedAndPrivateSourcesAreRejected()
        await checkDataUrlsStillWork()
        await checkLocalSchemesStayUnauthenticated()
    } finally {
        globalThis.fetch = originalFetch
    }
    console.log('image-attachments checks passed')
}

void main().catch(error => {
    console.error(error)
    process.exitCode = 1
})
