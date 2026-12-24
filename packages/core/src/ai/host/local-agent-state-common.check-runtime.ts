/**
 * Runtime stand-in for the `@kn/common` slice used by `LocalAgentState`.
 *
 * Mirrors the real exports in `packages/common/src/ai/host/protocol.ts` and
 * `.../storage/types.ts` so the check can run without loading the React/i18n
 * package entry point.
 */
export const AGENT_HOST_ERRORS = {
    LEASE_LOST: "AGENT_LEASE_LOST",
    LEASE_HELD: "AGENT_LEASE_HELD",
    SEQ_CONFLICT: "AGENT_SEQ_CONFLICT",
    RUN_TERMINAL: "AGENT_RUN_TERMINAL",
    INPUT_DUPLICATE: "AGENT_INPUT_DUPLICATE",
    PROTOCOL_UNSUPPORTED: "AGENT_PROTOCOL_UNSUPPORTED",
} as const;

export class AgentStateError extends Error {
    readonly code: string;
    readonly status?: number;
    readonly lastSeq?: number;

    constructor(code: string, message: string, options: { status?: number; lastSeq?: number } = {}) {
        super(message);
        this.name = "AgentStateError";
        this.code = code;
        this.status = options.status;
        this.lastSeq = options.lastSeq;
    }
}

export const appStorageNamespace = (area: string): string => `app.${area}`;
