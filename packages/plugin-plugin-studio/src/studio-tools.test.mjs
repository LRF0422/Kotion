/**
 * Studio agent-tools test.
 *
 * Runs the real tool definitions against a recording fake of the `dev` bridge
 * and the plugin host, so it verifies the surface an agent actually sees: tool
 * names, schemas, and the exact capability calls each tool makes.
 *
 * This is the layer that makes "the agent creates the project itself" work, so
 * it is tested for behaviour, not just for existing.
 *
 * Run: node packages/plugin-plugin-studio/src/studio-tools.test.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createStudioTools } from './studio-tools.ts'
import { pluginAuthoringSkill } from './skills/plugin-authoring.ts'
import * as iconArt from './icons/icon-art.ts'
import * as uiCatalog from './ui/ui-catalog.ts'
import * as desktopCatalogModule from '../../common/src/core/desktop/catalog.ts'
// The resolver `readHostApiFile({ symbol })` really runs, so the catalogue's
// `readMore` calls are checked against it rather than against a copy.
import { findDeclaration, queryHostApi } from '../../../apps/desktop/src/main/plugin-dev/host-api.mjs'

/**
 * The host's capability catalogue, adapted exactly the way the plugin entry
 * (`index.tsx`) adapts it. Using the real catalogue here means the test also
 * catches drift between the studio's expectations and the shipped metadata.
 */
const toCatalogEntry = (meta) => ({
    name: meta.name,
    group: meta.group,
    summary: meta.summary,
    call: desktopCatalogModule.desktopCapabilityCall(meta),
    guards: [...desktopCatalogModule.desktopCapabilityGuards(meta)],
    example: meta.example,
    notes: meta.notes,
    availability: meta.availability,
})
const desktopCatalog = {
    groups: desktopCatalogModule.DESKTOP_CAPABILITY_GROUPS.map((group) => ({
        id: group.id,
        title: group.title,
        summary: group.summary,
        guards: [...(group.guards ?? [])],
        typesAt: group.typesAt,
    })),
    entries: desktopCatalogModule.DESKTOP_CAPABILITY_CATALOG.map(toCatalogEntry),
    guardNotes: { ...desktopCatalogModule.DESKTOP_CAPABILITY_GUARDS },
    find: (name) => {
        const meta = desktopCatalogModule.findDesktopCapabilityMeta(name)
        return meta ? toCatalogEntry(meta) : undefined
    },
    search: ({ query, group }) =>
        desktopCatalogModule.searchDesktopCapabilities({ query, group }).map(toCatalogEntry),
}

const results = []
const check = (name, condition, detail = '') => {
    results.push({ name, ok: Boolean(condition), detail })
    console.log(`${condition ? 'ok  ' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`)
}

/* The documented example intents must actually resolve — a Chinese keyword the
 * docs tell authors to try is a promise, not a suggestion. */
const INTENT_EXAMPLES = ['截屏', '文件', 'ssh 隧道', '通知']
check(
    'catalogue: the documented Chinese intents resolve',
    INTENT_EXAMPLES.every(
        (query) => desktopCatalogModule.searchDesktopCapabilities({ query }).length > 0,
    ),
    INTENT_EXAMPLES.map(
        (query) => `${query}=${desktopCatalogModule.searchDesktopCapabilities({ query }).length}`,
    ).join(', '),
)


/* ------------------------------------------------------------------ *
 * Recording fake of the two injected services.
 * ------------------------------------------------------------------ */
const calls = []
const installs = []
const focused = []
const ROOT = '/managed/agent-made-plugin'
const sessions = new Map()
const files = new Map()
let buildCounter = 0

const status = (root, buildCount, marker) => ({
    root,
    state: 'watching',
    plugin: { pluginKey: 'agent-made-plugin', name: 'Agent Made' },
    build: { code: `/* ${marker} */`, bytes: 12, durationMs: 5, modules: ['src/index.tsx'] },
    buildCount,
    updatedAt: Date.now(),
    watching: true,
})

const dev = {
    async scaffold(options) {
        calls.push(['scaffold', options])
        return {
            root: ROOT,
            pluginKey: options.pluginKey ?? options.name,
            template: options.template ?? 'panel',
            files: ['package.json', 'src/index.tsx'],
            managed: !options.parentDir,
        }
    },
    async list(options) {
        calls.push(['list', options])
        return [
            {
                root: ROOT,
                name: 'agent-made-plugin',
                pluginKey: 'agent-made-plugin',
                displayName: 'Agent Made',
                entry: `${ROOT}/src/index.tsx`,
                updatedAt: 1,
                active: sessions.has(ROOT),
            },
        ]
    },
    async start(options) {
        calls.push(['start', options])
        sessions.set(options.root, true)
        buildCounter += 1
        return status(options.root, buildCounter, `v${buildCounter}`)
    },
    async build(options) {
        calls.push(['build', options])
        buildCounter += 1
        sessions.set(options.root, true)
        return status(options.root, buildCounter, `v${buildCounter}`)
    },
    async stop(options) {
        calls.push(['stop', options])
        sessions.delete(options.root)
        return true
    },
    async status(options = {}) {
        calls.push(['status', options])
        if (options.root) return [status(options.root, buildCounter, `v${buildCounter}`)]
        return []
    },
    async logs(options) {
        calls.push(['logs', options])
        return [{ level: 'info', message: 'build ok', at: 1 }]
    },
    async readFile(options) {
        calls.push(['readFile', options])
        return files.has(options.path) ? files.get(options.path) : 'export const plugin = 1'
    },
    async writeFile(options) {
        calls.push(['writeFile', options])
        files.set(options.path, String(options.contents ?? ''))
    },
    async files(options = {}) {
        calls.push(['files', options])
        if (typeof options.pattern === 'string' && options.pattern) {
            const mode = options.outputMode ?? 'content'
            return {
                kind: 'grep',
                root: options.root,
                mode,
                pattern: options.pattern,
                matches:
                    mode === 'content'
                        ? [
                              {
                                  path: 'src/index.tsx',
                                  line: 2,
                                  text: 'export const x = useOptionalService("storage")',
                                  before: [{ line: 1, text: "import { useOptionalService } from '@kn/common'" }],
                                  after: [],
                              },
                          ]
                        : [],
                files: mode === 'files_with_matches' ? ['src/index.tsx'] : [],
                counts: mode === 'count' ? [{ path: 'src/index.tsx', count: 2 }] : [],
                scanned: 3,
                skippedLarge: 0,
                truncated: false,
                timedOut: false,
            }
        }
        if (typeof options.query === 'string' && options.query) {
            return {
                kind: 'search',
                root: options.root,
                matches: [{ path: 'src/index.tsx', line: 1, text: 'export const x = 1' }],
                truncated: false,
            }
        }
        return {
            kind: 'list',
            root: options.root,
            files: ['package.json', 'src/DevPanel.tsx', 'src/index.tsx'],
            truncated: false,
        }
    },
    async hostApi(options = {}) {
        calls.push(['hostApi', options])
        if (typeof options.query === 'string' && options.query) {
            return {
                kind: 'search',
                matches: [
                    {
                        package: '@kn/common',
                        path: 'src/core/dock.ts',
                        line: 35,
                        text: 'export interface DockPanelConfig {',
                    },
                ],
                truncated: false,
            }
        }
        if (Array.isArray(options.symbols) && options.symbols.length) {
            const known = {
                SshExecOptions: 'export interface SshExecOptions extends SshCallOptions {\n    command: string\n}\n',
                SshExecResult: 'export interface SshExecResult {\n    ok: boolean\n}\n',
                DesktopFileResult: 'export interface DesktopFileResult<T = never> {\n    data?: T | null\n}\n',
            }
            return {
                kind: 'declarations',
                declarations: options.symbols
                    .filter((symbol) => known[symbol])
                    .map((symbol) => ({
                        symbol,
                        package: '@kn/common',
                        path: 'src/core/desktop/ssh.ts',
                        startLine: 1,
                        endLine: 3,
                        totalLines: 100,
                        text: known[symbol],
                    })),
                missing: options.symbols.filter((symbol) => !known[symbol]),
            }
        }
        if (Array.isArray(options.members) && options.members.length) {
            const known = {
                'fs.readFile':
                    "    'fs.readFile': { params: { path: string; encoding?: 'utf8' | 'base64' }; result: DesktopFileResult<string> }",
                'ssh.exec': "    'ssh.exec': { params: SshExecOptions; result: SshExecResult }",
            }
            return {
                kind: 'contract',
                package: '@kn/common',
                path: options.path ?? 'src/core/desktop/contract.ts',
                entries: options.members
                    .filter((member) => known[member])
                    .map((member) => ({ member, startLine: 1, endLine: 1, totalLines: 200, text: known[member] })),
                missing: options.members.filter((member) => !known[member]),
            }
        }
        if (typeof options.path === 'string' && options.path) {
            if (typeof options.symbol === 'string' && options.symbol) {
                return {
                    kind: 'file',
                    package: '@kn/common',
                    path: options.path,
                    contents: 'export interface ' + options.symbol + ' {}',
                    bytes: 20,
                    symbol: options.symbol,
                    startLine: 10,
                    endLine: 12,
                    totalLines: 40,
                }
            }
            return {
                kind: 'file',
                package: '@kn/common',
                path: options.path,
                contents: 'export interface DockPanelConfig {}',
                bytes: 35,
            }
        }
        return {
            kind: 'list',
            root: '/repo',
            packages: [
                { name: '@kn/common', version: '0.0.16', root: '/repo/packages/common', entry: 'src/index.ts' },
            ],
        }
    },
    async installDependencies(options = {}) {
        calls.push(['installDependencies', options])
        return {
            ok: true,
            manager: 'npm',
            packages: options.packages ?? [],
            output: 'added 1 package',
        }
    },
    async removeProject(options = {}) {
        calls.push(['removeProject', options])
        return { root: options.root, removed: true, pluginKey: 'agent-made-plugin', name: 'Agent Made' }
    },
    async deleteFile(options = {}) {
        calls.push(['deleteFile', options])
        files.delete(options.path)
        return {
            root: options.root,
            path: options.path,
            relativePath: 'src/OldPanel.tsx',
            removed: true,
            bytes: 29,
            content: 'export const OldPanel = () => null\n',
            truncated: false,
        }
    },
}

/** The host's icon namespace (a slice of @kn/icon) + the real icon art module. */
const iconToolkit = {
    iconNames: () => [
        'ChartLine',
        'ChartBar',
        'ChartPie',
        'Music',
        'createLucideIcon',
        'default',
        'AiFillGithub',
        'TbBrandGithub',
    ],
    filterIconNames: iconArt.filterIconNames,
    suggestGlyphs: iconArt.suggestGlyphs,
    railIconSnippets: iconArt.railIconSnippets,
    applyIcon: iconArt.applyPluginIcon,
    readDeclaredIcon: iconArt.readDeclaredIcon,
    iconMimeType: iconArt.iconMimeType,
    isUploadableIcon: iconArt.isUploadableIcon,
}

/**
 * The host's `@kn/ui` namespace + the real catalogue module.
 *
 * The export list is the catalogue's own names minus one whole entry (so
 * "described but not shipped" is observable), plus two names the catalogue does
 * not describe and the module noise a real namespace carries.
 */
const UI_MISSING_ENTRY = 'Timeline'
const uiMissing = new Set(
    uiCatalog.entryExports(uiCatalog.UI_CATALOG.find((entry) => entry.name === UI_MISSING_ENTRY)),
)
const uiExportNames = [
    ...new Set(uiCatalog.UI_CATALOG.flatMap((entry) => uiCatalog.entryExports(entry))),
].filter((name) => !uiMissing.has(name) && name !== 'VariantProps' && name !== 'ChartConfig')
uiExportNames.push('KanbanBoard', 'useKanbanDrag', 'default', '__esModule')
const uiToolkit = {
    exportNames: () => uiExportNames,
    families: uiCatalog.UI_FAMILIES,
    rules: uiCatalog.UI_RULES,
    catalog: uiCatalog.UI_CATALOG,
    search: uiCatalog.searchUiCatalog,
    availability: uiCatalog.entryAvailability,
    uncatalogued: uiCatalog.uncataloguedUiExports,
    matchNames: uiCatalog.matchUiExportNames,
    importLine: uiCatalog.uiImportLine,
}

