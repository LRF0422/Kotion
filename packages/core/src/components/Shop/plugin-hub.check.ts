/**
 * Source guard for the local-first plugin-hub split.
 *
 * Signed-out users must reach a local plugin surface, never the marketplace.
 * The Shop itself is an optional-cloud screen: it may keep its server calls,
 * but App must mount it only behind the signed-in gate.
 *
 * Run with: pnpm --filter @kn/core check:plugin-hub
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

const src = (relative: string): string =>
    readFileSync(resolvePath(__dirname, '../../src', relative), 'utf8')

const app = src('App.tsx')
assert.ok(
    /element=\{<PluginHub\s*\/>\}/.test(app),
    'App must route /plugin-hub through the signed-in PluginHub gate',
)
assert.ok(
    !/element=\{<Shop\s*\/>\}/.test(app),
    'App must not mount the marketplace Shop directly',
)

const shop = src('components/Shop/index.tsx')
assert.ok(
    /export const PluginHub/.test(shop),
    'Shop must export a PluginHub route gate',
)
assert.ok(
    /useSelector\(/.test(shop) && /userInfo\?\.id/.test(shop),
    'the gate must read the signed-in account state',
)
assert.ok(
    /<LocalPluginManager\b/.test(shop),
    'signed-out visitors must get the local plugin manager',
)

const local = src('components/Shop/LocalPluginManager.tsx')
assert.ok(
    !/\buseApi\b|APIS\./.test(local),
    'the local plugin manager must not call server APIs',
)
assert.ok(
    /uninstallPlugin\(/.test(local),
    'the local plugin manager must uninstall through the local registry',
)
assert.ok(
    /source\s*!==\s*["']system["']/.test(local),
    'the local plugin manager must list user-installed plugins, not host internals',
)
assert.ok(
    /listPersistedBundles\(/.test(local),
    'the local plugin manager must list persisted (including failed/inactive) bundles',
)
assert.ok(
    /removePersistedBundle\(/.test(local),
    'the local plugin manager must allow removing an inactive persisted bundle',
)

const settings = src('components/settings/SeetingDlg.tsx')
assert.ok(
    /id:\s*["']LocalPlugins["']/.test(settings),
    'the settings navigation must expose a local-plugins entry',
)
assert.ok(
    /<LocalPluginManager\b/.test(settings),
    'the settings entry must render the local plugin manager',
)

const tour = src('components/Tour/builtin-tours.tsx')
assert.ok(
    /target:\s*["']\[data-tour="\/plugin-hub"\]["']/.test(tour),
    'the welcome tour must keep a reachable plugin-hub target',
)

console.log('plugin hub checks passed')
