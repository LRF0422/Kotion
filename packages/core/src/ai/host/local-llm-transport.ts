/**
 * Direct model-provider transport.
 *
 * Local-first means the model call goes from this device to the vendor, with
 * the user's own key; the stateless server proxy is only a fallback for builds
 * with no local provider configured. OpenAI-compatible chat-completions
 * streaming (DeepSeek, OpenAI, Ollama, GLM, …) and Anthropic Messages streaming
 * (Claude) are both supported, with one normalised event stream.
 */
import {
    LlmProxyError,
    type AgentChatMessage,
    type AgentLlmClient,
    type AgentToolSpec,
    type LlmStreamEvent,
    type LlmStreamRequest,
    type RunUsage,
} from "@kn/common";
import {
    loadLocalAiRuntimeConfig,
    localProviderChatUrl,
    localProviderMessagesUrl,
    type LocalAiProviderWithKey,
} from "../local-ai-config";

const stringifyError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface LocalLlmTransportOptions {
    /** How long to wait for the provider to answer with response headers. */
    connectTimeoutMs?: number;
    /** How long the stream may stay silent between chunks. */
    idleTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;

interface ResolvedTimeouts {
    connectMs: number;
    idleMs: number;
}

function positiveTimeout(value: number | undefined, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveTimeouts(options: LocalLlmTransportOptions | undefined): ResolvedTimeouts {
    return {
        connectMs: positiveTimeout(options?.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
        idleMs: positiveTimeout(options?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS),
    };
}

interface RequestGuard {
    signal: AbortSignal;
    timedOut: () => "connect" | "idle" | null;
    headersReceived: () => void;
    onChunk: () => void;
    dispose: () => void;
}

/**
 * Owns the per-request abort signal. The caller's signal stays authoritative
 * (cancellation is silent); this one additionally fires on a connect timeout
 * before response headers and an idle timeout between streamed chunks.
 */
function createRequestGuard(callerSignal: AbortSignal | undefined, timeouts: ResolvedTimeouts): RequestGuard {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut: "connect" | "idle" | null = null;
    const arm = (kind: "connect" | "idle"): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = undefined;
            timedOut = kind;
            controller.abort();
        }, kind === "connect" ? timeouts.connectMs : timeouts.idleMs);
    };
    const onCallerAbort = (): void => controller.abort();
    if (callerSignal) {
        if (callerSignal.aborted) controller.abort();
        else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    arm("connect");
    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        headersReceived: () => arm("idle"),
        onChunk: () => arm("idle"),
        dispose: () => {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
            callerSignal?.removeEventListener("abort", onCallerAbort);
        },
    };
}

function timeoutMessage(
    provider: LocalAiProviderWithKey,
    kind: "connect" | "idle",
    timeouts: ResolvedTimeouts,
): string {
    const name = provider.name || provider.id;
    return kind === "connect"
        ? `连接模型供应商 ${name} 超时（${timeouts.connectMs}ms）`
        : `模型供应商 ${name} 超过 ${timeouts.idleMs}ms 没有返回数据`;
}

function timeoutError(
    provider: LocalAiProviderWithKey,
    kind: "connect" | "idle",
    timeouts: ResolvedTimeouts,
): LlmProxyError {
    return new LlmProxyError(
        kind === "connect" ? "LOCAL_AI_TIMEOUT" : "LOCAL_AI_IDLE_TIMEOUT",
        timeoutMessage(provider, kind, timeouts),
        true,
    );
}

