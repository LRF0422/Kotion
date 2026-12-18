/**
 * Agent Host contracts — client-hosted compute, server-held state.
 *
 * This barrel is intentionally narrow: **contracts and pure decisions only**.
 * The concrete host implementation (loop, tool runtime, scheduler, transport)
 * lives in `@kn/core`, because it selects endpoints, owns the application
 * lifecycle and depends on the shell. Keeping the seam here is what lets the
 * loop be exercised in a plain Node test with a fake state API and a recorded
 * LLM chunk script — the same trick that made the existing agent SDK testable
 * without a browser.
 *
 * See `docs/AGENT_CLIENT_HOSTED.md` for the migration plan and the state
 * ownership matrix.
 */

export * from './protocol'
export * from './run-machine'
export * from './lease'
export * from './llm'
export * from './tool-call-accumulator'
export * from './state-client'
export * from './host'
// The engine is transport-agnostic: it takes the state API, the LLM client and
// a prompt builder as seams, so it can run in a tab, a worker or a Node test.
export * from './prompt'
export * from './context-compaction'
export * from './engine/run-engine'
export * from './engine/run-manager'
export * from './engine/state'
export * from './engine/grounding'
export * from './engine/native-tools'
export * from './engine/event-channel'
