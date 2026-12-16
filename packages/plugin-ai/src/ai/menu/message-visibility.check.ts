import { strict as assert } from 'node:assert'
import { isRenderableMessage } from './message-visibility'
import type { RenderableMessage } from './message-visibility'

/**
 * Empty assistant turns used to pile up as invisible rows.
 *
 * A run that only reached `step.started` (or returned whitespace-only text) has
 * no visible output, but the host snapshotted it into `messages` anyway. The
 * same predicate now guards the live snapshot and every transcript load, so the
 * cases that must be dropped (and the ones that must survive) are pinned here.
 *
 * Run: `pnpm --filter @kn/plugin-ai check:message-visibility`.
 */

const ai = (overrides: Partial<RenderableMessage> = {}): RenderableMessage => ({
    id: 'm-1',
    content: '',
    sender: 'ai',
    timestamp: 0,
    ...overrides,
})

const user = (overrides: Partial<RenderableMessage> = {}): RenderableMessage => ({
    id: 'u-1',
    content: '',
    sender: 'user',
    timestamp: 0,
    ...overrides,
})

const toolStep = (toolName: string, extra: Record<string, unknown> = {}) => ({
    id: `call-${toolName}`,
    toolName,
    args: {},
    status: 'success' as const,
    timestamp: 0,
    ...extra,
})

// A run that only started a step has nothing to paint.
assert.equal(isRenderableMessage(ai({
    activitySteps: [{ id: 'step-1', step: 1, startedSeq: 0, reasoning: '', text: '' }],
})), false)
assert.equal(isRenderableMessage(ai({
    content: '   \n\t ',
    activitySteps: [{ id: 'step-1', step: 1, startedSeq: 0, reasoning: '  ', text: '\n' }],
})), false)

// Visible output keeps the turn.
assert.equal(isRenderableMessage(ai({ content: '完成' })), true)
assert.equal(isRenderableMessage(ai({ reasoningContent: '先看页面结构' })), true)
assert.equal(isRenderableMessage(ai({
    activitySteps: [{ id: 'step-1', step: 1, startedSeq: 0, reasoning: '先看页面结构', text: '' }],
})), true)
assert.equal(isRenderableMessage(ai({ steps: [toolStep('readPage')] })), true)
assert.equal(isRenderableMessage(ai({ errorMessage: '请求失败' })), true)
assert.equal(isRenderableMessage(ai({ errorType: 'network' })), true)
assert.equal(isRenderableMessage(ai({ stopped: true })), true)
assert.equal(isRenderableMessage(ai({ todos: [{ id: 't-1', title: '补全字段', status: 'pending' }] })), true)

// update_todos folds into the task panel; without a list it paints nothing.
assert.equal(isRenderableMessage(ai({ steps: [toolStep('update_todos')] })), false)
assert.equal(isRenderableMessage(ai({
    steps: [toolStep('update_todos')],
    todos: [{ id: 't-1', title: '补全字段', status: 'in_progress' }],
})), true)

// A delegated child's tools belong to its SubAgentTree, not this row.
assert.equal(isRenderableMessage(ai({ steps: [toolStep('readPage', { subRunId: 'child-1' })] })), false)

// The selected answer's text lives in `content`; if that field is missing the
// activity copy must not be counted as visible on its own.
assert.equal(isRenderableMessage(ai({
    answerStepId: 'step-1',
    activitySteps: [{ id: 'step-1', step: 1, startedSeq: 0, reasoning: '', text: 'answer only' }],
})), false)
assert.equal(isRenderableMessage(ai({
    answerStepId: 'step-1',
    activitySteps: [
        { id: 'step-1', step: 1, startedSeq: 0, reasoning: '', text: 'answer only' },
        { id: 'step-2', step: 2, startedSeq: 1, reasoning: '', text: 'intermediate' },
    ],
})), true)

// Grounding is visible only when the guard actually reported violations.
assert.equal(isRenderableMessage(ai({ grounding: { status: 'verified', violations: [], checkedAt: 0 } })), false)
assert.equal(isRenderableMessage(ai({
    grounding: {
        status: 'unverified',
        violations: [{ code: 'unverified', detail: 'nope' }],
        checkedAt: 0,
    } as RenderableMessage['grounding'],
})), true)

// User turns: empty text and no image is not a message (e.g. a blank note).
assert.equal(isRenderableMessage(user({ content: '  ' })), false)
assert.equal(isRenderableMessage(user({ content: '你好' })), true)
assert.equal(isRenderableMessage(user({ content: '', images: ['data:image/png;base64,AA'] })), true)

console.log('message-visibility: empty transcript entries are filtered')