/**
 * The registry stub.
 *
 * Held by **pluginKey**, like the real registry, and resolved leniently for a
 * name — the same two properties the manager guarantees, and the reason the studio
 * now uninstalls by key: a manifest `name` is a label, not the entry's identity.
 */
const REGISTRY_KEY = 'agent-made-plugin'
const pluginHost = {
    active: new Set([REGISTRY_KEY]),
    async installFromSource(options) {
        installs.push(options)
        return true
    },
    has(identifier) {
        return this.active.has(identifier)
            || (identifier === 'Agent Made' && this.active.has(REGISTRY_KEY))
    },
    uninstall(identifier) {
        calls.push(['uninstall', identifier])
        if (this.active.has(identifier)) return this.active.delete(identifier)
        if (identifier === 'Agent Made') return this.active.delete(REGISTRY_KEY)
        return false
    },
}

/** Host globals the studio may declare as `externals`. */
const hostGlobals = { React: {}, ReactDOM: {}, common: {}, ui: {}, icon: {}, editor: {}, pluginApi: {}, svelte: {} }

/** The host's service registry view (names + owners), as the studio reads it. */
const serviceRegistry = {
    services: {
        spacePageService: {},
        fileService: {},
        uploadTaskService: {},
        desktop: {},
        pluginManagement: {},
        'mermaid:render': {},
    },
    owners: {
        spacePageService: { type: 'core' },
        fileService: { type: 'core' },
        uploadTaskService: { type: 'core' },
        desktop: { type: 'core' },
        pluginManagement: { type: 'core' },
        'mermaid:render': { type: 'plugin', pluginName: 'Mermaid' },
    },
    getAll() {
        return this.services
    },
    getOwner(name) {
        return this.owners[name]
    },
}

const marketplace = {
    async listMine() {
        return [
            { id: 11, name: 'Agent Made', pluginKey: 'agent-made-plugin', version: '1.0.0', status: 'DONE' },
        ]
    },
    async listInstalled() {
        return []
    },
    async uploadArtifact(options) {
        calls.push(['uploadArtifact', { fileName: options.fileName, bytes: options.data?.size ?? 0, type: options.data?.type ?? null }])
        return { resourcePath: 'plugins/' + options.fileName, integrity: 'sha256-abc' }
    },
    async submit(input) {
        calls.push(['submit', input])
        return { id: 12 }
    },
    async publishVersion(id, input) {
        calls.push(['publishVersion', { id, input }])
        return { id }
    },
    async upgrade(versionId) {
        calls.push(['upgrade', versionId])
    },
}

/**
 * The host's dev-session binding, as the tools see it.
 *
 * When it is present the tools drive *it* instead of installing bundles
 * themselves: the binding belongs to the host, so a watched project keeps
 * hot-reloading the window while nobody is looking at the studio page.
 */
const devHost = {
    watched: [],
    buildCalls: [],
    unwatched: [],
    /** What the next install reports. */
    outcome: { ok: true, mode: 'installed', key: 'agent-made-plugin', name: 'Agent Made' },
    async watch(project) {
        this.watched.push(project)
        return { ...project, buildCount: 1, lastRejected: this.outcome.ok === false, outcome: this.outcome }
    },
    unwatch(root) {
        this.unwatched.push(root)
    },
    async build(options) {
        this.buildCalls.push(options)
        // Delegate to the same fake session the tools use, so the whole suite
        // exercises the host path (a status plus an outcome) rather than a stub.
        const status = await dev.build({
            root: options.root,
            writeToDisk: options.writeToDisk,
            externals: options.externals,
        })
        return { status, outcome: this.outcome }
    },
}

/**
 * A fake `desktop` core service: capability discovery reads the live bridge, so
 * the test supplies a realistic whitelist plus the typed groups.
 */
const desktopBridge = {
    platform: 'darwin',
    capabilities: [
        'system.info',
        'fs.readFile',
        'fs.writeFile',
        'dialog.openFile',
        'http.request',
        'net.policy.get',
        'ssh.exec',
        'ssh.put',
        'ssh.get',
        'ssh.hosts',
        'ssh.forget',
        'dev.start',
        'dev.build',
        'vertex.made.up',
    ],
    has: (capability) => desktopBridge.capabilities.includes(capability),
    dev: { start: () => undefined, build: () => undefined, stop: () => undefined, status: () => undefined },
    ssh: { exec: () => undefined, put: () => undefined, get: () => undefined, hosts: () => undefined, forget: () => undefined },
    storage: { info: () => undefined, get: () => undefined, set: () => undefined },
    version: '2.2.0',
}

const tools = createStudioTools({
    getDev: () => dev,
    getDesktop: () => desktopBridge,
    getDesktopCatalog: () => desktopCatalog,
    getPluginHost: () => pluginHost,
    getDevHost: () => devHost,
    getMarketplace: () => marketplace,
    getHostGlobals: () => hostGlobals,
    getServiceRegistry: () => serviceRegistry,
    getIconToolkit: () => iconToolkit,
    getUiToolkit: () => uiToolkit,
    focusArtifactResult: (tool, result, args) => {
        focused.push({ tool, result, args })
        return true
    },
})
const names = Object.keys(tools)

/* ------------------------------------------------------------------ *
 * Tool surface
 * ------------------------------------------------------------------ */
const EXPECTED = [
    'listPluginProjects',
    'createPluginProject',
    'writePluginProjectFile',
    'readPluginProjectFile',
    'editPluginProjectFile',
    'listPluginProjectFiles',
    'searchPluginProject',
    'grepPluginProject',
    'installPluginDependencies',
    'listMyPlugins',
    'publishPluginProject',
    'upgradePluginVersion',
    'runPluginProject',
    'buildPluginProject',
    'stopPluginProject',
    'deletePluginProject',
    'deletePluginProjectFile',
    'pluginProjectLogs',
    'listPluginServices',
    'getPluginService',
    'listAgentTargets',
    'listPluginIcons',
    'listUiComponents',
    'generatePluginIcon',
    'listHostGlobals',
    'listDesktopCapabilities',
    'getDesktopCapability',
    'listHostApiPackages',
    'searchHostApi',
    'readHostApiFile',
]
check('surface: all tools present', EXPECTED.every((name) => names.includes(name)), names.join(', '))

for (const name of EXPECTED) {
    const tool = tools[name]
    check(`surface: ${name} has a description`, typeof tool?.description === 'string' && tool.description.length > 20)
    check(`surface: ${name} has an object schema`, tool?.inputSchema?.type === 'object')
    check(`surface: ${name} is executable`, typeof tool?.execute === 'function')
}

check(
    'surface: schemas declare required args',
    tools.createPluginProject.inputSchema.required.includes('name') &&
        tools.runPluginProject.inputSchema.required.includes('root') &&
        tools.writePluginProjectFile.inputSchema.required.includes('contents'),
)
check(
    'surface: read-only tools flagged',
    tools.listPluginProjects.readOnly === true
        && tools.readPluginProjectFile.readOnly === true
        && tools.listHostGlobals.readOnly === true
        && tools.listDesktopCapabilities.readOnly === true
        && tools.getDesktopCapability.readOnly === true
        && tools.listPluginServices.readOnly === true
        && tools.getPluginService.readOnly === true
        && tools.listAgentTargets.readOnly === true,
)
check(
    'surface: create does not require a directory',
    !tools.createPluginProject.inputSchema.required.includes('parentDir'),
)

/* ------------------------------------------------------------------ *
 * Behaviour: create -> write -> read -> run -> build -> list -> logs -> stop
 * ------------------------------------------------------------------ */
const created = await tools.createPluginProject.execute({ name: 'agent-made-plugin', displayName: 'Agent Made' })
check('create: reports a managed project', created.managed === true, `root=${created.root}`)
check(
    'create: scaffold called without parentDir',
    calls.some(([name, args]) => name === 'scaffold' && args.name === 'agent-made-plugin' && args.parentDir === undefined),
)
check('create: returns next step', typeof created.next === 'string' && created.next.includes('writePluginProjectFile'))

const written = await tools.writePluginProjectFile.execute({
    path: `${ROOT}/src/index.tsx`,
    contents: 'export const x = 1',
})
check('write: forwards contents', written.ok === true && written.bytes === 'export const x = 1'.length)
check(
    'write: reaches dev.writeFile',
    calls.some(
        ([name, args]) =>
            name === 'writeFile' && args.path === `${ROOT}/src/index.tsx` && args.contents === 'export const x = 1',
    ),
)

const read = await tools.readPluginProjectFile.execute({ path: `${ROOT}/src/index.tsx` })
check(
    'read: returns line-numbered content',
    read.totalLines === 1 && read.lines[0]?.text === 'export const x = 1',
    JSON.stringify(read.lines),
)

// Large reads must stay below the engine's per-result cap in serialized
// characters, not just in line count; otherwise it keeps only the head and
// tail and the model re-reads the same file forever.
const bigPath = `${ROOT}/src/Big.ts`
const bigLines = Array.from(
    { length: 120 },
    (_, index) => `export const line${index + 1} = '${'x'.repeat(180)}'`,
)
files.set(bigPath, bigLines.join('\n'))
const firstPage = await tools.readPluginProjectFile.execute({ path: bigPath, limit: 120 })
check(
    'read: a large page stays under the engine tool-result cap',
    JSON.stringify(firstPage).length < 12_000
        && firstPage.truncated === true
        && firstPage.hasMore === true
        && firstPage.nextOffset === firstPage.endLine + 1,
    `chars=${JSON.stringify(firstPage).length} next=${firstPage.nextOffset}`,
)
check(
    'read: a paged result keeps contiguous lines and reports where to continue',
    firstPage.lines.length > 0
        && firstPage.startLine === 1
        && firstPage.endLine === firstPage.lines[firstPage.lines.length - 1].number
        && firstPage.nextOffset === firstPage.endLine + 1
        && firstPage.lines.every((line, index) => line.number === index + 1),
    JSON.stringify({ start: firstPage.startLine, end: firstPage.endLine, lines: firstPage.lines.length }),
)
let cursor = firstPage.nextOffset
const seenLines = new Set(firstPage.lines.map((line) => line.number))
while (cursor !== undefined) {
    const page = await tools.readPluginProjectFile.execute({ path: bigPath, offset: cursor, limit: 120 })
    for (const line of page.lines) seenLines.add(line.number)
    cursor = page.nextOffset
}
check(
    'read: following nextOffset covers the file exactly once',
    seenLines.size === bigLines.length
        && [...seenLines].every((lineNumber, index) => lineNumber === index + 1),
    `${seenLines.size}/${bigLines.length}`,
)

const longLinePath = `${ROOT}/src/LongLine.ts`
files.set(longLinePath, 'a'.repeat(10_000) + '\nsecond')
const longLine = await tools.readPluginProjectFile.execute({ path: longLinePath })
check(
    'read: a very long line is clipped with an explicit marker',
    longLine.lineTruncated === true
        && longLine.lines[0].text.length <= 4_100
        && /line truncated to 4000 chars/.test(longLine.lines[0].text)
        && JSON.stringify(longLine).length < 12_000,
    `chars=${JSON.stringify(longLine).length}`,
)
check(
    'read: long-line clipping still returns the following line',
    longLine.lines[1]?.text === 'second',
    JSON.stringify(longLine.lines[1]),
)

/* DSH-style targeted edit, with the read-before-edit observation policy. */
const edited = await tools.editPluginProjectFile.execute({
    path: `${ROOT}/src/index.tsx`,
    oldString: 'export const x = 1',
    newString: 'export const x = 2',
})
check('edit: applies a unique replacement', edited.ok === true && edited.replacements === 1 && edited.totalLines === 1)
check(
    'edit: writes the new content',
    files.get(`${ROOT}/src/index.tsx`) === 'export const x = 2',
    files.get(`${ROOT}/src/index.tsx`),
)

let unreadEdit = ''
try {
    await tools.editPluginProjectFile.execute({ path: `${ROOT}/src/NeverRead.tsx`, oldString: 'a', newString: 'b' })
} catch (error) {
    unreadEdit = error.message
}
check('edit: refuses an unread file', /readPluginProjectFile/.test(unreadEdit), unreadEdit)

let missingText = ''
try {
    await tools.editPluginProjectFile.execute({ path: `${ROOT}/src/index.tsx`, oldString: 'NOT_PRESENT', newString: 'x' })
} catch (error) {
    missingText = error.message
}
check('edit: refuses a missing oldString', /不存在/.test(missingText), missingText)

