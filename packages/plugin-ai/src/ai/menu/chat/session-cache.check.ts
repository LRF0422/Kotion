/**
 * Source guard for the local-first session storage split.
 *
 * Session metadata, groups and transcripts belong to LocalAgentSessions
 * (SQLite). Only per-device view state (active id, open tabs, collapse flags)
 * stays in localStorage. This guard keeps the retired boot cache from creeping
 * back into the hooks.
 *
 * Run with: pnpm --filter @kn/plugin-ai check:session-cache
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (relative: string): string =>
    readFileSync(join(process.cwd(), 'src', relative), 'utf8')

const hasWord = (source: string, word: string): boolean =>
    new RegExp(`\\b${word}\\b`).test(source)

const sessions = src('ai/menu/chat-sessions.ts')
for (const retired of [
    'kn-ai-chat-sessions-index',
    'kn-ai-chat-session:',
    'kn-ai-chat-session-groups',
    'kn-ai-chat-messages',
]) {
    assert(!sessions.includes(retired), `chat-sessions.ts still carries retired cache key: ${retired}`)
}
for (const retired of [
    'loadIndex',
    'saveIndex',
    'loadSessionMessages',
    'saveSessionMessages',
    'deleteSessionMessages',
    'migrateLegacy',
    'loadGroups',
    'saveGroups',
]) {
    assert(!hasWord(sessions, retired), `chat-sessions.ts still carries retired cache symbol: ${retired}`)
}

const hook = src('ai/menu/useChatSessions.ts')
for (const retired of [
    'loadIndex',
    'saveIndex',
    'loadGroups',
    'saveGroups',
    'loadSessionMessages',
    'saveSessionMessages',
    'deleteSessionMessages',
    'migrateLegacy',
]) {
    assert(!hasWord(hook, retired), `useChatSessions.ts still uses retired cache symbol: ${retired}`)
}

const transcript = src('ai/menu/use-session-transcript.ts')
for (const retired of ['loadSessionMessages', 'deleteSessionMessages', 'importRemoteSession']) {
    assert(!hasWord(transcript, retired), `useSessionTranscript still uses retired cache symbol: ${retired}`)
}

const api = src('ai/menu/chat-session-api.ts')
assert(
    !/export async function importRemoteSession/.test(api),
    'chat-session-api must not keep the legacy local-to-engine transcript importer',
)

assert(
    hook.includes('listAllRemoteSessions') && transcript.includes('getRemoteMessages'),
    'the session index and transcript must still come from the agent client',
)
assert(
    sessions.includes("kn-ai-chat-active-session") && sessions.includes('kn-ai-chat-open-tabs'),
    'per-device view state must stay in localStorage',
)

console.log('session cache checks passed')
