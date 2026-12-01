/**
 * Test double for the LLM proxy: replays a fixed list of stream frames, one
 * script per model call. Keeping the scripts as data (rather than stubbing the
 * engine's internals) means the tests exercise the real accumulator, the real
 * journal and the real message bookkeeping.
 */

import type { AgentLlmClient, LlmStreamEvent, LlmStreamRequest } from '../llm'

export class ScriptedLlm implements AgentLlmClient {
    readonly requests: LlmStreamRequest[] = []
    private readonly scripts: LlmStreamEvent[][]

    constructor(scripts: LlmStreamEvent[][]) {
        this.scripts = scripts.map(script => script.slice())
    }

    get remaining(): number {
        return this.scripts.length
    }

    async *stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncIterable<LlmStreamEvent> {
        this.requests.push(request)
        const script = this.scripts.shift()
        if (!script) throw new Error('ScriptedLlm: no script left for call ' + this.requests.length)
        for (const event of script) {
            if (signal?.aborted) throw new Error('ScriptedLlm: aborted')
            yield event
        }
    }
}