const projectFiles = await tools.listPluginProjectFiles.execute({ root: ROOT })
check(
    'files: lists project files',
    projectFiles.count === 3 && projectFiles.files.includes('src/index.tsx'),
    JSON.stringify(projectFiles.files),
)
const projectSearch = await tools.searchPluginProject.execute({ root: ROOT, query: 'export' })
check(
    'files: searches the project',
    projectSearch.count === 1 && projectSearch.matches[0].line === 1,
    JSON.stringify(projectSearch.matches),
)
check('files: list reached dev.files', calls.some(([name, args]) => name === 'files' && !args.query))
check('files: search reached dev.files', calls.some(([name, args]) => name === 'files' && args.query === 'export'))

const grepped = await tools.grepPluginProject.execute({
    root: ROOT,
    pattern: 'useOptionalService\\(',
    include: '*.tsx',
    ignoreCase: true,
    context: 1,
})
check(
    'grep: returns matches with line + context',
    grepped.count === 1 && grepped.matches[0].line === 2 && grepped.matches[0].before[0].text.startsWith('import'),
    JSON.stringify(grepped),
)
check(
    'grep: forwards pattern/include/ignoreCase/context to dev.files',
    calls.some(
        ([name, args]) =>
            name === 'files' &&
            args.pattern === 'useOptionalService\\(' &&
            args.include === '*.tsx' &&
            args.ignoreCase === true &&
            args.context === 1,
    ),
)
check('grep: reports scanned/truncated so a partial result is visible', grepped.scanned === 3 && grepped.truncated === false)

const grepFiles = await tools.grepPluginProject.execute({ root: ROOT, pattern: 'export', outputMode: 'files_with_matches' })
check('grep: files mode returns paths', grepFiles.mode === 'files_with_matches' && grepFiles.files[0] === 'src/index.tsx', JSON.stringify(grepFiles))
const grepCounts = await tools.grepPluginProject.execute({ root: ROOT, pattern: 'export', outputMode: 'count' })
check('grep: count mode returns per-file counts', grepCounts.counts[0].count === 2, JSON.stringify(grepCounts))
check('grep: tool is read-only', tools.grepPluginProject.readOnly === true)
check(
    'grep: schema requires root + pattern',
    JSON.stringify(tools.grepPluginProject.inputSchema.required) === JSON.stringify(['root', 'pattern']),
    JSON.stringify(tools.grepPluginProject.inputSchema.required),
)
check(
    'grep: description teaches regex escaping',
    /正则/.test(tools.grepPluginProject.description) && /转义/.test(tools.grepPluginProject.description),
)

const installed = await tools.installPluginDependencies.execute({ root: ROOT, packages: ['date-fns@^3'] })
check(
    'install: reports success',
    installed.ok === true && installed.manager === 'npm' && installed.packages[0] === 'date-fns@^3',
    JSON.stringify(installed),
)
check(
    'install: forwards packages',
    calls.some(([name, args]) => name === 'installDependencies' && args.packages?.[0] === 'date-fns@^3'),
)

/*
 * Registry MANAGEMENT is not a studio capability: the plugin manager owns the
 * installed-plugin lifecycle, and exposing install/uninstall of arbitrary
 * plugins here would hand every agent run the ability to remove them. Read-only
 * capability discovery (services, contributions) is in scope — that is what
 * authoring a plugin needs. Assert the boundary stays where it is.
 */
check(
    'boundary: no registry management tools',
    !names.includes('listInstalledPlugins')
        && !names.includes('uninstallInstalledPlugin')
        && !names.some((name) => /uninstall/i.test(name)),
    names.join(', '),
)
check(
    'boundary: hot-install reaches pluginHost only',
    typeof pluginHost.installFromSource === 'function' && calls.every(([name]) => name !== 'uninstallInstalled'),
)

/* Marketplace lifecycle: 上架 (submit) / 发布 (publish version) / 升级 (upgrade). */
const mine = await tools.listMyPlugins.execute({})
check('market: lists my plugins', mine.count === 1 && mine.plugins[0].id === 11, JSON.stringify(mine.plugins))

const submitted = await tools.publishPluginProject.execute({ root: ROOT, version: '1.0.0', description: 'A test plugin' })
check('market: submits a new plugin', submitted.ok === true && submitted.mode === 'submit', JSON.stringify(submitted))
check(
    'market: uploads the built artifact, then submits',
    calls.some(([name]) => name === 'uploadArtifact') && calls.some(([name]) => name === 'submit'),
)

const published = await tools.publishPluginProject.execute({ root: ROOT, version: '1.1.0', pluginId: 11 })
check(
    'market: publishes a new version',
    published.ok === true && published.mode === 'version' && published.pluginId === 11,
    JSON.stringify(published),
)

const upgraded = await tools.upgradePluginVersion.execute({ versionId: 99 })
check('market: upgrades a version', upgraded.ok === true && calls.some(([name, value]) => name === 'upgrade' && value === 99))

const ran = await tools.runPluginProject.execute({ root: ROOT })
check('run: starts a watching session', ran.state === 'watching' && ran.ok === true, JSON.stringify({ state: ran.state }))
/* The host binding, not a direct install: the tools hand the *project* over, and
   the host service owns "install this project's builds" from then on. That is what
   lets the window keep hot-reloading while no studio page is open. */
check(
    'run: binds the project in the host',
    ran.installed === true
        && devHost.watched.length === 1
        && devHost.watched[0].root === ROOT
        && devHost.watched[0].pluginKey === 'agent-made-plugin',
    JSON.stringify(devHost.watched),
)
check(
    'run: the host installs, the tools do not',
    installs.length === 0 && ran.next?.includes('热更'),
    JSON.stringify({ installs: installs.length, next: ran.next }),
)

const built = await tools.buildPluginProject.execute({ root: ROOT })
check('build: returns a fresh build', built.buildCount >= 2, `#${built.buildCount}`)
check(
    'build: installs by default (through the host)',
    built.installed === true && devHost.buildCalls.length === 1 && devHost.buildCalls[0].root === ROOT,
    JSON.stringify(devHost.buildCalls),
)

/* A refused reload has to reach the model with the host's own reason: otherwise
   `installed: false` reads as a footnote to a successful build, and the agent
   describes a preview that did not change. */
devHost.outcome = { ok: false, key: 'agent-made-plugin', reason: 'the bundle threw while being evaluated: boom' }
const refused = await tools.buildPluginProject.execute({ root: ROOT })
check(
    'build: a refused reload is reported with its reason',
    refused.installed === false
        && refused.reloadRejected === true
        && String(refused.reloadNote).includes('boom'),
    JSON.stringify({ installed: refused.installed, note: refused.reloadNote }),
)
devHost.outcome = { ok: true, mode: 'reloaded', key: 'agent-made-plugin', name: 'Agent Made' }

/* Stopping or deleting a project must unbind it first, or the still-watching
   session would install the build straight back (and, for a delete, after the
   files are gone). */
const unbound = await tools.stopPluginProject.execute({ root: ROOT })
check('stop: unbinds the project', devHost.unwatched.includes(ROOT), JSON.stringify(devHost.unwatched))

/* Stopping *is* leaving the window: the development session is over, so the dev
 * version goes with it. Leaving it running made "stop" look like a no-op — the
 * plugin's menu/panel/routes stayed in the app until the window was reloaded. */
check(
    'stop: takes the dev version out of the window',
    unbound.uninstalled === true
        && calls.some(([name, arg]) => name === 'uninstall' && arg === REGISTRY_KEY),
    JSON.stringify({ uninstalled: unbound.uninstalled, calls: calls.filter(([n]) => n === 'uninstall') }),
)
check('stop: keeps the files on disk', !calls.some(([n]) => n === 'remove' || n === 'delete'), 'stop must not touch disk')

/* The sections below assume a running dev version, which the stop above just took
   out of the window — put it back the way "开始监听" would. */
pluginHost.active.add(REGISTRY_KEY)

const listed = await tools.listPluginProjects.execute({})
check('list: reports the project', listed.count === 1 && listed.projects[0].pluginKey === 'agent-made-plugin')
check('list: explains next steps', typeof listed.hint === 'string')

const logs = await tools.pluginProjectLogs.execute({ root: ROOT, limit: 10 })
check('logs: returns entries', logs.count === 1 && logs.logs[0].level === 'info')

const stopped = await tools.stopPluginProject.execute({ root: ROOT })
check(
    'stop: reports success and is idempotent',
    stopped.ok === true && stopped.stopped === true && stopped.uninstalled === true,
    JSON.stringify(stopped),
)
pluginHost.active.add(REGISTRY_KEY)

/* ------------------------------------------------------------------ *
 * Service discovery: "这个插件有什么 service" + "我能调什么"
 * ------------------------------------------------------------------ */
const services = await tools.listPluginServices.execute({})
check(
    'services: lists every registered service with its owner',
    services.count === 6
        && services.services.some((entry) => entry.name === 'spacePageService' && entry.owner === 'core')
        && services.services.some((entry) => entry.name === 'mermaid:render' && entry.owner === 'Mermaid'),
    JSON.stringify(services.services),
)
check(
    'services: answers "what does that plugin provide"',
    services.byPlugin.Mermaid?.length === 1 && services.byPlugin.Mermaid[0] === 'mermaid:render',
    JSON.stringify(services.byPlugin),
)
check(
    'services: separates host services from plugin services',
    services.coreServices.includes('spacePageService') && !services.coreServices.includes('mermaid:render'),
    JSON.stringify(services.coreServices),
)
check(
    'services: teaches the call pattern and the contract location',
    Array.isArray(services.callPattern)
        && services.callPattern.some((line) => line.includes('resolveOptionalService'))
        && /types\.ts/.test(String(services.hint)),
    JSON.stringify(services.callPattern),
)

const owned = await tools.listPluginServices.execute({ owner: 'Mermaid' })
check(
    'services: filters by provider',
    owned.count === 1 && owned.services[0].name === 'mermaid:render',
    JSON.stringify(owned.services),
)
const searched = await tools.listPluginServices.execute({ query: 'PAGE' })
check(
    'services: filters by name, case-insensitively',
    searched.count === 1 && searched.services[0].name === 'spacePageService',
    JSON.stringify(searched.services),
)

let noRegistry = ''
try {
    await createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost }).listPluginServices.execute({})
} catch (error) {
    noRegistry = error.message
}
check('guard: missing service registry reported', /服务注册表/.test(noRegistry), noRegistry)

/* A registry that does not track ownership still lists names. */
const bareRegistry = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getServiceRegistry: () => ({ getAll: () => ({ someService: {} }) }),
})
const bareServices = await bareRegistry.listPluginServices.execute({})
check(
    'services: tolerates a registry without ownership',
    bareServices.count === 1 && bareServices.services[0].ownerType === 'unknown',
    JSON.stringify(bareServices.services),
)

/* ------------------------------------------------------------------ *
 * Service contracts: from a name to something a plugin can call.
 *
 * The live half is a registry of realistic values (a class instance, a plain
 * object, a bare function). The source half is the REAL host source, read by
 * the real `dev.hostApi` implementation: the contract parser lives in the tool
 * layer, so a fake `Services` interface would only prove it parses the fake.
 * ------------------------------------------------------------------ */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/, '')
const serviceHostApiCalls = []
const serviceDev = {
    hostApi: async (options = {}) => {
        serviceHostApiCalls.push(options)
        return queryHostApi(repoRoot, options)
    },
}

let getterRuns = 0
class FakeFileService {
    constructor() {
        this.endpoint = '/api/file'
        this._token = 'not-api'
    }
    upload(file, options) {
        return { file, options }
    }
    download(path) {
        return path
    }
    get busy() {
        getterRuns++
        return false
    }
    _sign() {}
}

const contractRegistry = {
    services: {
        fileService: new FakeFileService(),
        spacePageService: { getPage: (id) => id },
        'mermaid:render': { render: (code, options) => [code, options], themes: ['default'] },
        'fmt:slug': (text) => text,
    },
    owners: {
        fileService: { type: 'core' },
        spacePageService: { type: 'core' },
        'mermaid:render': { type: 'plugin', pluginKey: 'mermaid', pluginName: 'Mermaid' },
        'fmt:slug': { type: 'plugin', pluginKey: 'fmt-tools' },
    },
    getAll() {
        return this.services
    },
    getOwner(name) {
        return this.owners[name]
    },
}
const contractTools = createStudioTools({
    getDev: () => serviceDev,
    getPluginHost: () => pluginHost,
    getServiceRegistry: () => contractRegistry,
})

