/**
 * Session-scoped memory of the skills a conversation has already loaded.
 *
 * <p>`load_skill` delivers a skill's tool schemas inside its tool result, and the
 * backend makes those tools routable for the REST of that run — nothing more. The
 * next user turn is a NEW run, so without memory the model has to call
 * `load_skill` again for a capability it loaded one message earlier: a wasted
 * round trip, and a schema it can already read in the transcript. The prompt
 * already tells it not to (`capability-discovery`: "已经加载过的不用重复加载") —
 * the routing just did not back that up, and a direct call was rejected as an
 * unknown tool.
 *
 * <p>This store closes that gap on the side that owns the truth. A skill loaded on
 * a conversation is remembered by NAME — never by schema: the live catalog stays
 * the only source of the specs, so a plugin update, an uninstall, or a surface
 * that loses its document is reflected on the very next run (see
 * {@link buildAgentRunInputs}, which re-derives the tools and re-checks
 * availability).
 *
 * <p>What the run-input builder does with the memory is deliberately NOT "advertise
 * it": the tools ride the deferred channel — CALLABLE from the first step, listed
 * in the 【按需工具】 directory, still out of the provider's `tools` array. Adding
 * them to that array would move it, and `tools` renders before the messages, so
 * the whole cached prefix would be re-billed; a deferred tool is appended at the
 * tail and costs nothing. The schema itself is already in the transcript from the
 * `load_skill` result that caused the memory.
 *
 * <p>Keys are conversation ids (`undefined`/blank = no memory: an ephemeral
 * surface with no conversation has nothing to carry across turns). The map is
 * bounded and evicts insertion-oldest, so a long-lived tab cannot leak.
 *
 * <p>**Durability.** The memory cannot stay in this process. A conversation is
 * reopened in the SAME window after the app restarts, and the transcript it shows
 * still contains the `load_skill` result — including the sentence "本会话后续轮次
 * 无需再次加载，它的工具会保持可调用". With a fresh client that sentence was a
 * lie: the tools fell back out of the deferred channel, the model called one
 * directly (as the prompt told it to), and the loop answered `unknown tool` /
 * `TOOL_NOT_FOUND`. So the memory is (a) written through to durable storage, (b)
 * merged back in when a surface opens the conversation ({@link hydrateLoadedSkills}),
 * and (c) re-learned from the persisted transcript itself
 * ({@link rememberLoadedSkillsFromTranscript}) — which is also what heals
 * conversations that predate this store. Losing the write (no storage service yet,
 * a full disk) degrades to the old in-memory behaviour instead of failing.
 */

import { resolveOptionalService } from '../../services/service-resolver'
import { appStorageNamespace, type StorageScope, type StorageService } from '../../storage/types'

/** Conversations tracked at once; beyond this the oldest is evicted. */
const MAX_TRACKED_CONVERSATIONS = 32

/** Durable copy of the memory: one entry per conversation. */
const STORAGE_NAMESPACE = appStorageNamespace('agent-loaded-skills')
/** Short, stable prefix so a future `clear(prefix)` can drop the whole area. */
const STORAGE_KEY_PREFIX = 'loaded.'

/** conversationId → skill names (canonical, as `load_skill` resolved them). */
const loadedByConversation = new Map<string, Set<string>>()

/** Conversations whose durable copy has been merged in this process. */
const hydratedConversations = new Set<string>()
/** In-flight merges, so two surfaces opening the same conversation share one read. */
const hydrationInFlight = new Map<string, Promise<void>>()
/**
 * Conversations the user explicitly cleared/forgot. A stale durable copy must
 * never resurrect them: the cleared transcript is a new context.
 */
const suppressedConversations = new Set<string>()

/** A React surface's own storage service handle (see {@link storageScope}). */
let preferredStorage: StorageService | undefined

const listeners = new Set<() => void>()

/** Bumped on every change so React surfaces can re-derive their run inputs. */
let version = 0

function conversationKey(conversationId?: string | null): string | null {
    const key = typeof conversationId === 'string' ? conversationId.trim() : ''
    return key.length > 0 ? key : null
}

function notify(): void {
    version += 1
    for (const listener of [...listeners]) {
        try {
            listener()
        } catch {
            // A broken subscriber must not corrupt the cache for the others.
        }
    }
}

