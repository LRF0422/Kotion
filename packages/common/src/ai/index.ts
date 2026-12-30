// AgentCore SDK — 全新 agent 前端（从 0 重设计）。
export * from "./agent"
export * from "./tasks"

// Client-hosted agent contracts (存算分离): lease/fencing, run machine,
// stateless LLM proxy, state API. Implementation lives in @kn/core.
export * from "./host"

// AI text helpers (streamKnowledgeText/streamKnowledgeChat — AgentCore-backed)
export * from "./ai-utils"

// Shared types (block/tool/skill/provider + ChatMode/ChatModelParams)
export * from "./types"
export { Output } from "ai"

// Constants
export * from "./constants"

// Tools (backend-only; editor-specific tools are in @kn/core)
export * from "./tools"

// Active-page context and application-shell navigation
export * from "./page-navigation-bridge"

// Cross-tenant collaboration page capability (invitation-token scoped),
// published by the collaboration workspace for the agent's page surfaces.
export * from "./collaboration-guest-page"

// The single model every agent page surface resolves: identity, access,
// document capability, room auth, reads and navigation for one page.
export * from "./agent-page-target"

// Offscreen editor bridge — off-screen page editing sessions (engine in core)
export * from "./offscreen-editor-bridge"
export * from "./editor-acquisition"

// Page edit window — floating page editor (implementation registered by core)
export * from "./page-edit-window-bridge"

// Session page binding — agent-created pages bind to the active conversation
export * from "./session-page-binding"
export * from "./agent-document-bridge"

// Page-scoped visible-editor claims (side pane / floating window / route) and
// the shared vocabulary for "which page must this document tool act on".
export * from "./agent-editor-registry"
export * from "./document-target"

// Kind-agnostic "what is the agent operating on?" model + plugin providers.
export * from "./agent-operation-target"

// Providers
export * from "./providers"

// Capability providers wiring (tools/skills 供应商层，供面板与插件复用)
export * from "./use-capability-providers"

// Capability catalog collector (no deferral; every callable tool ships with a schema)
export * from "./capabilities"

// Plugin agent contribution contract (kernel capability aggregation, M0)
export * from "./plugin-agent"
export * from "./plugin-agent/live-editor"

// Prompt-injection trust boundary: untrusted-data fencing + taint policy.
export * from "./security/untrusted-content"

// Kernel runtime — capability-selective agent surfaces (workspace/space/page)
export * from "./kernel"

// Model discovery — kept /api/v1/models endpoint
export * from "./models"

// Image attachments — multimodal (vision) content shared by readImage + chat
export * from "./image/image-attachments"

// Discovery (built-in tool metadata; still used by ToolProvider)
export * from "./discovery"

// Skills
export * from "./skills"

// Utils
export * from "./utils"