const detail = await contractTools.getPluginService.execute({
    names: ['fileService', 'desktop', 'mermaid:render', 'fmt:slug', 'noSuchService', 'fileService'],
})
const detailOf = (name) => detail.services.find((entry) => entry.name === name)
check(
    'service contract: reads the real host source without error',
    detail.sourceError === undefined,
    String(detail.sourceError),
)
check(
    'service contract: counts, de-duplicated',
    detail.requested === 5 && detail.found === 4,
    JSON.stringify({ requested: detail.requested, found: detail.found }),
)

const fileDetail = detailOf('fileService')
const fileMembers = Object.fromEntries((fileDetail?.members ?? []).map((member) => [member.name, member]))
check(
    'service contract: reports the live owner',
    fileDetail?.registered === true && fileDetail.owner === 'core' && fileDetail.ownerType === 'core',
    JSON.stringify({ owner: fileDetail?.owner, ownerType: fileDetail?.ownerType }),
)
check(
    'service contract: lists prototype methods with their arity',
    fileMembers.upload?.kind === 'method' && fileMembers.upload.arity === 2 && fileMembers.download?.arity === 1,
    JSON.stringify(fileDetail?.members),
)
check(
    'service contract: lists own data properties with their runtime type',
    fileMembers.endpoint?.kind === 'property' && fileMembers.endpoint.type === 'string',
    JSON.stringify(fileMembers.endpoint),
)
check(
    'service contract: private members and the constructor are not API',
    !['_token', '_sign', 'constructor'].some((name) => Object.hasOwn(fileMembers, name)),
    Object.keys(fileMembers).join(', '),
)
check(
    'service contract: a getter is reported, never run',
    fileMembers.busy?.kind === 'accessor' && getterRuns === 0,
    `getterRuns=${getterRuns}`,
)
check(
    'service contract: carries the type from the Services interface',
    fileDetail?.declared === true && fileDetail.type === 'FileService' && fileDetail.optional === true,
    JSON.stringify({ declared: fileDetail?.declared, type: fileDetail?.type, optional: fileDetail?.optional }),
)
check(
    'service contract: inlines the declaration the type names',
    fileDetail?.declarations?.[0]?.symbol === 'FileService'
        && fileDetail.declarations[0].package === '@kn/common'
        && /interface FileService\b/.test(fileDetail.declarations[0].text),
    JSON.stringify(fileDetail?.declarations?.map((entry) => `${entry.symbol}@${entry.path}`)),
)
check(
    'service contract: readMore points at that declaration',
    typeof fileDetail?.readMore === 'string'
        && fileDetail.readMore.includes("symbol: 'FileService'")
        && fileDetail.readMore.includes(fileDetail.declarations[0].path),
    String(fileDetail?.readMore),
)
check(
    'service contract: call lines are copy-ready and nullable',
    fileDetail?.call.some((line) => line.includes("resolveOptionalService('fileService')"))
        && fileDetail.call.some((line) => line.includes("useOptionalService('fileService')"))
        && fileDetail.call.some((line) => line.includes('if (!service)')),
    JSON.stringify(fileDetail?.call),
)
check(
    'service contract: a host service needs no augmentation',
    fileDetail?.typing === undefined,
    JSON.stringify(fileDetail?.typing),
)

/* Declared by the host, not registered here: still answerable, and flagged. */
const desktopDetail = detailOf('desktop')
check(
    'service contract: a declared but unregistered service is reported, not missing',
    desktopDetail?.registered === false
        && desktopDetail.declared === true
        && desktopDetail.members === undefined
        && desktopDetail.owner === undefined
        && !detail.missing.includes('desktop'),
    JSON.stringify({ registered: desktopDetail?.registered, declared: desktopDetail?.declared }),
)
check(
    'service contract: carries the doc comment from the interface',
    typeof desktopDetail?.doc === 'string' && desktopDetail.doc.length > 20 && !desktopDetail.doc.includes('*/'),
    String(desktopDetail?.doc),
)
check(
    'service contract: desktop points at capability discovery',
    /getDesktopCapability/.test(String(desktopDetail?.note)) && /可空/.test(String(desktopDetail?.note)),
    String(desktopDetail?.note),
)

/* Another plugin's service: no host types exist, so the live shape is the answer. */
const mermaidDetail = detailOf('mermaid:render')
check(
    'service contract: a plugin service carries its pluginKey',
    mermaidDetail?.owner === 'Mermaid' && mermaidDetail.ownerType === 'plugin' && mermaidDetail.ownerKey === 'mermaid',
    JSON.stringify({ owner: mermaidDetail?.owner, ownerKey: mermaidDetail?.ownerKey }),
)
check(
    'service contract: a plugin service is flagged as undeclared by the host',
    mermaidDetail?.declared === false
        && mermaidDetail.type === undefined
        && mermaidDetail.declarations === undefined
        && mermaidDetail.readMore === undefined
        && /Services/.test(String(mermaidDetail.note)),
    JSON.stringify({ declared: mermaidDetail?.declared, note: mermaidDetail?.note }),
)
const mermaidTyping = (mermaidDetail?.typing ?? []).join('\n')
check(
    'service contract: an undeclared service gets an augmentation skeleton from its live members',
    mermaidTyping.includes("declare module '@kn/common'")
        && mermaidTyping.includes('interface Services')
        && mermaidTyping.includes("'mermaid:render'?: {")
        && mermaidTyping.includes('render(...args: unknown[]): unknown')
        && mermaidTyping.includes('themes: unknown'),
    mermaidTyping,
)
check(
    'service contract: call lines quote a non-identifier name',
    mermaidDetail?.call.some((line) => line.includes("resolveOptionalService('mermaid:render')")),
    JSON.stringify(mermaidDetail?.call),
)

const slugDetail = detailOf('fmt:slug')
check(
    'service contract: a bare function service is described as one',
    slugDetail?.kind === 'function'
        && slugDetail.members.length === 0
        && slugDetail.typing.some((line) => line.includes("'fmt:slug'?: (...args: unknown[]) => unknown")),
    JSON.stringify({ kind: slugDetail?.kind, members: slugDetail?.members, typing: slugDetail?.typing }),
)
check(
    'service contract: an owner without a display name falls back to its key',
    slugDetail?.owner === 'fmt-tools' && slugDetail.ownerKey === 'fmt-tools',
    JSON.stringify({ owner: slugDetail?.owner, ownerKey: slugDetail?.ownerKey }),
)

check(
    'service contract: an unknown name is missing, with the names that do exist',
    detail.missing.length === 1
        && detail.missing[0] === 'noSuchService'
        && detail.registeredNames.includes('fileService')
        && detail.registeredNames.includes('mermaid:render'),
    JSON.stringify({ missing: detail.missing, registeredNames: detail.registeredNames }),
)
check(
    'service contract: two host reads per call (the interface, then its types)',
    serviceHostApiCalls.length === 2
        && serviceHostApiCalls[0].symbol === 'Services'
        && serviceHostApiCalls[0].path === 'src/core/types.ts'
        && Array.isArray(serviceHostApiCalls[1].symbols)
        && serviceHostApiCalls[1].symbols.includes('FileService')
        && serviceHostApiCalls.every((options) => options.members === undefined),
    JSON.stringify(serviceHostApiCalls),
)

/*
 * Parser vs. the real interface: every member the host declares must come back
 * as declared, with a type. Names are derived independently here (one regex over
 * the declaration text), so a member the parser silently drops fails the check.
 */
const servicesDeclaration = findDeclaration(
    readFileSync(new URL('../../common/src/core/types.ts', import.meta.url), 'utf8'),
    'Services',
)
const declaredServiceNames = [...(servicesDeclaration?.text ?? '').matchAll(/^ {4}([A-Za-z_$][\w$]*)\??\s*:/gm)].map(
    (match) => match[1],
)
const undeclared = []
for (let offset = 0; offset < declaredServiceNames.length; offset += 8) {
    const batch = await contractTools.getPluginService.execute({ names: declaredServiceNames.slice(offset, offset + 8) })
    for (const name of declaredServiceNames.slice(offset, offset + 8)) {
        const entry = batch.services.find((service) => service.name === name)
        if (!entry || entry.declared !== true || !entry.type) undeclared.push(name)
    }
}
check(
    'service contract: every member of the real Services interface is resolved',
    declaredServiceNames.length >= 10 && undeclared.length === 0,
    `declared=${declaredServiceNames.length} unresolved=${JSON.stringify(undeclared)}`,
)

/* Without dev.hostApi the live half still answers; nothing is invented. */
const liveOnlyTools = createStudioTools({
    getDev: () => ({}),
    getPluginHost: () => pluginHost,
    getServiceRegistry: () => contractRegistry,
})
const liveOnly = await liveOnlyTools.getPluginService.execute({ names: ['fileService', 'mermaid:render', 'desktop'] })
check(
    'service contract: degrades to live members without dev.hostApi',
    /hostApi/.test(String(liveOnly.sourceError))
        && liveOnly.found === 2
        && liveOnly.services[0].members.some((member) => member.name === 'upload'),
    JSON.stringify({ sourceError: liveOnly.sourceError, found: liveOnly.found }),
)
check(
    'service contract: an unread contract claims nothing about declaredness',
    liveOnly.services.every((entry) => entry.declared === undefined && entry.typing === undefined && entry.type === undefined)
        && liveOnly.missing.includes('desktop'),
    JSON.stringify(liveOnly.services.map((entry) => ({ name: entry.name, declared: entry.declared, typing: entry.typing }))),
)

/* A host whose dev.hostApi fails mid-way is reported, not thrown. */
const brokenSource = await createStudioTools({
    getDev: () => ({
        hostApi: async () => {
            throw new Error('dev.hostApi: host package source is not available in this build')
        },
    }),
    getPluginHost: () => pluginHost,
    getServiceRegistry: () => contractRegistry,
}).getPluginService.execute({ names: ['fileService'] })
check(
    'service contract: a failing host read becomes sourceError',
    /not available/.test(String(brokenSource.sourceError)) && brokenSource.services[0]?.members.length > 0,
    String(brokenSource.sourceError),
)

const serviceArgErrors = []
for (const args of [{}, { names: [] }, { names: ['  '] }, { names: Array.from({ length: 9 }, (_, index) => `s${index}`) }]) {
    try {
        await contractTools.getPluginService.execute(args)
        serviceArgErrors.push('(no error)')
    } catch (error) {
        serviceArgErrors.push(error.message)
    }
}
check(
    'service contract: rejects missing, empty and oversized name lists',
    /names/.test(serviceArgErrors[0])
        && /不能为空/.test(serviceArgErrors[1])
        && /不能为空/.test(serviceArgErrors[2])
        && /最多/.test(serviceArgErrors[3]),
    JSON.stringify(serviceArgErrors),
)
check(
    'service contract: schema requires names',
    JSON.stringify(contractTools.getPluginService.inputSchema.required) === JSON.stringify(['names']),
)

let noRegistryDetail = ''
try {
    await createStudioTools({ getDev: () => serviceDev, getPluginHost: () => pluginHost }).getPluginService.execute({
        names: ['fileService'],
    })
} catch (error) {
    noRegistryDetail = error.message
}
check('service contract: missing service registry reported', /服务注册表/.test(noRegistryDetail), noRegistryDetail)

/* The list half: identity is the pluginKey, and intent may name a method. */
const contractList = await contractTools.listPluginServices.execute({})
check(
    'services: entries carry the provider pluginKey',
    contractList.services.find((entry) => entry.name === 'mermaid:render')?.ownerKey === 'mermaid'
        && contractList.services.find((entry) => entry.name === 'fileService')?.ownerKey === undefined,
    JSON.stringify(contractList.services),
)
const ownedByKey = await contractTools.listPluginServices.execute({ owner: 'mermaid' })
const ownedByName = await contractTools.listPluginServices.execute({ owner: 'Mermaid' })
check(
    'services: filters by pluginKey as well as by display name',
    ownedByKey.count === 1
        && ownedByKey.services[0].name === 'mermaid:render'
        && ownedByName.count === 1
        && ownedByName.services[0].name === 'mermaid:render',
    JSON.stringify({ byKey: ownedByKey.services, byName: ownedByName.services }),
)
const byMember = await contractTools.listPluginServices.execute({ query: 'UPLOAD' })
check(
    'services: query reaches member names and says which matched',
    byMember.count === 1
        && byMember.services[0].name === 'fileService'
        && JSON.stringify(byMember.services[0].matchedMembers) === JSON.stringify(['upload']),
    JSON.stringify(byMember.services),
)
const byServiceName = await contractTools.listPluginServices.execute({ query: 'page' })
check(
    'services: a name match does not list members',
    byServiceName.count === 1
        && byServiceName.services[0].name === 'spacePageService'
        && byServiceName.services[0].matchedMembers === undefined,
    JSON.stringify(byServiceName.services),
)
check(
    'services: the list points at the contract tool',
    /getPluginService/.test(String(contractList.hint)) && /getPluginService/.test(contractTools.listPluginServices.description),
)
check('services: listing never runs a getter', getterRuns === 0, `getterRuns=${getterRuns}`)