/** Build the OpenAI-compatible messages array from the agent's message log. */
function buildMessages(messages: AgentChatMessage[]): Array<Record<string, unknown>> {
    // Filter out tool messages that do not follow an assistant+tool_calls turn.
    const validated: AgentChatMessage[] = [];
    let inToolCallGroup = false;
    for (const message of messages) {
        if (!message || typeof message !== "object" || !message.role) continue;
        if (message.role === "tool") {
            if (!inToolCallGroup) continue;
        } else if (message.role === "assistant" && message.tool_calls?.length) {
            inToolCallGroup = true;
        } else {
            inToolCallGroup = false;
        }
        validated.push(message);
    }

    // Every tool_call_id must have a result (DeepSeek rejects a missing one with 400).
    const normalized: AgentChatMessage[] = [];
    for (let index = 0; index < validated.length; index += 1) {
        const message = validated[index];
        normalized.push(message);
        if (message.role !== "assistant" || !message.tool_calls?.length) continue;
        const expected = message.tool_calls.map((call) => call.id).filter(Boolean);
        const found = new Set<string>();
        let cursor = index + 1;
        while (cursor < validated.length && validated[cursor].role === "tool") {
            const toolMessage = validated[cursor];
            if (toolMessage.tool_call_id) found.add(toolMessage.tool_call_id);
            normalized.push(toolMessage);
            cursor += 1;
        }
        for (const id of expected) {
            if (found.has(id)) continue;
            normalized.push({ role: "tool", tool_call_id: id, content: "" });
        }
        index = cursor - 1;
    }

    return normalized.map((message) => {
        const record: Record<string, unknown> = { role: message.role };
        if (message.contentParts?.length) {
            record.content = message.contentParts;
        } else if (message.content != null) {
            record.content = message.content;
        } else if (message.role === "assistant" && message.tool_calls) {
            record.content = null;
        } else if (message.role === "tool") {
            record.content = "";
        }
        if (message.role === "assistant" && message.reasoning_content) {
            record.reasoning_content = message.reasoning_content;
        }
        if (message.role === "assistant" && message.tool_calls?.length) {
            record.tool_calls = message.tool_calls.map((call) => ({
                id: call.id,
                type: call.type ?? "function",
                function: {
                    name: call.function?.name ?? "",
                    arguments: call.function?.arguments ?? "",
                },
            }));
        }
        if (message.role === "tool") {
            if (message.tool_call_id != null) record.tool_call_id = message.tool_call_id;
            if (message.name != null) record.name = message.name;
        }
        return record;
    });
}

function buildTools(tools: AgentToolSpec[] | undefined): Array<Record<string, unknown>> | undefined {
    if (!tools?.length) return undefined;
    return tools.map((tool) => ({
        type: "function",
        function: {
            name: tool.name,
            description: tool.description ?? "",
            parameters: tool.inputSchema ?? { type: "object", properties: {} },
        },
    }));
}

function buildToolChoice(choice: LlmStreamRequest["toolChoice"]): unknown {
    if (choice == null) return undefined;
    if (typeof choice === "string") return choice;
    return { type: "function", function: { name: choice.name } };
}

function parseUsage(usage: Record<string, unknown>): RunUsage {
    const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    return {
        promptTokens: number(usage.prompt_tokens),
        completionTokens: number(usage.completion_tokens),
        cachedPromptTokens: number(usage.prompt_cache_hit_tokens ?? details?.cached_tokens),
    };
}


function asNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function extractTextContent(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((part): part is { type: "text"; text: unknown } => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text"))
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("");
}

function anthropicContentBlocks(content: unknown): Array<Record<string, unknown>> {
    if (typeof content === "string") {
        return content ? [{ type: "text", text: content }] : [];
    }
    if (!Array.isArray(content)) return [];
    const blocks: Array<Record<string, unknown>> = [];
    for (const raw of content) {
        if (!raw || typeof raw !== "object") continue;
        const part = raw as Record<string, unknown>;
        if (part.type === "text") {
            const text = typeof part.text === "string" ? part.text : "";
            if (text) blocks.push({ type: "text", text });
            continue;
        }
        if (part.type !== "image_url") continue;
        const image = part.image_url;
        const url = image && typeof image === "object" ? (image as Record<string, unknown>).url : undefined;
        if (typeof url !== "string") continue;
        const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
        if (data) {
            blocks.push({
                type: "image",
                source: { type: "base64", media_type: data[1], data: data[2] },
            });
            continue;
        }
        if (/^https?:\/\//i.test(url)) {
            blocks.push({ type: "image", source: { type: "url", url } });
        }
    }
    return blocks;
}

function parseToolArguments(value: unknown): Record<string, unknown> {
    if (typeof value !== "string" || !value.trim()) return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

/**
 * Anthropic Messages API: system is a top-level field, tool calls are
 * `tool_use` content blocks and results are `tool_result` blocks in a user
 * message. Consecutive same-role turns are merged because the API alternates.
 */
function buildAnthropicMessages(messages: AgentChatMessage[]): {
    system?: string;
    messages: Array<Record<string, unknown>>;
} {
    const normalized = buildMessages(messages);
    const systemParts: string[] = [];
    const out: Array<Record<string, unknown>> = [];
    const append = (role: string, blocks: Array<Record<string, unknown>>): void => {
        if (!blocks.length) return;
        const last = out[out.length - 1];
        if (last && last.role === role) {
            const existing = Array.isArray(last.content) ? (last.content as Array<Record<string, unknown>>) : [];
            last.content = [...existing, ...blocks];
            return;
        }
        out.push({ role, content: blocks });
    };

    for (const record of normalized) {
        const role = String(record.role ?? "");
        const content = record.content;
        if (role === "system") {
            const text = extractTextContent(content);
            if (text) systemParts.push(text);
            continue;
        }
        if (role === "user") {
            append("user", anthropicContentBlocks(content));
            continue;
        }
        if (role === "assistant") {
            const blocks: Array<Record<string, unknown>> = [];
            if (typeof content === "string" && content) blocks.push({ type: "text", text: content });
            if (Array.isArray(content)) {
                for (const part of content) {
                    if (!part || typeof part !== "object") continue;
                    const item = part as Record<string, unknown>;
                    if (item.type === "text" && typeof item.text === "string" && item.text) {
                        blocks.push({ type: "text", text: item.text });
                    }
                }
            }
            const calls = Array.isArray(record.tool_calls) ? (record.tool_calls as Array<Record<string, unknown>>) : [];
            for (const call of calls) {
                if (!call || typeof call !== "object") continue;
                const fn = call.function && typeof call.function === "object"
                    ? (call.function as Record<string, unknown>)
                    : {};
                const id = typeof call.id === "string" && call.id ? call.id : `tool_${out.length}_${blocks.length}`;
                blocks.push({
                    type: "tool_use",
                    id,
                    name: typeof fn.name === "string" ? fn.name : "",
                    input: parseToolArguments(fn.arguments),
                });
            }
            append("assistant", blocks);
            continue;
        }
        if (role === "tool") {
            const toolUseId = typeof record.tool_call_id === "string" ? record.tool_call_id : "";
            if (!toolUseId) continue;
            append("user", [
                {
                    type: "tool_result",
                    tool_use_id: toolUseId,
                    content: typeof content === "string" ? content : "",
                },
            ]);
        }
    }
    const system = systemParts.join("\n\n").trim();
    return { ...(system ? { system } : {}), messages: out };
}

function buildAnthropicTools(tools: AgentToolSpec[] | undefined): Array<Record<string, unknown>> | undefined {
    if (!tools?.length) return undefined;
    return tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        input_schema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
}

function buildAnthropicToolChoice(choice: LlmStreamRequest["toolChoice"]): unknown {
    if (choice == null) return undefined;
    if (choice === "auto") return { type: "auto" };
    if (choice === "none") return { type: "none" };
    if (choice === "required") return { type: "any" };
    return { type: "tool", name: choice.name };
}

function mapAnthropicStopReason(reason: unknown): string {
    if (typeof reason !== "string" || !reason) return "stop";
    switch (reason) {
        case "end_turn":
        case "stop_sequence":
            return "stop";
        case "tool_use":
            return "tool_calls";
        case "max_tokens":
            return "length";
        default:
            return reason;
    }
}

async function* streamAnthropic(
    provider: LocalAiProviderWithKey,
    model: string,
    modelConfig: LocalAiProviderWithKey["models"][number] | undefined,
    request: LlmStreamRequest,
    signal?: AbortSignal,
    timeouts: ResolvedTimeouts = resolveTimeouts(undefined),
): AsyncGenerator<LlmStreamEvent> {
    const localLoopback = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(provider.baseUrl);
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        "anthropic-version": "2023-06-01",
        ...(provider.headers ?? {}),
    };
    const hasAuthHeader = Object.keys(headers).some((name) => {
        const lower = name.toLowerCase();
        return lower === "x-api-key" || lower === "authorization";
    });
    if (provider.apiKey && !hasAuthHeader) headers["x-api-key"] = provider.apiKey;
    if (!provider.apiKey && !hasAuthHeader && !localLoopback) {
        throw new LlmProxyError(
            "LOCAL_AI_KEY_MISSING",
            `模型供应商 ${provider.name || provider.id} 还没有配置 API Key，请在 设置 → AI 模型 中填写`,
        );
    }

    const { system, messages } = buildAnthropicMessages(request.messages);
    const body: Record<string, unknown> = {
        model,
        max_tokens: Math.max(1, Math.floor(request.maxTokens ?? modelConfig?.maxTokens ?? 4096)),
        messages,
        stream: true,
    };
    if (system) body.system = system;
    const temperature = request.temperature ?? modelConfig?.temperature;
    if (typeof temperature === "number" && Number.isFinite(temperature)) body.temperature = temperature;
    const tools = buildAnthropicTools(request.tools);
    if (tools) {
        body.tools = tools;
        const toolChoice = buildAnthropicToolChoice(request.toolChoice);
        if (toolChoice !== undefined) body.tool_choice = toolChoice;
    }

    const guard = createRequestGuard(signal, timeouts);
    let response: Response;
    try {
        response = await fetch(localProviderMessagesUrl(provider), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: guard.signal,
            redirect: "error",
        });
    } catch (error) {
        const timeout = guard.timedOut();
        guard.dispose();
        if (signal?.aborted) return;
        if (timeout) throw timeoutError(provider, timeout, timeouts);
        throw new LlmProxyError(
            "LOCAL_AI_NETWORK",
            `无法连接模型供应商 ${provider.name || provider.id}：${stringifyError(error)}`,
            true,
        );
    }
    guard.headersReceived();
    if (!response.ok) {
        const text = await response.text().catch(() => "");
        guard.dispose();
        let message = text;
        try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            const nested = parsed.error as Record<string, unknown> | undefined;
            const candidate =
                (nested && typeof nested.message === "string" && nested.message) ||
                (typeof parsed.message === "string" && parsed.message) ||
                (typeof parsed.msg === "string" && parsed.msg);
            if (candidate) message = candidate;
        } catch {
            // body was not JSON
        }
        throw new LlmProxyError(
            `LOCAL_AI_HTTP_${response.status}`,
            message || `模型供应商返回 HTTP ${response.status}`,
            response.status === 429 || response.status >= 500,
            response.status,
        );
    }
    if (!response.body) {
        guard.dispose();
        throw new LlmProxyError("LOCAL_AI_NO_BODY", "模型供应商返回了空响应流");
    }

    const requestId =
        request.requestId ??
        `local-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)}`;
    yield { type: "start", requestId, model, provider: provider.name || provider.id };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finishReason: string | undefined;
    let sawFinish = false;
    let done = false;
    let promptInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let outputTokens = 0;
    let sawUsage = false;

    try {
        while (!done) {
            const { done: streamDone, value } = await reader.read();
            if (streamDone) break;
            guard.onChunk();
            buffer += decoder.decode(value, { stream: true });
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, newline).replace(/\r$/, "");
                buffer = buffer.slice(newline + 1);
                if (!line || line.startsWith(":") || line.startsWith("event:")) continue;
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (!raw) continue;
                let json: Record<string, unknown>;
                try {
                    json = JSON.parse(raw) as Record<string, unknown>;
                } catch {
                    continue;
                }
                const type = typeof json.type === "string" ? json.type : "";
                if (type === "error") {
                    const error = json.error as Record<string, unknown> | undefined;
                    yield {
                        type: "error",
                        code: "LOCAL_AI_STREAM_ERROR",
                        message: typeof error?.message === "string" ? error.message : "模型供应商返回错误",
                        retryable: false,
                        stage: "after_first_delta",
                    };
                    return;
                }
                if (type === "message_start") {
                    const message = json.message as Record<string, unknown> | undefined;
                    const usage = message?.usage as Record<string, unknown> | undefined;
                    if (usage) {
                        promptInputTokens = asNumber(usage.input_tokens);
                        cacheReadTokens = asNumber(usage.cache_read_input_tokens);
                        cacheCreationTokens = asNumber(usage.cache_creation_input_tokens);
                        outputTokens = asNumber(usage.output_tokens);
                        sawUsage = true;
                    }
                    continue;
                }
                if (type === "content_block_start" || type === "content_block_delta") {
                    const index = asNumber(json.index);
                    const block =
                        type === "content_block_start"
                            ? (json.content_block as Record<string, unknown> | undefined)
                            : (json.delta as Record<string, unknown> | undefined);
                    if (block) {
                        if (type === "content_block_start") {
                            if (block.type === "tool_use") {
                                const id = typeof block.id === "string" ? block.id : undefined;
                                const name = typeof block.name === "string" ? block.name : undefined;
                                if (id || name) {
                                    yield {
                                        type: "tool_call.delta",
                                        index,
                                        ...(id ? { id } : {}),
                                        ...(name ? { name } : {}),
                                    };
                                }
                            } else if (block.type === "text" && typeof block.text === "string" && block.text) {
                                yield { type: "text.delta", content: block.text };
                            } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
                                yield { type: "reasoning.delta", content: block.thinking };
                            }
                        } else if (block.type === "text_delta" && typeof block.text === "string" && block.text) {
                            yield { type: "text.delta", content: block.text };
                        } else if (block.type === "thinking_delta" && typeof block.thinking === "string" && block.thinking) {
                            yield { type: "reasoning.delta", content: block.thinking };
                        } else if (block.type === "input_json_delta" && typeof block.partial_json === "string" && block.partial_json) {
                            yield { type: "tool_call.delta", index, argumentsDelta: block.partial_json };
                        }
                    }
                    continue;
                }
                if (type === "message_delta") {
                    const delta = json.delta as Record<string, unknown> | undefined;
                    if (delta && typeof delta.stop_reason === "string" && delta.stop_reason) {
                        finishReason = mapAnthropicStopReason(delta.stop_reason);
                        if (!sawFinish) {
                            sawFinish = true;
                            yield { type: "finish", reason: finishReason };
                        }
                    }
                    const usage = json.usage as Record<string, unknown> | undefined;
                    if (usage) {
                        if (usage.output_tokens !== undefined) {
                            outputTokens = asNumber(usage.output_tokens);
                            sawUsage = true;
                        }
                        if (usage.input_tokens !== undefined) {
                            promptInputTokens = asNumber(usage.input_tokens);
                            sawUsage = true;
                        }
                        if (usage.cache_read_input_tokens !== undefined) {
                            cacheReadTokens = asNumber(usage.cache_read_input_tokens);
                            sawUsage = true;
                        }
                        if (usage.cache_creation_input_tokens !== undefined) {
                            cacheCreationTokens = asNumber(usage.cache_creation_input_tokens);
                            sawUsage = true;
                        }
                    }
                    continue;
                }
                if (type === "message_stop") {
                    done = true;
                    break;
                }
            }
        }
    } catch (error) {
        if (signal?.aborted) return;
        if (guard.timedOut()) {
            yield {
                type: "error",
                code: "LOCAL_AI_IDLE_TIMEOUT",
                message: timeoutMessage(provider, "idle", timeouts),
                retryable: true,
                stage: "after_first_delta",
            };
            return;
        }
        if (error instanceof LlmProxyError) throw error;
        yield {
            type: "error",
            code: "LOCAL_AI_STREAM_ERROR",
            message: stringifyError(error),
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    } finally {
        guard.dispose();
        try {
            await reader.cancel();
        } catch {
            // ignore
        }
        try {
            reader.releaseLock();
        } catch {
            // ignore
        }
    }
    if (signal?.aborted) return;
    if (guard.timedOut()) {
        yield {
            type: "error",
            code: "LOCAL_AI_IDLE_TIMEOUT",
            message: timeoutMessage(provider, "idle", timeouts),
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    }
    if (!sawFinish && !done) {
        yield {
            type: "error",
            code: "LOCAL_AI_STREAM_TRUNCATED",
            message: `模型供应商 ${provider.name || provider.id} 的响应流在完成前中断，未收到结束标记`,
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    }
    if (sawUsage) {
        yield {
            type: "usage",
            usage: {
                promptTokens: promptInputTokens + cacheReadTokens + cacheCreationTokens,
                completionTokens: outputTokens,
                cachedPromptTokens: cacheReadTokens,
            },
        };
    }
    if (!sawFinish) yield { type: "finish", reason: finishReason ?? "stop" };
}

function resolveProvider(
    providers: LocalAiProviderWithKey[],
    request: LlmStreamRequest,
    defaultProviderId?: string,
): { provider: LocalAiProviderWithKey; model: string; modelConfig: LocalAiProviderWithKey["models"][number] | undefined } {
    const requestedModel = typeof request.model === "string" ? request.model.trim() : "";
    const provider =
        (requestedModel
            ? providers.find((candidate) => candidate.models.some((model) => model.id === requestedModel))
            : undefined) ??
        providers.find((candidate) => candidate.id === defaultProviderId) ??
        providers[0];
    const modelConfig = provider.models.find((model) => model.id === requestedModel);
    const model = modelConfig?.id ?? provider.models[0]?.id ?? requestedModel;
    if (!model) {
        throw new LlmProxyError(
            "LOCAL_AI_MODEL_MISSING",
            "未配置可用的模型，请在 设置 → AI 模型 中添加 Provider 和模型",
        );
    }
    return { provider, model, modelConfig };
}

async function* streamLocal(
    providers: LocalAiProviderWithKey[],
    defaultProviderId: string | undefined,
    request: LlmStreamRequest,
    signal?: AbortSignal,
    timeouts: ResolvedTimeouts = resolveTimeouts(undefined),
): AsyncGenerator<LlmStreamEvent> {
    const { provider, model, modelConfig } = resolveProvider(providers, request, defaultProviderId);
    if (provider.protocol === "anthropic") {
        yield* streamAnthropic(provider, model, modelConfig, request, signal, timeouts);
        return;
    }
    const localLoopback = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(provider.baseUrl);
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(provider.headers ?? {}),
    };
    const hasAuthHeader = Object.keys(headers).some((name) => {
        const lower = name.toLowerCase();
        return lower === "authorization" || lower === "x-api-key";
    });
    if (provider.apiKey && !hasAuthHeader) headers.Authorization = `Bearer ${provider.apiKey}`;
    if (!provider.apiKey && !hasAuthHeader && !localLoopback) {
        throw new LlmProxyError(
            "LOCAL_AI_KEY_MISSING",
            `模型供应商 ${provider.name || provider.id} 还没有配置 API Key，请在 设置 → AI 模型 中填写`,
        );
    }

    const tools = buildTools(request.tools);
    const body: Record<string, unknown> = {
        model,
        messages: buildMessages(request.messages),
        stream: true,
        stream_options: { include_usage: true },
    };
    const temperature = request.temperature ?? modelConfig?.temperature;
    if (typeof temperature === "number" && Number.isFinite(temperature)) body.temperature = temperature;
    const maxTokens = request.maxTokens ?? modelConfig?.maxTokens;
    if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) body.max_tokens = maxTokens;
    if (tools) {
        body.tools = tools;
        const toolChoice = buildToolChoice(request.toolChoice);
        if (toolChoice !== undefined) body.tool_choice = toolChoice;
    }

    const guard = createRequestGuard(signal, timeouts);
    let response: Response;
    try {
        response = await fetch(localProviderChatUrl(provider), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: guard.signal,
            redirect: "error",
        });
    } catch (error) {
        const timeout = guard.timedOut();
        guard.dispose();
        if (signal?.aborted) return;
        if (timeout) throw timeoutError(provider, timeout, timeouts);
        throw new LlmProxyError(
            "LOCAL_AI_NETWORK",
            `无法连接模型供应商 ${provider.name || provider.id}：${stringifyError(error)}`,
            true,
        );
    }
    guard.headersReceived();

    if (!response.ok) {
        const text = await response.text().catch(() => "");
        guard.dispose();
        let message = text;
        try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            const nested = parsed.error as Record<string, unknown> | undefined;
            const candidate =
                (nested && typeof nested.message === "string" && nested.message) ||
                (typeof parsed.message === "string" && parsed.message) ||
                (typeof parsed.msg === "string" && parsed.msg);
            if (candidate) message = candidate;
        } catch {
            // body was not JSON
        }
        throw new LlmProxyError(
            `LOCAL_AI_HTTP_${response.status}`,
            message || `模型供应商返回 HTTP ${response.status}`,
            response.status === 429 || response.status >= 500,
            response.status,
        );
    }
    if (!response.body) {
        guard.dispose();
        throw new LlmProxyError("LOCAL_AI_NO_BODY", "模型供应商返回了空响应流");
    }

    const requestId =
        request.requestId ??
        `local-${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)}`;
    yield { type: "start", requestId, model, provider: provider.name || provider.id };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finishReason: string | undefined;
    let finished = false;
    let sawFinish = false;
    const toolIndexes = new Map<string, number>();
    const knownIndexes = new Set<number>();
    let maxExplicitIndex = -1;
    let nextSyntheticIndex = 0;
    let lastOpenedIndex: number | undefined;
    const allocateSyntheticIndex = (): number => {
        const index = Math.max(nextSyntheticIndex, maxExplicitIndex + 1);
        nextSyntheticIndex = index + 1;
        return index;
    };

    try {
        while (!finished) {
            const { done, value } = await reader.read();
            if (done) break;
            guard.onChunk();
            buffer += decoder.decode(value, { stream: true });
            let newline: number;
            while ((newline = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, newline).replace(/\r$/, "");
                buffer = buffer.slice(newline + 1);
                if (!line || line.startsWith(":")) continue;
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (!raw) continue;
                if (raw === "[DONE]") {
                    finished = true;
                    break;
                }
                let json: Record<string, unknown>;
                try {
                    json = JSON.parse(raw) as Record<string, unknown>;
                } catch {
                    continue;
                }
                const error = json.error as Record<string, unknown> | undefined;
                if (error) {
                    yield {
                        type: "error",
                        code: "LOCAL_AI_STREAM_ERROR",
                        message: typeof error.message === "string" ? error.message : "模型供应商返回错误",
                        retryable: false,
                        stage: "after_first_delta",
                    };
                    return;
                }
                const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
                const choice = choices[0];
                if (choice?.delta && typeof choice.delta === "object") {
                    const delta = choice.delta as Record<string, unknown>;
                    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
                        yield { type: "reasoning.delta", content: delta.reasoning_content };
                    }
                    if (typeof delta.content === "string" && delta.content) {
                        yield { type: "text.delta", content: delta.content };
                    }
                    if (Array.isArray(delta.tool_calls)) {
                        for (const rawCall of delta.tool_calls) {
                            if (!rawCall || typeof rawCall !== "object") continue;
                            const call = rawCall as Record<string, unknown>;
                            const id = typeof call.id === "string" ? call.id : undefined;
                            const fn = (call.function ?? {}) as Record<string, unknown>;
                            const name = typeof fn.name === "string" ? fn.name : undefined;
                            const argumentsDelta = typeof fn.arguments === "string" ? fn.arguments : undefined;
                            const hasIndex = typeof call.index === "number" && Number.isFinite(call.index);
                            let index: number;
                            let opensCall = false;
                            if (hasIndex) {
                                index = call.index as number;
                                maxExplicitIndex = Math.max(maxExplicitIndex, index);
                                if (id) {
                                    const known = toolIndexes.get(id);
                                    if (known === undefined) {
                                        toolIndexes.set(id, index);
                                        opensCall = true;
                                    } else {
                                        index = known;
                                    }
                                } else if (!knownIndexes.has(index)) {
                                    opensCall = true;
                                }
                            } else if (id) {
                                const known = toolIndexes.get(id);
                                if (known !== undefined) {
                                    index = known;
                                } else {
                                    index = allocateSyntheticIndex();
                                    toolIndexes.set(id, index);
                                    opensCall = true;
                                }
                            } else if (lastOpenedIndex !== undefined) {
                                index = lastOpenedIndex;
                            } else {
                                index = allocateSyntheticIndex();
                                opensCall = true;
                            }
                            knownIndexes.add(index);
                            if (opensCall) lastOpenedIndex = index;
                            if (id || name || argumentsDelta) {
                                yield {
                                    type: "tool_call.delta",
                                    index,
                                    ...(id ? { id } : {}),
                                    ...(name ? { name } : {}),
                                    ...(argumentsDelta ? { argumentsDelta } : {}),
                                };
                            }
                        }
                    }
                }
                if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
                    finishReason = choice.finish_reason;
                    if (!sawFinish) {
                        sawFinish = true;
                        yield { type: "finish", reason: finishReason };
                    }
                }
                if (json.usage && typeof json.usage === "object") {
                    yield { type: "usage", usage: parseUsage(json.usage as Record<string, unknown>) };
                }
            }
        }
    } catch (error) {
        if (signal?.aborted) return;
        if (guard.timedOut()) {
            yield {
                type: "error",
                code: "LOCAL_AI_IDLE_TIMEOUT",
                message: timeoutMessage(provider, "idle", timeouts),
                retryable: true,
                stage: "after_first_delta",
            };
            return;
        }
        if (error instanceof LlmProxyError) throw error;
        yield {
            type: "error",
            code: "LOCAL_AI_STREAM_ERROR",
            message: stringifyError(error),
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    } finally {
        guard.dispose();
        try {
            await reader.cancel();
        } catch {
            // ignore
        }
        try {
            reader.releaseLock();
        } catch {
            // ignore
        }
    }
    if (signal?.aborted) return;
    if (guard.timedOut()) {
        yield {
            type: "error",
            code: "LOCAL_AI_IDLE_TIMEOUT",
            message: timeoutMessage(provider, "idle", timeouts),
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    }
    if (!finished && !sawFinish) {
        yield {
            type: "error",
            code: "LOCAL_AI_STREAM_TRUNCATED",
            message: `模型供应商 ${provider.name || provider.id} 的响应流在完成前中断，未收到结束标记`,
            retryable: true,
            stage: "after_first_delta",
        };
        return;
    }
    if (!sawFinish) yield { type: "finish", reason: finishReason ?? "stop" };
}

/** Direct provider only: the desktop never falls back to the server LLM proxy. */
export function createLocalFirstAgentLlmClient(options: LocalLlmTransportOptions = {}): AgentLlmClient {
    const timeouts = resolveTimeouts(options);
    return {
        async *stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncGenerator<LlmStreamEvent> {
            const config = await loadLocalAiRuntimeConfig();
            if (config.providers.length === 0) {
                throw new LlmProxyError(
                    "LOCAL_AI_NOT_CONFIGURED",
                    "尚未配置模型供应商。请在 设置 → 账号 → AI 模型 中添加 Provider 和 API Key。",
                );
            }
            yield* streamLocal(config.providers, config.defaultProviderId, request, signal, timeouts);
        },
    };
}
