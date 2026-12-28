/**
 * Portable tool-call accumulator (port of the Java `ToolCallAccumulator`).
 *
 * OpenAI-compatible providers stream tool calls as fragments: the first chunk
 * carries `id` + `name`, continuation chunks carry only `index` and an
 * `arguments` delta. Some providers omit `id` entirely, some repeat it, and a
 * few send `index` only once. The loop needs complete `{callId, name,
 * arguments}` tuples before it can execute anything, so this merging happens
 * in one place — and it must behave exactly like the Java version or the two
 * hosts will disagree on what the model asked for.
 *
 * Deliberately tolerant, deliberately dumb: it does not validate JSON, does not
 * reorder calls, and does not drop a partially-built call. The loop decides
 * what to do with an unparseable or incomplete call (the existing
 * `tool-name-recovery` path handles the name half).
 */

export interface ToolCallFragment {
    /** Provider call id; may be absent on continuation chunks. */
    id?: string | null
    /** Provider-assigned position; may be absent on some providers. */
    index?: number | null
    /** Tool name; usually only the first fragment carries it. */
    name?: string | null
    /** Partial JSON arguments (a string slice, not an object). */
    argumentsDelta?: string | null
}

export interface AccumulatedToolCall {
    callId: string
    name: string | null
    arguments: string
    /** First-seen position, used to keep the model's ordering. */
    index: number
}

interface MutableCall extends AccumulatedToolCall {
    registeredById: boolean
}

export class ToolCallAccumulator {
    private readonly byIndex = new Map<number, MutableCall>()
    private readonly byId = new Map<string, MutableCall>()
    private nextSyntheticIndex = 0

    /**
     * Providers that omit tool-call ids get `gen-<n>`; without a per-run/step
     * namespace those ids repeat across turns and collide in the tool-call
     * ledger / approval cache. The engine passes a prefix for synthetic ids;
     * the default keeps this class usable and deterministic on its own.
     */
    constructor(private readonly syntheticPrefix = '') {}

    /** Apply one fragment. Unknown ids/indices create a new call. */
    onFragment(fragment: ToolCallFragment): void {
        const id = fragment.id ?? null
        const index = fragment.index ?? null
        const name = fragment.name ?? null
        const delta = fragment.argumentsDelta ?? null

        let target: MutableCall | undefined
        if (id !== null && this.byId.has(id)) {
            target = this.byId.get(id)
        } else if (index !== null && this.byIndex.has(index)) {
            target = this.byIndex.get(index)
        }
        if (!target) {
            const callId = id !== null
                ? id
                : this.syntheticPrefix + 'gen-' + (index !== null ? index : this.nextSyntheticIndex)
            target = {
                callId,
                name: null,
                arguments: '',
                index: index !== null ? index : this.nextSyntheticIndex,
                registeredById: id !== null,
            }
            if (id !== null) this.byId.set(id, target)
            if (index !== null) this.byIndex.set(index, target)
            if (id === null && index === null) this.byIndex.set(this.nextSyntheticIndex, target)
            this.nextSyntheticIndex = Math.max(this.nextSyntheticIndex, target.index) + 1
        }

        if (target.name === null && name !== null && name.length > 0) {
            target.name = name
        }
        if (delta !== null && delta.length > 0) {
            target.arguments += delta
        }
    }

    /** Whether any fragment has been seen (a call may still be incomplete). */
    hasFragments(): boolean {
        return this.byIndex.size > 0 || this.byId.size > 0
    }

    /** Complete calls in first-seen order, deduplicated across id/index keys. */
    results(): AccumulatedToolCall[] {
        const seen = new Map<string, MutableCall>()
        for (const call of this.byIndex.values()) {
            if (!seen.has(call.callId)) seen.set(call.callId, call)
        }
        for (const call of this.byId.values()) {
            if (!seen.has(call.callId)) seen.set(call.callId, call)
        }
        return Array.from(seen.values(), call => ({
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
            index: call.index,
        }))
    }

    /** Drop everything — call between model turns. */
    reset(): void {
        this.byIndex.clear()
        this.byId.clear()
        this.nextSyntheticIndex = 0
    }
}