/* ------------------------------------------------------------------ *
 * Desktop capabilities: what can a plugin I write here actually call?
 *
 * Two sources answer: the live bridge (availability) and the host catalogue
 * (meaning, guards, call shape). Both are exercised — including the degraded
 * path for a host whose `@kn/common` predates the catalogue.
 * ------------------------------------------------------------------ */
const desktopCapabilities = await tools.listDesktopCapabilities.execute({})
check(
    'capabilities: reports the live bridge and the catalogued total',
    desktopCapabilities.hasDesktop === true &&
        desktopCapabilities.total === 14 &&
        desktopCapabilities.count === 14 &&
        desktopCapabilities.platform === 'darwin' &&
        desktopCapabilities.catalogued === true,
    JSON.stringify({ total: desktopCapabilities.total, count: desktopCapabilities.count }),
)
check(
    'capabilities: groups are catalogue groups with real summaries',
    desktopCapabilities.groups.some((group) => group.group === 'fs' && /白名单/.test(group.summary)) &&
        desktopCapabilities.groups.some((group) => group.group === 'ssh' && /用户确认/.test(group.summary)),
    JSON.stringify(desktopCapabilities.groups.map((group) => group.group)),
)
check(
    'capabilities: ssh group lists the live calls in catalogue order',
    JSON.stringify(desktopCapabilities.groups.find((group) => group.group === 'ssh')?.capabilities) ===
        JSON.stringify(['ssh.exec', 'ssh.put', 'ssh.get', 'ssh.hosts', 'ssh.forget']),
    JSON.stringify(desktopCapabilities.groups.find((group) => group.group === 'ssh')?.capabilities),
)
check(
    'capabilities: typed groups cover every typed bridge, not just dev/ssh/storage',
    desktopCapabilities.typedGroups.some((group) => group.group === 'storage') &&
        desktopCapabilities.typedGroups.some((group) => group.group === 'ssh') &&
        desktopCapabilities.typedGroups.some((group) => group.group === 'dev'),
    JSON.stringify(desktopCapabilities.typedGroups),
)
check(
    'capabilities: host-only names are reported as uncatalogued',
    JSON.stringify(desktopCapabilities.uncatalogued) === JSON.stringify(['vertex.made.up']),
    JSON.stringify(desktopCapabilities.uncatalogued),
)
check(
    'capabilities: catalogued but absent names are reported as unavailable',
    desktopCapabilities.unavailable.includes('ssh.sftpList') && desktopCapabilities.unavailable.length > 50,
    JSON.stringify(desktopCapabilities.unavailable.slice(0, 5)),
)
check(
    'capabilities: teaches the degradation rule',
    desktopCapabilities.callPattern.includes('has(') &&
        /useOptionalService/.test(desktopCapabilities.callPattern),
    desktopCapabilities.callPattern,
)
check(
    'capabilities: points at the catalogue and the split contract, not one giant file',
    /catalog\.ts/.test(desktopCapabilities.docs.catalog) &&
        /desktop\//.test(desktopCapabilities.docs.contract) &&
        !/desktop-bridge\.ts/.test(desktopCapabilities.docs.contract),
    JSON.stringify(desktopCapabilities.docs),
)

const filteredCapabilities = await tools.listDesktopCapabilities.execute({ query: 'SSH' })
check(
    'capabilities: query filters by name and by what a capability is for',
    filteredCapabilities.count === 5 &&
        filteredCapabilities.groups.some((group) => group.group === 'ssh') &&
        // `net.policy.set` mentions ssh in its summary (it widens ssh reach too),
        // so it is a legitimate hit even though this fake host does not expose it.
        filteredCapabilities.groups.some((group) => group.group === 'net' && group.available === 0),
    JSON.stringify({ count: filteredCapabilities.count, groups: filteredCapabilities.groups.map((group) => group.group) }),
)

const intentCapabilities = await tools.listDesktopCapabilities.execute({ query: '文件' })
const intentNames = intentCapabilities.groups.flatMap((group) => group.capabilities)
check(
    'capabilities: a Chinese intent finds fs/dialog work',
    ['fs.readFile', 'fs.writeFile', 'dialog.openFile'].every((name) => intentNames.includes(name)),
    JSON.stringify(intentNames),
)

const summaryView = await tools.listDesktopCapabilities.execute({ query: 'fs.readFile', detail: 'summary' })
const summaryEntry = summaryView.groups.flatMap((group) => group.capabilities)[0]
check(
    'capabilities: summary view carries the summary, guards and call shape',
    summaryEntry &&
        summaryEntry.name === 'fs.readFile' &&
        summaryEntry.guards.includes('fs-allowlist') &&
        summaryEntry.call.includes("desktop.invoke('fs.readFile"),
    JSON.stringify(summaryEntry),
)
check(
    'capabilities: summary view explains the guards it used',
    /白名单/.test(summaryView.guardNotes?.['fs-allowlist'] ?? ''),
    JSON.stringify(summaryView.guardNotes),
)

const groupFiltered = await tools.listDesktopCapabilities.execute({ group: 'dialog' })
check(
    'capabilities: group filter narrows to one family',
    groupFiltered.groups.length === 1 && groupFiltered.groups[0].group === 'dialog',
    JSON.stringify(groupFiltered.groups.map((group) => group.group)),
)

/* Web host: no `desktop` service at all — a structured answer, not a throw. */
const noDesktop = await createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
}).listDesktopCapabilities.execute({})
check(
    'capabilities: a host without desktop answers instead of failing',
    noDesktop.hasDesktop === false && noDesktop.count === 0 && /没有 desktop 服务/.test(noDesktop.note),
    JSON.stringify(noDesktop.note),
)

/* Old host: the service exists, typed groups are partial, no catalogue. */
const partialDesktop = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getDesktop: () => ({ platform: 'win32', capabilities: ['fs.readFile'], has: () => false }),
})
const partial = await partialDesktop.listDesktopCapabilities.execute({})
check(
    'capabilities: a host without the catalogue degrades to prefix families',
    partial.hasDesktop === true &&
        partial.catalogued === false &&
        partial.count === 1 &&
        partial.typedGroups.length === 0 &&
        partial.groups.some((group) => group.group === 'fs.'),
    JSON.stringify(partial.groups),
)

/* ------------------------------------------------------------------ *
 * getDesktopCapability: one call, full contract (summary + guards + types)
 * ------------------------------------------------------------------ */
const detailed = await tools.getDesktopCapability.execute({
    names: ['fs.readFile', 'ssh.exec', 'vertex.made.up'],
})
check(
    'detail: reports found/missing',
    detailed.found === 2 && JSON.stringify(detailed.missing) === JSON.stringify(['vertex.made.up']),
    JSON.stringify({ found: detailed.found, missing: detailed.missing }),
)
const readFileDetail = detailed.capabilities[0]
check(
    'detail: guards come with their meanings',
    readFileDetail.guards.some((guard) => guard.id === 'fs-allowlist' && /白名单/.test(guard.note)),
    JSON.stringify(readFileDetail.guards),
)
check(
    'detail: the contract expressions are surfaced',
    /path: string/.test(readFileDetail.params ?? '') && /DesktopFileResult/.test(readFileDetail.result ?? ''),
    JSON.stringify({ params: readFileDetail.params, result: readFileDetail.result }),
)
check('detail: availability comes from the live bridge', readFileDetail.available === true)

const sshDetail = detailed.capabilities[1]
check(
    'detail: declarations are inlined from the host source',
    sshDetail.declarations?.some((declaration) => declaration.symbol === 'SshExecOptions' && /command/.test(declaration.text)),
    JSON.stringify(sshDetail.declarations?.map((declaration) => declaration.symbol)),
)
check(
    'detail: readMore gives the exact readHostApiFile call',
    /path: 'src\/core\/desktop\/ssh\.ts'/.test(sshDetail.readMore ?? '') &&
        /symbol: 'SshExecOptions'/.test(sshDetail.readMore ?? ''),
    sshDetail.readMore,
)
check(
    'detail: the source modes were actually used',
    calls.some(([name, args]) => name === 'hostApi' && Array.isArray(args.members)) &&
        calls.some(([name, args]) => name === 'hostApi' && Array.isArray(args.symbols)),
)

let emptyNames = ''
try {
    await tools.getDesktopCapability.execute({ names: [] })
} catch (error) {
    emptyNames = error.message
}
check('detail: empty names are refused', /不能为空/.test(emptyNames), emptyNames)

/* ------------------------------------------------------------------ *
 * Icons: pick a real rail icon name, then generate the marketplace image
 * ------------------------------------------------------------------ */
const iconNames = await tools.listPluginIcons.execute({ query: 'chart' })
check(
    'icons: only real, PascalCase component names come back',
    iconNames.icons.length === 3
        && iconNames.icons.every((entry) => /^[A-Z]/.test(entry.name))
        && !iconNames.icons.some((entry) => entry.name === 'createLucideIcon' || entry.name === 'default'),
    JSON.stringify(iconNames.icons.map((entry) => entry.name)),
)
check(
    'icons: every hit is paste-ready (import + rail icon + jsx)',
    iconNames.icons[0].importLine === "import { ChartLine } from '@kn/icon'"
        && iconNames.icons[0].railIcon.includes('React.createElement(ChartLine')
        && iconNames.icons[0].jsx === '<ChartLine className="h-4 w-4" />',
    JSON.stringify(iconNames.icons[0]),
)
check(
    'icons: reports the namespace size and emoji suggestions',
    iconNames.totalAvailable === 8
        && iconNames.emoji.some((entry) => entry.glyph === '📊'),
    JSON.stringify({ total: iconNames.totalAvailable, emoji: iconNames.emoji }),
)
const untitledIcons = await tools.listPluginIcons.execute({})
check('icons: no query lists names too', untitledIcons.icons.length > 0 && untitledIcons.count === untitledIcons.icons.length)

/* ------------------------------------------------------------------ *
 * @kn/ui: the component library has to be discoverable, or the model
 * falls back to bare <button>s and inline styles
 * ------------------------------------------------------------------ */
const uiOverview = await tools.listUiComponents.execute({})
check(
    'ui: the overview carries families, rules and paste-ready entries',
    uiOverview.available === true
        && uiOverview.families.length === uiCatalog.UI_FAMILIES.length
        && uiOverview.rules.length === uiCatalog.UI_RULES.length
        && uiOverview.count === uiOverview.components.length
        && uiOverview.count > 0
        && uiOverview.totalCatalogued === uiCatalog.UI_CATALOG.length
        && uiOverview.totalExported === uiExportNames.length,
    JSON.stringify({ count: uiOverview.count, total: uiOverview.totalCatalogued, exported: uiOverview.totalExported }),
)
check(
    'ui: every entry has an import from the package root, a snippet and a readMore call',
    uiOverview.components.every(
        (entry) =>
            entry.importLine.startsWith('import { ') && entry.importLine.endsWith(" } from '@kn/ui'")
            && entry.importLine.includes(entry.name)
            && entry.snippet.length > 0
            && entry.readMore.startsWith("readHostApiFile({ package: '@kn/ui', path: '" + entry.at + "'"),
    ),
    JSON.stringify(uiOverview.components[0]),
)
check(
    'ui: the overview lists what the host exports beyond the catalogue, minus module noise',
    uiOverview.uncatalogued.join(',') === 'KanbanBoard,useKanbanDrag' && uiOverview.uncataloguedTotal === 2,
    JSON.stringify(uiOverview.uncatalogued),
)