function storageScope(): StorageScope | undefined {
    // Resolved per call: on desktop the service is registered after boot, and a
    // module-level capture would pin the `undefined` of that first render.
    //
    // `preferredStorage` is the service a React surface handed over explicitly
    // (`useLoadedSkills`). It exists because the imperative resolver below is
    // bound in an *effect*: on the very first mount the chat's effect can run
    // before that binding, and a read that silently found no storage would never
    // be retried — the exact cold start this whole module has to survive.
    const storage = preferredStorage ?? resolveOptionalService('storage')
    return storage ? storage.scope(STORAGE_NAMESPACE) : undefined
}

function storageKey(key: string): string {
    return STORAGE_KEY_PREFIX + key
}

/**
 * Insert/refresh one conversation, keeping the bounded LRU. Moving the key to the
 * end is what keeps a heavily used conversation out of the eviction window.
 */
function putConversation(key: string, names: Set<string>, evictAfter = true): void {
    loadedByConversation.delete(key)
    loadedByConversation.set(key, names)
    if (!evictAfter) return
    while (loadedByConversation.size > MAX_TRACKED_CONVERSATIONS) {
        const oldest = loadedByConversation.keys().next().value
        if (oldest === undefined || oldest === key) break
        loadedByConversation.delete(oldest)
    }
}

/** Best-effort durable copy; a failure leaves the in-memory memory in charge. */
function persistConversation(key: string): void {
    const scope = storageScope()
    if (!scope) return
    const names = [...(loadedByConversation.get(key) ?? [])]
    void scope.set(storageKey(key), names).catch(() => undefined)
}

/** Forget a durable copy; best-effort for the same reason as {@link persistConversation}. */
function dropPersistedConversation(key: string): void {
    const scope = storageScope()
    if (!scope) return
    void scope.delete(storageKey(key)).catch(() => undefined)
}

/**
 * Merge a conversation's durable copy into the live memory.
 *
 * Called by the surfaces that open a conversation (see `useLoadedSkills`), which
 * pass their own `storage` handle so a cold start cannot miss it (see
 * {@link storageScope}). Imperative callers may omit it and fall back to the
 * service resolver. It is idempotent and safe to call before storage is
 * available: with no service it resolves without marking the conversation
 * hydrated, so a later mount can retry the read.
 *
 * A skill remembered in this process while the read was in flight wins — the
 * merge is a union, not a replace: the memory is a monotonic set within one
 * context, and only {@link forgetLoadedSkills} empties it.
 */
export function hydrateLoadedSkills(
    conversationId?: string | null,
    storage?: StorageService,
): Promise<void> {
    if (storage) preferredStorage = storage
    const key = conversationKey(conversationId)
    if (!key) return Promise.resolve()
    if (hydratedConversations.has(key)) return Promise.resolve()
    const inFlight = hydrationInFlight.get(key)
    if (inFlight) return inFlight
    const scope = storageScope()
    if (!scope) return Promise.resolve()

    const task = (async () => {
        try {
            const entry = await scope.get<unknown>(storageKey(key))
            const stored = Array.isArray(entry?.value)
                ? entry.value.filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
                : []
            if (stored.length > 0 && !suppressedConversations.has(key)) {
                const merged = loadedByConversation.get(key) ?? new Set<string>()
                let changed = false
                for (const name of stored) {
                    if (merged.has(name)) continue
                    merged.add(name)
                    changed = true
                }
                if (changed) {
                    putConversation(key, merged)
                    notify()
                }
            }
            hydratedConversations.add(key)
        } catch {
            // Unreadable/corrupt storage must not take the capability down with
            // it: the model can always load the skill again. Do not mark the
            // conversation hydrated, so a later mount can retry the read.
        } finally {
            hydrationInFlight.delete(key)
        }
    })()
    hydrationInFlight.set(key, task)
    return task
}

/**
 * Remember that `skillName` was loaded on `conversationId`.
 *
 * @returns true when this was news (the caller may want to say so); false for a
 * blank key/name or a skill the conversation already knows.
 */
