/**
 * Stop semantics — what the turn *after* a user stop is told.
 *
 * A cancelled run still projects what it produced into the transcript: the
 * assistant's partial text, the tool calls that already ran, and the todo list
 * it wrote. The next run therefore starts with an apparently unfinished plan,
 * and the agent prompt explicitly tells the model not to end a turn while its
 * checklist still has pending items. Left alone, "stop, then ask something
 * else" became "continue the previous task".
 *
 * So the first run started after a user stop carries this note as per-turn
 * context. It is a fact about the conversation (that turn was abandoned on
 * purpose), not a standing rule, and it only rides on that one run.
 *
 * This copy exists for **immediacy**: the next run may start before the stopped
 * run's finalize/projection lands. The server writes the same note durably when
 * it projects a `CANCELLED` root run
 * (`SessionTranscriptProjector.STOPPED_TURN_NOTE`), which is what survives a
 * reload; the marker prefix `【上一轮已被中止】` is the contract between the two
 * and is used to avoid telling the model twice.
 *
 * Dependency-free on purpose: the wording and the composition are covered by
 * `agent-core.check.ts` without pulling React into the check build.
 */

export const USER_STOPPED_TURN_NOTE = [
    '【上一轮已被中止】',
    '上一轮运行被主动停止（用户点了「停止」，或新指令取代了它）：那一轮不是失败，也不算完成。',
    '那一轮留下的任务清单、未执行的工具调用和没写完的步骤都不是待办，不要自动接着做，也不要为了“收尾”再改文档或再跑工具。',
    '只处理用户本轮的新指令；只有用户本轮明确要求继续上一轮的工作时，才接着上一轮做。',
].join('\n')

/**
 * Join the per-turn context pieces (`contextNote`) in priority order.
 *
 * Every part is optional (a run may have no bound page, no pending task result,
 * no custom-agent guidance). `undefined` means "send no contextNote at all"
 * rather than an empty block the backend would have to special-case.
 */
export function joinContextNote(
    parts: Array<string | null | undefined>
): string | undefined {
    const kept = parts
        .map(part => (typeof part === 'string' ? part.trim() : ''))
        .filter(part => part.length > 0)
    return kept.length > 0 ? kept.join('\n\n') : undefined
}