const uiSelect = await tools.listUiComponents.execute({ query: 'select' })
check(
    'ui: a query ranks the exact export first and brings its parts along',
    uiSelect.components[0]?.name === 'Select'
        && ['SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem'].every((part) =>
            uiSelect.components[0].importLine.includes(part),
        )
        && uiSelect.components[0].available === true,
    JSON.stringify(uiSelect.components.map((entry) => entry.name)),
)
const uiByPart = await tools.listUiComponents.execute({ query: 'DialogFooter' })
check(
    'ui: a sub-component name finds the entry that owns it',
    uiByPart.components[0]?.name === 'Dialog'
        && uiByPart.components[0].readMore.endsWith("symbol: 'Dialog' })"),
    JSON.stringify(uiByPart.components.map((entry) => entry.name)),
)
const uiChinese = await tools.listUiComponents.execute({ query: '表格' })
check(
    'ui: intent words in Chinese hit the summaries',
    uiChinese.components.some((entry) => entry.name === 'Table'),
    JSON.stringify(uiChinese.components.map((entry) => entry.name)),
)

const uiOverlay = await tools.listUiComponents.execute({ family: 'overlay', limit: 80 })
check(
    'ui: family narrows the list and offers no uncatalogued names',
    uiOverlay.count > 0
        && uiOverlay.components.every((entry) => entry.family === 'overlay')
        && uiOverlay.family === 'overlay'
        && uiOverlay.uncatalogued.length === 0,
    JSON.stringify(uiOverlay.components.map((entry) => entry.name)),
)
const uiBadFamily = await tools.listUiComponents.execute({ family: 'nope' })
check(
    'ui: an unknown family is ignored rather than returning nothing',
    uiBadFamily.family === undefined && uiBadFamily.count === uiOverview.count,
    JSON.stringify({ family: uiBadFamily.family, count: uiBadFamily.count }),
)
const uiLimited = await tools.listUiComponents.execute({ limit: 3 })
check(
    'ui: limit caps the page and totalMatched keeps the real size',
    uiLimited.count === 3 && uiLimited.totalMatched === uiCatalog.UI_CATALOG.length,
    JSON.stringify({ count: uiLimited.count, matched: uiLimited.totalMatched }),
)

const uiNotShipped = await tools.listUiComponents.execute({ query: UI_MISSING_ENTRY })
check(
    'ui: an entry this host does not export is flagged, not recommended blindly',
    uiNotShipped.components.find((entry) => entry.name === UI_MISSING_ENTRY)?.available === false,
    JSON.stringify(uiNotShipped.components.map((entry) => [entry.name, entry.available])),
)
const uiReexport = await tools.listUiComponents.execute({ query: 'toast' })
check(
    'ui: a re-exported name points at the whole file, since no declaration carries it',
    uiReexport.components[0]?.name === 'toast' && !uiReexport.components[0].readMore.includes('symbol'),
    uiReexport.components[0]?.readMore,
)
const uiTyped = await tools.listUiComponents.execute({ query: 'cva' })
check(
    'ui: type-only parts are imported as types and do not count against availability',
    uiTyped.components[0]?.importLine === "import { cva, type VariantProps } from '@kn/ui'"
        && uiTyped.components[0].available === true,
    JSON.stringify(uiTyped.components[0]),
)

const uiBeyond = await tools.listUiComponents.execute({ query: 'kanban' })
check(
    'ui: a query with no catalogue entry still finds live export names',
    uiBeyond.count === 0
        && uiBeyond.uncatalogued.join(',') === 'KanbanBoard,useKanbanDrag'
        && /searchHostApi/.test(uiBeyond.hint),
    JSON.stringify({ count: uiBeyond.count, uncatalogued: uiBeyond.uncatalogued, hint: uiBeyond.hint }),
)
const uiNothing = await tools.listUiComponents.execute({ query: 'zzzznothing' })
check(
    'ui: nothing anywhere says so instead of inventing a component',
    uiNothing.count === 0 && uiNothing.uncatalogued.length === 0 && /没有匹配/.test(uiNothing.hint),
    uiNothing.hint,
)

const uiNoNamespace = await createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getUiToolkit: () => ({ ...uiToolkit, exportNames: () => [] }),
}).listUiComponents.execute({ query: 'button' })
check(
    'ui: without a live namespace the catalogue still answers, availability unknown',
    uiNoNamespace.components[0]?.name === 'Button'
        && uiNoNamespace.components[0].available === undefined
        && uiNoNamespace.uncatalogued.length === 0,
    JSON.stringify(uiNoNamespace.components[0]),
)
const uiAbsent = await createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost })
    .listUiComponents.execute({})
check(
    'ui: a host without @kn/ui says so and tells the model not to import it',
    uiAbsent.available === false && uiAbsent.count === 0 && /不要 import/.test(uiAbsent.hint),
    JSON.stringify(uiAbsent),
)

check(
    'ui: the catalogue has no duplicate entries and every family is declared',
    new Set(uiCatalog.UI_CATALOG.map((entry) => entry.name)).size === uiCatalog.UI_CATALOG.length
        && uiCatalog.UI_CATALOG.every((entry) => uiCatalog.UI_FAMILIES.some((family) => family.id === entry.family))
        && uiCatalog.UI_FAMILIES.every((family) => uiCatalog.UI_CATALOG.some((entry) => entry.family === family.id)),
)
/*
 * The catalogue is hand-written against @kn/ui's source, so it can rot: a file
 * renamed there turns every `readMore` here into a tool error. Hold each entry
 * to the real package — the file exists, and unless the entry says the name is
 * only re-exported, the symbol resolves the way readHostApiFile resolves it.
 */
const uiPackageRoot = fileURLToPath(new URL('../../ui/', import.meta.url))
const uiStale = uiCatalog.UI_CATALOG.flatMap((entry) => {
    const file = uiPackageRoot + entry.at
    if (!existsSync(file)) return [`${entry.name}: no file ${entry.at}`]
    const declared = findDeclaration(readFileSync(file, 'utf8'), entry.name) !== undefined
    if (entry.declared === false) return declared ? [`${entry.name}: marked declared:false but ${entry.at} declares it`] : []
    return declared ? [] : [`${entry.name}: not declared in ${entry.at}`]
})
check('ui: every catalogue entry resolves in the real @kn/ui source', uiStale.length === 0, uiStale.join(' | '))

check(
    'ui: the skill sends the model to the tool and bans native controls',
    /listUiComponents/.test(pluginAuthoringSkill.systemPromptFragment)
        && /不准手写原生控件/.test(pluginAuthoringSkill.systemPromptFragment)
        && /TooltipProvider/.test(pluginAuthoringSkill.systemPromptFragment),
)

/* Seed a scaffold-shaped project so the rail patch has something real to hit. */
files.set(
    `${ROOT}/package.json`,
    JSON.stringify(
        { name: 'agent-made-plugin', knPluginStudio: { pluginKey: 'agent-made-plugin', displayName: 'Agent Made', entry: 'src/index.tsx' } },
        null,
        2,
    ),
)
files.set(
    `${ROOT}/src/index.tsx`,
    "import { KPlugin } from '@kn/common'\nimport React from 'react'\n\nexport const p = new KPlugin({\n    dockPanels: [\n        { id: 'p', title: 'P', icon: React.createElement('span', null, '🛠'), component: Panel },\n    ],\n})\n",
)

const generated = await tools.generatePluginIcon.execute({ root: ROOT, name: 'Agent Made', keywords: ['chart'] })
check(
    'icon: renders artwork and writes it where the manifest points',
    generated.ok === true
        && generated.relativePath === 'assets/icon.svg'
        && generated.glyph === '📊'
        && files.get(`${ROOT}/assets/icon.svg`) === generated.svg,
    JSON.stringify({ relativePath: generated.relativePath, glyph: generated.glyph }),
)
check(
    'icon: points the manifest at it, keeping the rest of the block',
    JSON.parse(files.get(`${ROOT}/package.json`)).knPluginStudio.icon === 'assets/icon.svg'
        && JSON.parse(files.get(`${ROOT}/package.json`)).knPluginStudio.pluginKey === 'agent-made-plugin',
    files.get(`${ROOT}/package.json`).split('\n').filter((line) => line.includes('icon') || line.includes('pluginKey')).join(' '),
)
check(
    'icon: swaps the scaffold rail icon so the app shows the same glyph',
    generated.railIcon.updated === true
        && generated.railIcon.status === 'updated'
        && files.get(`${ROOT}/src/index.tsx`).includes("React.createElement('span', null, '📊')"),
    files.get(`${ROOT}/src/index.tsx`).split('\n').find((line) => line.includes('icon:')),
)
check(
    'icon: becomes the conversation artifact (and is focused)',
    focused.some((entry) => entry.tool === 'generatePluginIcon') && generated.svg.includes('<svg'),
    JSON.stringify(focused.map((entry) => entry.tool).slice(-2)),
)
check(
    'icon: reached the dev bridge, not the filesystem directly',
    calls.filter(([name]) => name === 'writeFile').length >= 3,
    String(calls.filter(([name]) => name === 'writeFile').length),
)
const generatedAgain = await tools.generatePluginIcon.execute({ root: ROOT, glyph: '🚀', apply: false })
check(
    'icon: explicit glyph wins, apply:false leaves source alone',
    generatedAgain.glyph === '🚀' && generatedAgain.railIcon.status === 'disabled',
    JSON.stringify({ glyph: generatedAgain.glyph, rail: generatedAgain.railIcon.status }),
)

let noIconToolkit = ''
try {
    await createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost }).generatePluginIcon.execute({ root: ROOT })
} catch (error) {
    noIconToolkit = error.message
}
check('guard: missing icon toolkit reported', /图标/.test(noIconToolkit), noIconToolkit)

/* Publishing carries the project's own icon: nobody uploads it by hand. */
const uploadsBefore = calls.filter(([name]) => name === 'uploadArtifact').length
const publishedWithIcon = await tools.publishPluginProject.execute({
    root: ROOT,
    version: '2.0.0',
    description: 'Publishes with the generated icon',
})
const iconUploads = calls
    .filter(([name]) => name === 'uploadArtifact')
    .map(([, args]) => args)
    .filter((args) => args.type === 'image/svg+xml')
check(
    'publish: uploads the manifest icon as an image',
    publishedWithIcon.ok === true
        && publishedWithIcon.icon === 'plugins/icon.svg'
        && iconUploads.length === 1
        && (calls.filter(([name]) => name === 'uploadArtifact').length === uploadsBefore + 2),
    JSON.stringify({ icon: publishedWithIcon.icon, uploads: iconUploads }),
)
check(
    'publish: submit carries the uploaded icon path',
    (() => {
        const submits = calls.filter(([name]) => name === 'submit')
        const last = submits[submits.length - 1]?.[1]
        return last?.icon === 'plugins/icon.svg' && /已上传工程图标/.test(String(publishedWithIcon.iconNote))
    })(),
    JSON.stringify(publishedWithIcon.iconNote),
)

/* An explicit, already-uploaded path is respected as-is. */
const uploadsBeforeExplicit = calls.filter(([name]) => name === 'uploadArtifact').length
const explicitIcon = await tools.publishPluginProject.execute({
    root: ROOT,
    version: '2.0.1',
    description: 'Explicit icon path',
    icon: 'oss/uploaded-by-hand.png',
})
check(
    'publish: an explicit icon path skips the upload',
    explicitIcon.icon === 'oss/uploaded-by-hand.png'
        && calls.filter(([name]) => name === 'uploadArtifact').length === uploadsBeforeExplicit + 1,
    JSON.stringify({ icon: explicitIcon.icon, uploads: calls.filter(([name]) => name === 'uploadArtifact').length }),
)

/* Upgrading an existing plugin may rebrand it: the version carries the icon too. */
const uploadsBeforeVersion = calls.filter(([name]) => name === 'uploadArtifact').length
const iconUploadsBeforeVersion = calls
    .filter(([name]) => name === 'uploadArtifact')
    .map(([, args]) => args)
    .filter((args) => args.type === 'image/svg+xml').length
const versionedWithIcon = await tools.publishPluginProject.execute({
    root: ROOT,
    version: '2.1.0',
    pluginId: 11,
})
const versionCall = calls.filter(([name]) => name === 'publishVersion').pop()?.[1]
const iconUploadsAfterVersion = calls
    .filter(([name]) => name === 'uploadArtifact')
    .map(([, args]) => args)
    .filter((args) => args.type === 'image/svg+xml').length
