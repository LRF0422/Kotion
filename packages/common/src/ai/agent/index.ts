/**
 * AgentCore frontend SDK — the editor-serving agent client (from-0 redesign).
 *
 * Replaces the old harness/chat-client/v3/system-agent stack. UI code touches
 * only this package: AgentClient for the backend contract, useEditorAgent for
 * the run lifecycle, and the AgentTransport/AgentRunStore/AgentTabLock contracts
 * whose concrete implementations are registered by the host (@kn/core).
 */

export { AgentClient } from './client'
export { AGENT_GOALS_CHANGED_EVENT, notifyAgentGoalsChanged } from './goal-events'
export { configureAgentClientFactory, createConfiguredAgentClient } from './client-factory'
export type { AgentClientOptions } from './client'
export type {
    AgentGoalCreateInput,
    AgentGoalDetail,
    AgentGoalEventInput,
    AgentGoalEventResult,
    AgentGoalRunView,
    AgentGoalView,
    AgentGoalWireNumber,
} from './goal-state'
export type {
    AgentTeamBootstrap,
    AgentTeamConnectorInput,
    AgentTeamConnectorView,
    AgentTeamEventView,
    AgentTeamIngestInput,
    AgentTeamIngestResult,
    AgentTeamMemberView,
    AgentTeamRunView,
    AgentTeamTimeline,
    AgentTeamView,
} from './team'
export {
    acquireAgentStreamSlot,
    agentStreamBudgetSnapshot,
    configureAgentStreamBudget,
    resetAgentStreamBudget,
} from './stream-budget'
export type {
    AgentStreamBudgetConfig,
    AgentStreamBudgetSnapshot,
    AgentStreamOptions,
    AgentStreamPriority,
} from './stream-budget'
export {
    configureAgentTransport,
    getAgentTransport,
    AgentTransportNotConfiguredError,
} from './transport'
export type { AgentFetch, AgentTransport } from './transport'
export { normalizeAgentEvent, parseAgentEventFrame, readSseDataLines } from './events'
export type { SavedRun, SavedToolResult } from './persistence'
export {
    configureAgentPersistence,
    createAgentPersistence,
    createInMemoryPersistence,
} from './persistence'
export type { AgentPersistence, AgentRunStore, AgentTabLock } from './persistence'
export { EditorToolExecutor } from './tool-executor'
export type { EditorToolExecutorOptions, ToolExecutionResult } from './tool-executor'
export {
    DEFAULT_TOOL_APPROVAL_TIMEOUT_MS,
    TOOL_APPROVAL_CANCELLED_REASON,
    ToolApprovalRegistry,
    createToolApprovalRegistry,
    toolApprovals,
} from './tool-approval'
export * from './session-approval'
export * from './approval-i18n'
export type {
    PendingToolApproval,
    ToolApprovalListener,
    ToolApprovalRequestOptions,
} from './tool-approval'
export { describeSignature, resolveToolName, suggestToolNames, unknownToolError } from './tool-name-recovery'
export type { ToolSuggestion } from './tool-name-recovery'
export { SubRunWorker, DEFAULT_MAX_PARALLEL_CALLS } from './sub-run-worker'
export * from './session-events'
export type { SubRunClient, SubRunSettlement, SubRunWorkerOptions } from './sub-run-worker'
export { mergeAgentDocument, blockKey } from './document-merge'
export type {
    DocJson,
    MergeConflict,
    MergeConflictReason,
    MergeOp,
    MergeResult,
} from './document-merge'
export { useEditorAgent } from './use-editor-agent'
export { useSubRuns } from './use-sub-runs'
export type { UseSubRunsApi, UseSubRunsOptions } from './use-sub-runs'
export { useAgentStream } from './use-agent-stream'
export type { UseAgentStreamApi, UseAgentStreamOptions } from './use-agent-stream'
export { usePendingToolExecution } from './use-pending-tools'
export type {
    UsePendingToolExecutionApi,
    UsePendingToolExecutionOptions,
} from './use-pending-tools'
export { MAX_TOOL_RESUME_RETRIES, isPermanentTransportError } from './retry-policy'
export {
    BackgroundTaskRegistry,
    backgroundTasks,
    backgroundToolRunner,
    clipForNote,
    DEFAULT_BACKGROUND_WAIT_MS,
    MAX_BACKGROUND_WAIT_MS,
    formatBackgroundTaskDuration,
    groupBackgroundTasks,
    sortBackgroundTasks,
} from './background-tasks'
export type {
    BackgroundTaskAck,
    BackgroundTaskArtifactState,
    BackgroundTaskEvent,
    BackgroundTaskHandle,
    BackgroundTaskListener,
    BackgroundTaskStatus,
    BackgroundTaskView,
    BackgroundToolRunner,
    BackgroundToolStartRequest,
    StartBackgroundTaskOptions,
} from './background-tasks'
export { useBackgroundTask, useBackgroundTasks } from './use-background-tasks'
export { useBackgroundTaskNotifications } from './use-background-task-notifications'
export type { UseBackgroundTaskNotificationsOptions } from './use-background-task-notifications'
export {
    FormRequestRegistry,
    buildFormRequestNote,
    clampFormWaitMs,
    DEFAULT_FORM_BATCH_MAX_ROWS,
    DEFAULT_FORM_WAIT_MS,
    flushFormRequestNotes,
    formRequestHostAvailable,
    formatFormFieldValue,
    formRequests,
    groupFormRequests,
    isFormRequestPending,
    MAX_FORM_BATCH_ROWS,
    MAX_FORM_DESCRIPTION_CHARS,
    MAX_FORM_FIELDS,
    MAX_FORM_FIELD_DESCRIPTION_CHARS,
    MAX_FORM_FIELD_LABEL_CHARS,
    MAX_FORM_OPTION_LABEL_CHARS,
    MAX_FORM_OPTIONS,
    MAX_FORM_TEXT_LENGTH,
    MAX_FORM_TITLE_CHARS,
    MAX_FORM_WAIT_MS,
    MIN_FORM_WAIT_MS,
    normalizeFormRequestInput,
    registerFormRequestHost,
    resetFormRequestHost,
    sortFormRequests,
    validateFormRows,
    validateFormValues,
} from './form-requests'
export type {
    CreateFormRequestOptions,
    FormBatchSpec,
    FormField,
    FormFieldOption,
    FormFieldType,
    FormFieldValue,
    FormRequestEvent,
    FormRequestInput,
    FormRequestListener,
    FormRequestStatus,
    FormRequestView,
    FormRowsValidationResult,
    FormSubmitResult,
    FormValidationResult,
    FormValues,
    FormWaitOutcome,
    NormalizeFormResult,
} from './form-requests'
export { useFormRequest, useFormRequests, usePendingFormRequests } from './use-form-requests'
export { useFormRequestNotifications } from './use-form-request-notifications'
export type { UseFormRequestNotificationsOptions } from './use-form-request-notifications'
export type {
    AgentStepRecord,
    EditorAgentApi,
    EditorAgentPhase,
    EditorAgentState,
    StartTurnOptions,
    SubRunRecord,
    ToolCallRecord,
    UseEditorAgentOptions,
} from './use-editor-agent'
export {
    CUSTOM_AGENTS_PLUGIN_KEY,
    MAX_CUSTOM_AGENTS,
    MAX_AGENT_NAME_LENGTH,
    MAX_AGENT_DESCRIPTION_LENGTH,
    MAX_AGENT_INSTRUCTIONS_LENGTH,
    MAX_AGENT_SKILLS,
    MAX_AGENT_TOOLS,
    SKILL_DISCOVERY_TOOL_NAME,
    createCustomAgentId,
    normalizeCustomAgents,
    normalizeSelectedAgentId,
    normalizeCustomAgentCapabilities,
    customAgentCapabilities,
    customAgentAllowedToolNames,
    filterCatalogForCustomAgent,
    selectCustomAgentSkills,
    skillOwnedToolNames,
    unavailableCapabilityNames,
    resolveCustomAgentCapabilities,
    findCustomAgent,
    buildCustomAgentNote,
    buildCapabilityGapNote,
    readCustomAgentsConfig,
    upsertCustomAgent,
    removeCustomAgent,
    useSelectedCustomAgentId,
    useCustomAgents,
} from './custom-agents'
export type {
    CustomAgent,
    CustomAgentCapabilities,
    CustomAgentCapabilityMode,
    CustomAgentUpsertInput,
    CustomAgentsConfig,
    UseCustomAgentsResult,
} from './custom-agents'
export { TERMINAL_EVENT_TYPES, parseToolArgs, cacheHitRate } from './types'
export type {
    AgentChatMessage,
    AgentChatSession,
    AgentEvent,
    AgentProfile,
    AgentProfileEvidence,
    AgentProfileTrait,
    AgentSessionGroup,
    AgentSkillInput,
    AgentToolCallInfo,
    AgentTodoItem,
    AgentToolSpec,
    CreateMemoryInput,
    CreateRunInput,
    ImportAgentChatSessionInput,
    ListMemoryParams,
    MemoryItem,
    MemoryListPage,
    MemoryType,
    PendingToolCall,
    ResumePayload,
    ResumeToolResult,
    RunStatus,
    RunUsage,
    RunView,
    SaveAgentChatSessionInput,
    SaveAgentSessionGroupInput,
    ThreadView,
} from './types'

export type {
    AgentActiveRunView,
    AgentFormAnswerInput,
    AgentFormCreateInput,
    AgentFormRequestView,
    AgentFormStatus,
    AgentToolApprovalInput,
    AgentToolCallCompleteInput,
    AgentToolCallStartInput,
    AgentToolCallStatus,
    AgentToolCallView,
    AgentToolDecisionInput,
} from './runtime-state'
