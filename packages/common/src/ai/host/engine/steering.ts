/**
 * Mid-run steering — what the model is told about a user turn that arrives
 * while the run is already driving.
 *
 * A steered turn is not a new task: it is folded in at the next safe boundary
 * (after the pending tool batch, never between an assistant `tool_calls` message
 * and its results). Whether it should preempt the work in flight depends on its
 * content — "stop, do X instead" is urgent, "also check Y" is not — and that is
 * a judgement only the model can make. So the engine hands the turn over with
 * this note instead of silently treating it as a task switch.
 *
 * The note rides as an engine-authored user message (`name=__nudge__`): role
 * `user` because providers reject a second system message mid-run, and the name
 * lets the transcript projector and the grounding user-text scan skip it. The
 * user's own message follows verbatim, so the durable transcript never contains
 * this wording.
 */

export const USER_STEER_NOTE = [
    '【用户插话】接下来这条是用户在任务执行中插进来的消息，不是新一轮任务；仍然要处理，但由你判断时机。',
    '- 要求停止、改变方向、纠正做法或带有紧急约束：立即照办，不要继续原来的动作。',
    '- 只是补充信息、追加要求或提问：先把手头的任务做完，再一并处理；不要丢掉已完成的工作，也不要因此重开一轮。',
].join('\n')