check(
    'version: uploads the project icon as an image',
    versionedWithIcon.mode === 'version'
        && iconUploadsAfterVersion === iconUploadsBeforeVersion + 1
        && calls.filter(([name]) => name === 'uploadArtifact').length === uploadsBeforeVersion + 2,
    JSON.stringify({ mode: versionedWithIcon.mode, icon: versionedWithIcon.icon, uploads: iconUploadsAfterVersion }),
)
check(
    'version: the new version carries the replacement icon',
    versionCall?.input?.icon === 'plugins/icon.svg'
        && versionCall?.id === 11
        && versionedWithIcon.icon === 'plugins/icon.svg',
    JSON.stringify({ id: versionCall?.id, icon: versionCall?.input?.icon }),
)

/* Without a declared icon a version publish must not invent one. */
const iconlessRoot = '/managed/plain-plugin'
files.set(
    `${iconlessRoot}/package.json`,
    JSON.stringify({ name: 'plain-plugin', knPluginStudio: { pluginKey: 'plain-plugin' } }),
)
const versionCallsBefore = calls.filter(([name]) => name === 'publishVersion').length
await tools.publishPluginProject.execute({ root: iconlessRoot, version: '1.0.1', pluginId: 12 })
const iconlessCall = calls.filter(([name]) => name === 'publishVersion')[versionCallsBefore]?.[1]
check(
    'version: no declared icon means no icon in the payload',
    iconlessCall?.input?.icon === undefined && iconlessCall?.input?.version === '1.0.1',
    JSON.stringify(iconlessCall?.input),
)

/* ------------------------------------------------------------------ *
 * Produced artifacts: a build becomes the conversation's working target, and the
 * plugin entry (not the tool) decides how. Best-effort — a host without a pane
 * must not turn a good build into a failed call.
 * ------------------------------------------------------------------ */
const focusedNames = () => focused.map((entry) => entry.tool)
check(
    'focus: a run offers its build as the working target',
    focusedNames().includes('runPluginProject') && focused.every((entry) => typeof entry.result === 'object'),
    JSON.stringify(focusedNames()),
)
check(
    'focus: the offered result is the tool result itself',
    focused.find((entry) => entry.tool === 'runPluginProject')?.result?.pluginKey === 'agent-made-plugin',
    JSON.stringify(focused.find((entry) => entry.tool === 'runPluginProject')?.result),
)
check(
    'focus: a build offers its artifact too',
    focusedNames().includes('buildPluginProject'),
    JSON.stringify(focusedNames()),
)
check(
    'focus: reads never focus anything',
    focused.every((entry) => !entry.tool.startsWith('list') && !entry.tool.startsWith('read')),
    JSON.stringify(focusedNames()),
)

const focusedBefore = focused.length
await tools.runPluginProject.execute({ root: ROOT, focus: false })
check('focus: opt-out leaves the preview alone', focused.length === focusedBefore, String(focused.length))

/* A throwing focus callback must never fail the build it just reported. */
const tolerantTools = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    focusArtifactResult: () => {
        throw new Error('pane exploded')
    },
})
const tolerantRun = await tolerantTools.runPluginProject.execute({ root: ROOT })
check(
    'focus: a broken pane cannot fail a successful build',
    tolerantRun.ok === true && tolerantRun.installed === true,
    JSON.stringify({ ok: tolerantRun.ok, installed: tolerantRun.installed }),
)

/* ------------------------------------------------------------------ *
 * Scaffold templates: the project starts from the contribution point asked for
 * ------------------------------------------------------------------ */
const ALL_TEMPLATES = ['panel', 'page', 'settings', 'command', 'blank']
check(
    'template: schema enumerates every template',
    ALL_TEMPLATES.every((value) => tools.createPluginProject.inputSchema.properties.template.enum.includes(value)),
    JSON.stringify(tools.createPluginProject.inputSchema.properties.template.enum),
)

const pageProject = await tools.createPluginProject.execute({ name: 'page-plugin', template: 'page' })
check(
    'template: forwarded to dev.scaffold',
    calls.some(([name, args]) => name === 'scaffold' && args.name === 'page-plugin' && args.template === 'page'),
)
check('template: reported back', pageProject.template === 'page', JSON.stringify(pageProject.template))
check(
    'template: explains what to edit next',
    typeof pageProject.templateNote === 'string' && pageProject.templateNote.includes('CanvasPage'),
    String(pageProject.templateNote),
)

await tools.createPluginProject.execute({ name: 'plain-plugin' })
check(
    'template: defaults to panel',
    calls.some(([name, args]) => name === 'scaffold' && args.name === 'plain-plugin' && args.template === 'panel'),
)

let badTemplate = ''
try {
    await tools.createPluginProject.execute({ name: 'bad-plugin', template: 'nope' })
} catch (error) {
    badTemplate = error.message
}
check('template: unknown value rejected', /未知的模板/.test(badTemplate) && /panel/.test(badTemplate), badTemplate)

/* ------------------------------------------------------------------ *
 * Host globals and declared externals
 * ------------------------------------------------------------------ */
const globals = await tools.listHostGlobals.execute({})
check(
    'globals: lists the host namespace',
    globals.namespace === 'window.__KN__' && globals.globals.some((entry) => entry.name === 'svelte'),
    JSON.stringify(globals.globals),
)
check(
    'globals: names the always-injected modules',
    globals.builtinModules.includes('@kn/common') && globals.builtinModules.includes('react'),
    JSON.stringify(globals.builtinModules),
)

const withExternals = await tools.runPluginProject.execute({
    root: ROOT,
    externals: ['svelte', '@scope/svelte'],
})
check(
    'externals: forwarded to dev.start',
    calls.some(([name, args]) => name === 'start' && args.externals?.includes('svelte')),
    JSON.stringify(calls.filter(([name]) => name === 'start').map(([, args]) => args.externals)),
)
check(
    'externals: mirrors the scope-dropping rule',
    Array.isArray(withExternals.externals) && withExternals.externals.length === 2,
    JSON.stringify(withExternals.externals),
)

await tools.buildPluginProject.execute({ root: ROOT, externals: ['svelte'] })
check(
    'externals: forwarded to dev.build',
    calls.some(([name, args]) => name === 'build' && args.externals?.includes('svelte')),
)

await tools.runPluginProject.execute({ root: ROOT })
check(
    'externals: omitted stays omitted (a restart then inherits)',
    calls.some(([name, args]) => name === 'start' && args.externals === undefined),
    JSON.stringify(calls.filter(([name]) => name === 'start').map(([, args]) => args.externals)),
)

const startsBefore = calls.filter(([name]) => name === 'start').length
let unknownExternal = ''
try {
    await tools.runPluginProject.execute({ root: ROOT, externals: ['svelte', 'Nope'] })
} catch (error) {
    unknownExternal = error.message
}
check(
    'externals: unknown module refused with a way forward',
    /Nope/.test(unknownExternal) && /listHostGlobals|installPluginDependencies/.test(unknownExternal),
    unknownExternal,
)
check(
    'externals: refusal happens before the bridge call',
    calls.filter(([name]) => name === 'start').length === startsBefore,
)

let badExternalsType = ''
try {
    await tools.buildPluginProject.execute({ root: ROOT, externals: 'svelte' })
} catch (error) {
    badExternalsType = error.message
}
check('externals: non-array rejected', /字符串数组/.test(badExternalsType), badExternalsType)

const builtinExternals = await tools.runPluginProject.execute({ root: ROOT, externals: ['react', '@kn/common'] })
check(
    'externals: always-injected modules need no host global',
    Array.isArray(builtinExternals.externals) && builtinExternals.externals.length === 2,
    JSON.stringify(builtinExternals.externals),
)

/* ------------------------------------------------------------------ *
 * Delete project: files, session and the project's own running preview
 * ------------------------------------------------------------------ */
const uninstallsBefore = calls.filter(([name]) => name === 'uninstall').length
const deleted = await tools.deletePluginProject.execute({ root: ROOT })
check(
    'delete: reports the removal',
    deleted.ok === true && deleted.removed === true && deleted.root === ROOT,
    JSON.stringify(deleted),
)
check(
    'delete: reaches dev.removeProject',
    calls.some(([name, args]) => name === 'removeProject' && args.root === ROOT),
)
check(
    'delete: addresses the registry by pluginKey',
    calls.some(([name, arg]) => name === 'uninstall' && arg === REGISTRY_KEY),
    JSON.stringify(calls.filter(([name]) => name === 'uninstall')),
)
check(
    'delete: drops its own running preview',
    deleted.uninstalled === true && calls.filter(([name]) => name === 'uninstall').length === uninstallsBefore + 1,
    JSON.stringify(calls.filter(([name]) => name === 'uninstall')),
)
check('delete: says what happened', typeof deleted.note === 'string' && deleted.note.includes('已删除'), String(deleted.note))

/* Deleting one file: project-scoped, and only after the model has looked at it. */
const oldPanelPath = `${ROOT}/src/OldPanel.tsx`
let unobservedDelete = ''
try {
    await tools.deletePluginProjectFile.execute({ root: ROOT, path: oldPanelPath })
} catch (error) {
    unobservedDelete = error.message
}
check('deleteFile: refuses a file that was never read', /readPluginProjectFile/.test(unobservedDelete), unobservedDelete)

await tools.readPluginProjectFile.execute({ path: oldPanelPath })
const fileDeleted = await tools.deletePluginProjectFile.execute({ root: ROOT, path: oldPanelPath })
check(
    'deleteFile: reaches dev.deleteFile with root + path',
    calls.some(([name, args]) => name === 'deleteFile' && args.root === ROOT && args.path === oldPanelPath),
    JSON.stringify(calls.filter(([name]) => name === 'deleteFile')),
)
check(
    'deleteFile: reports what was removed',
    fileDeleted.ok === true && fileDeleted.relativePath === 'src/OldPanel.tsx' && fileDeleted.bytes === 29,
    JSON.stringify(fileDeleted),
)
check(
    'deleteFile: hands back the content for undo',
    typeof fileDeleted.content === 'string' && fileDeleted.content.includes('OldPanel') && fileDeleted.truncated === false,
    String(fileDeleted.content),
)

let noDeleteFile = ''
try {
    await createStudioTools({
        getDev: () => ({ ...dev, deleteFile: undefined }),
        getPluginHost: () => pluginHost,
    }).deletePluginProjectFile.execute({ root: ROOT, path: `${ROOT}/src/index.tsx` })
} catch (error) {
    noDeleteFile = error.message
}
check('guard: missing dev.deleteFile reported', /dev\.deleteFile/.test(noDeleteFile), noDeleteFile)

let noRemove = ''
try {
    await createStudioTools({
        getDev: () => ({ ...dev, removeProject: undefined }),
        getPluginHost: () => pluginHost,
    }).deletePluginProject.execute({ root: ROOT })
} catch (error) {
    noRemove = error.message
}
check('guard: missing dev.remove reported', /dev\.remove/.test(noRemove), noRemove)

/* A failing build must surface the compiler error, not throw. */
const failingStatus = {
    ...status(ROOT, 1, 'v1'),
    state: 'failed',
    error: 'src/index.tsx:1: Expected "}" but found end of file',
}
const failingTools = createStudioTools({
    getDev: () => ({ ...dev, status: async () => [failingStatus], build: async () => failingStatus }),
    getPluginHost: () => pluginHost,
})
const failed = await failingTools.buildPluginProject.execute({ root: ROOT })
check('errors: reported, not thrown', failed.ok === false && /Expected/.test(String(failed.error)), String(failed.error))

/*
 * Real failed rebuilds keep state 'watching' (the session survives) and only set
 * `error`. The tool must treat that as failure too — otherwise it reports
 * success and re-installs the previous, stale build.
 */
const staleBuild = { code: '/* stale v1 */', bytes: 14, durationMs: 5, modules: ['src/index.tsx'] }
const watchingFailStatus = {
    ...status(ROOT, 1, 'v1'),
    state: 'watching',
    build: staleBuild,
    error: 'src/index.tsx:1: boom',
}
const installsBefore = installs.length
const watchingFailTools = createStudioTools({
    getDev: () => ({ ...dev, status: async () => [watchingFailStatus], build: async () => watchingFailStatus }),
    getPluginHost: () => pluginHost,
})
const watchingFail = await watchingFailTools.buildPluginProject.execute({ root: ROOT })
check(
    'errors: watching + error is a failure',
    watchingFail.ok === false && /boom/.test(String(watchingFail.error)),
    JSON.stringify(watchingFail),
)
check('errors: stale build not re-installed on failure', installs.length === installsBefore, String(installs.length))