export function rememberLoadedSkill(
    conversationId: string | null | undefined,
    skillName: string | null | undefined,
): boolean {
    const key = conversationKey(conversationId)
    const name = typeof skillName === 'string' ? skillName.trim() : ''
    if (!key || !name) return false
    const known = loadedByConversation.get(key)
    if (known?.has(name)) {
        // Re-insert so heavy use of one conversation keeps it out of the eviction
        // window; the SET stays unchanged (no notify: nothing an observer sees).
        putConversation(key, known)
        return false
    }
    const next = known ?? new Set<string>()
    next.add(name)
    putConversation(key, next)
    // A deliberate load out-ranks an earlier clear of the same conversation.
    suppressedConversations.delete(key)
    if (!hydratedConversations.has(key)) {
        // Merge the durable copy FIRST: writing now would overwrite skills this
        // process has not read yet (a restart, then a load_skill before the read
        // landed) and silently drop them.
        void hydrateLoadedSkills(key).then(() => persistConversation(key))
    } else {
        persistConversation(key)
    }
    notify()
    return true
}

/** Skills this conversation has already loaded, oldest first. */
export function loadedSkillsFor(conversationId?: string | null): string[] {
    const key = conversationKey(conversationId)
    if (!key) return []
    const known = loadedByConversation.get(key)
    return known ? [...known] : []
}

/**
 * Drop a conversation's memory (a cleared transcript is a new context: the tools
 * it lists are no longer in the log the model can read).
 *
 * Also deletes the durable copy — otherwise reopening the conversation would
 * merge the skills straight back in.
 */
export function forgetLoadedSkills(conversationId?: string | null): void {
    const key = conversationKey(conversationId)
    if (!key) return
    suppressedConversations.add(key)
    hydratedConversations.add(key)
    const existed = loadedByConversation.delete(key)
    dropPersistedConversation(key)
    if (existed) notify()
}

/**
 * Re-learn the memory from a conversation's persisted transcript.
 *
 * The transcript is the authority the MODEL reads, so it is also the safest
 * place to recover "which skills did this conversation load": a `load_skill`
 * result stays in the log across reloads, app restarts, other devices and
 * sessions that predate the durable store. Only the canonical name the tool
 * echoed back (`result.skill`) is used — never the argument the model guessed,
 * which may be an alias that did not resolve.
 *
 * Returns the names it learned (diagnostics/tests).
 */
export function rememberLoadedSkillsFromTranscript(
    conversationId: string | null | undefined,
    messages: ReadonlyArray<unknown> | null | undefined,
): string[] {
    const key = conversationKey(conversationId)
    if (!key || !messages || messages.length === 0) return []
    const learned: string[] = []
    for (const message of messages) {
        if (!message || typeof message !== 'object') continue
        const steps = (message as { steps?: unknown }).steps
        if (!Array.isArray(steps)) continue
        for (const step of steps) {
            if (!step || typeof step !== 'object') continue
            const record = step as { toolName?: unknown; name?: unknown; result?: unknown }
            const tool = typeof record.toolName === 'string'
                ? record.toolName
                : (typeof record.name === 'string' ? record.name : '')
            if (tool !== 'load_skill') continue
            const skill = skillNameOfResult(record.result)
            if (skill && !learned.includes(skill)) learned.push(skill)
        }
    }
    for (const name of learned) rememberLoadedSkill(key, name)
    return learned
}

/** `{ skill: 'name', ... }` from a `load_skill` result; tolerates a JSON string. */
function skillNameOfResult(result: unknown): string | null {
    if (typeof result === 'string') {
        try {
            return skillNameOfResult(JSON.parse(result))
        } catch {
            return null
        }
    }
    if (!result || typeof result !== 'object') return null
    const value = (result as { skill?: unknown }).skill
    return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** Current change counter — the `useSyncExternalStore` snapshot. */
export function loadedSkillsVersion(): number {
    return version
}

/** Subscribe to load events (any conversation). */
export function subscribeLoadedSkills(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/**
 * Test/reset hook: forget every conversation **in this process**.
 *
 * Deliberately leaves durable copies alone, so a test can simulate a restart
 * (fresh client, same storage) by clearing this and calling
 * {@link hydrateLoadedSkills}.
 */
export function clearLoadedSkillCache(): void {
    const had = loadedByConversation.size > 0
    loadedByConversation.clear()
    hydratedConversations.clear()
    hydrationInFlight.clear()
    suppressedConversations.clear()
    if (had) notify()
}