/* Host-API reference: the agent reads the standard packages before writing. */
const apiPackages = await tools.listHostApiPackages.execute({})
check(
    'hostApi: lists packages with entry',
    apiPackages.packages[0]?.name === '@kn/common' && apiPackages.packages[0]?.entry === 'src/index.ts',
    JSON.stringify(apiPackages.packages),
)
check('hostApi: list reaches dev.hostApi', calls.some(([name]) => name === 'hostApi'))

const apiSearch = await tools.searchHostApi.execute({ query: 'DockPanelConfig' })
check(
    'hostApi: search returns file + line',
    apiSearch.matches[0]?.path === 'src/core/dock.ts' && apiSearch.matches[0]?.line === 35,
    JSON.stringify(apiSearch.matches[0]),
)
check(
    'hostApi: search forwards query',
    calls.some(([name, args]) => name === 'hostApi' && args.query === 'DockPanelConfig'),
)

const apiFile = await tools.readHostApiFile.execute({ package: '@kn/common', path: 'src/core/dock.ts' })
check('hostApi: read returns contents', apiFile.contents.includes('DockPanelConfig'), apiFile.contents)
check(
    'hostApi: read forwards package + path',
    calls.some(([name, args]) => name === 'hostApi' && args.package === '@kn/common' && args.path === 'src/core/dock.ts'),
)

const apiSymbol = await tools.readHostApiFile.execute({
    package: '@kn/common',
    path: 'src/core/desktop/fs.ts',
    symbol: 'DesktopFileStat',
})
check(
    'hostApi: symbol mode returns one declaration plus its line range',
    apiSymbol.symbol === 'DesktopFileStat' &&
        apiSymbol.startLine === 10 &&
        apiSymbol.endLine === 12 &&
        apiSymbol.contents.includes('DesktopFileStat'),
    JSON.stringify(apiSymbol),
)
check(
    'hostApi: symbol mode forwards the symbol',
    calls.some(([name, args]) => name === 'hostApi' && args.symbol === 'DesktopFileStat'),
)

/* Without a dev-capable host the tools must explain themselves. */
let message = ''
try {
    await createStudioTools({ getDev: () => undefined, getPluginHost: () => pluginHost }).listPluginProjects.execute({})
} catch (error) {
    message = error.message
}
check('guard: non-dev host explains itself', /桌面客户端/.test(message), message)

/* Without the plugin host, running must fail loudly rather than silently skip. */
let installMessage = ''
try {
    await createStudioTools({ getDev: () => dev, getPluginHost: () => undefined }).runPluginProject.execute({ root: ROOT })
} catch (error) {
    installMessage = error.message
}
check('guard: missing pluginHost reported', /pluginHost/.test(installMessage), installMessage)

/* ------------------------------------------------------------------ *
 * Operation targets: the studio can verify a plugin's provider
 * ------------------------------------------------------------------ */
const targetTools = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getOperationTargets: () => ({
        listProviders: () => [
            { id: 'core.page', label: '当前页面', priority: 80 },
            { id: 'demo.current-file', label: '当前文件', priority: 90 },
        ],
        resolve: () => [
            {
                kind: 'file',
                label: '文件',
                id: 'f1',
                title: 'budget.xlsx',
                primary: true,
                capabilities: ['file.read'],
                operations: [{ tool: 'readFile', description: '读取文件', args: { fileId: 'f1' } }],
            },
        ],
    }),
})
const agentTargets = await targetTools.listAgentTargets.execute({}, 'targets-call', { conversationId: 'c1' })
check(
    'agent targets: lists live providers',
    agentTargets.available === true && agentTargets.providers.length === 2 &&
        agentTargets.providers.some((provider) => provider.id === 'demo.current-file'),
    JSON.stringify(agentTargets.providers),
)
check(
    'agent targets: resolves the object the agent would see',
    agentTargets.count === 1 &&
        agentTargets.primary?.kind === 'file' &&
        agentTargets.primary?.operations?.[0]?.tool === 'readFile',
    JSON.stringify(agentTargets.primary),
)
const providersOnly = await targetTools.listAgentTargets.execute({ includeTargets: false })
check(
    'agent targets: providers-only mode skips resolution',
    providersOnly.count === 2 && providersOnly.targets === undefined,
)
const legacyTargetHost = createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost })
const noTargetRegistry = await legacyTargetHost.listAgentTargets.execute({})
check(
    'agent targets: older host degrades instead of throwing',
    noTargetRegistry.available === false && noTargetRegistry.count === 0,
)

/*
 * The authoring skill must own every studio tool. An extension that declares
 * `skills` no longer auto-generates a default skill from `tools`, so a tool
 * missing from requiredTools would lose its prompt guidance.
 */
const toolNames = Object.keys(createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost }))
check(
    'skill: ships a prompt fragment',
    typeof pluginAuthoringSkill.systemPromptFragment === 'string'
        && pluginAuthoringSkill.systemPromptFragment.length > 200,
)
/* A feature the host cannot support must surface in the conversation, not
 * vanish into a stub, a code comment or a silently narrower plugin. */
check(
    'skill: host capability gaps are reported to the user in the conversation',
    /## 宿主能力缺口：必须在对话里告诉用户/.test(pluginAuthoringSkill.systemPromptFragment)
        && /必须在回复正文里明确告诉用户/.test(pluginAuthoringSkill.systemPromptFragment)
        && /先查证再下结论/.test(pluginAuthoringSkill.systemPromptFragment),
)
const uncoveredTools = toolNames.filter((name) => !pluginAuthoringSkill.requiredTools.includes(name))
check('skill: owns every studio tool', uncoveredTools.length === 0, uncoveredTools.join(', '))
const unknownTools = pluginAuthoringSkill.requiredTools.filter((name) => !toolNames.includes(name))
check('skill: references no unknown tools', unknownTools.length === 0, unknownTools.join(', '))

/* ------------------------------------------------------------------ *
 * Background mode: the long tools can hand their work to the kernel's
 * task board. What matters for the agent is that the CALL returns before
 * the work finishes, and that the same work still runs (and still focuses
 * the artifact) when the task settles.
 * ------------------------------------------------------------------ */
const backgroundRequests = []
const backgroundRunner = {
    start(request) {
        backgroundRequests.push(request)
        return {
            background: true,
            taskId: `bg-${backgroundRequests.length}`,
            tool: request.tool,
            title: request.title,
            status: 'running',
            startedAt: Date.now(),
            hint: 'getBackgroundTask',
        }
    },
}
const bgTools = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getDevHost: () => devHost,
    getMarketplace: () => marketplace,
    getHostGlobals: () => hostGlobals,
    getIconToolkit: () => iconToolkit,
    focusArtifactResult: (tool, result, args) => {
        focused.push({ tool, result, args })
        return true
    },
    getBackgroundRunner: () => backgroundRunner,
})

check(
    'background: declared on every long tool',
    ['buildPluginProject', 'runPluginProject', 'installPluginDependencies', 'publishPluginProject'].every(
        (name) => bgTools[name].inputSchema.properties.background?.type === 'boolean',
    ),
)

const callsBefore = calls.length
const ack = await bgTools.buildPluginProject.execute({ root: ROOT, background: true }, 'call-bg', {
    conversationId: 'conv-1',
})
check('background: build answers with a task handle', ack.background === true && ack.taskId === 'bg-1', JSON.stringify(ack))
check('background: the tool call did not wait for the build', calls.length === callsBefore, `${calls.length - callsBefore} host calls`)
const request = backgroundRequests[backgroundRequests.length - 1]
check('background: the task is scoped to the calling conversation', request.conversationId === 'conv-1')
check('background: the task carries a readable title', /agent-made-plugin/.test(request.title), request.title)

const focusCountBefore = focused.length
const settled = await request.run({ progress: () => {}, cancelled: false })
check('background: the work still runs when the task runs', calls.length > callsBefore)
check('background: settling returns the same result a foreground build returns', settled.ok === true && settled.buildCount > 0, JSON.stringify(settled))
check('background: the finished build still becomes the working artifact', focused.length === focusCountBefore + 1)

/* A host with no task board must SAY so instead of blocking for minutes. */
let unsupported = ''
try {
    await createStudioTools({ getDev: () => dev, getPluginHost: () => pluginHost }).buildPluginProject.execute(
        { root: ROOT, background: true },
    )
} catch (error) {
    unsupported = error.message
}
check('background: a host without a task board explains itself', /background/.test(unsupported), unsupported)

/* ------------------------------------------------------------------ *
 * Background mode hands the task board an ARTIFACT for every phase, so
 * "the plugin I am building" is the conversation's working target while
 * it is still being built — not only once the tool result comes back.
 * ------------------------------------------------------------------ */
const artifactStates = []
const bgArtifactTools = createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getDevHost: () => devHost,
    getMarketplace: () => marketplace,
    getHostGlobals: () => hostGlobals,
    getIconToolkit: () => iconToolkit,
    getBackgroundRunner: () => backgroundRunner,
    backgroundArtifact: (input) => {
        artifactStates.push({ tool: input.tool, status: input.status })
        return { kind: 'plugin-build', id: input.args?.root ?? 'unknown', data: { status: input.status } }
    },
})

backgroundRequests.length = 0
const artifactAck = await bgArtifactTools.publishPluginProject.execute(
    { root: ROOT, version: '1.0.0', background: true },
    'call-bg-artifact',
    { conversationId: 'conv-2' },
)
const artifactRequest = backgroundRequests[backgroundRequests.length - 1]
check('background artifact: the task is given a mapper', typeof artifactRequest.artifact === 'function')
const placeholder = artifactRequest.artifact({ status: 'running' })
check(
    'background artifact: running maps to the project slot',
    placeholder?.kind === 'plugin-build' && placeholder.id === ROOT,
    JSON.stringify(placeholder),
)
await artifactRequest.run({ progress: () => {}, cancelled: false })
const settledArtifact = artifactRequest.artifact({ status: 'succeeded', result: { ok: true, root: ROOT } })
check(
    'background artifact: settling maps the same slot',
    settledArtifact?.kind === 'plugin-build' && settledArtifact.id === ROOT,
    JSON.stringify(settledArtifact),
)
const failedArtifact = artifactRequest.artifact({ status: 'failed', error: 'boom' })
check(
    'background artifact: failure still yields the slot (no stale "building")',
    failedArtifact?.kind === 'plugin-build' && failedArtifact.data?.status === 'failed',
    JSON.stringify(failedArtifact),
)
check('background artifact: the tool name travels with it', artifactStates.every((s) => s.tool === 'publishPluginProject'))
backgroundRequests.length = 0
await createStudioTools({
    getDev: () => dev,
    getPluginHost: () => pluginHost,
    getDevHost: () => devHost,
    getBackgroundRunner: () => backgroundRunner,
}).buildPluginProject.execute({ root: ROOT, background: true })
check(
    'background artifact: no mapper is passed when the host injects none',
    typeof backgroundRequests[backgroundRequests.length - 1].artifact === 'undefined',
)

/* The transcript half: the tool's own mapper turns the HANDLE into the same
 * project slot, so the shelf/working target exist from the call itself. */
const { buildArtifactFromResult, readBackgroundAck, backgroundArtifactForTool } = await import('./artifacts/surface.ts')
const fromAck = buildArtifactFromResult(artifactAck, { root: ROOT })
check(
    'background artifact: the tool-result mapper maps the handle to the project slot',
    fromAck?.kind === 'plugin-build' && fromAck.id === ROOT,
    JSON.stringify(fromAck),
)
check(
    'background artifact: a handle is recognised',
    readBackgroundAck(artifactAck, { root: ROOT })?.taskId === artifactAck.taskId,
)
check(
    'background artifact: a foreground result is NOT treated as a handle',
    readBackgroundAck({ ok: true, root: ROOT }, { root: ROOT }) === null,
)
check(
    'background artifact: non-artifact tools contribute nothing',
    backgroundArtifactForTool({ tool: 'installPluginDependencies', args: { root: ROOT }, status: 'running' }) === null,
)

const failedChecks = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failedChecks.length}/${results.length} checks passed`)
process.exit(failedChecks.length ? 1 : 0)
