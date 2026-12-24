/**
 * Direct model-provider transport.
 *
 * Local-first means the model call goes from this device to the vendor, with
 * the user's own key; the stateless server proxy is only a fallback for builds
 * with no local provider configured. The wire format is OpenAI-compatible
 * chat-completions streaming (DeepSeek, OpenAI, Ollama, GLM, …), matching the
 * provider configuration the old backend used.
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
import { loadLocalAiRuntimeConfig, localProviderChatUrl, type LocalAiProviderWithKey } from "../local-ai-config";

const stringifyError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
): AsyncGenerator<LlmStreamEvent> {
    const { provider, model, modelConfig } = resolveProvider(providers, request, defaultProviderId);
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

    let response: Response;
    try {
        response = await fetch(localProviderChatUrl(provider), {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        if (signal?.aborted || (error as { name?: string })?.name === "AbortError") return;
        throw new LlmProxyError(
            "LOCAL_AI_NETWORK",
            `无法连接模型供应商 ${provider.name || provider.id}：${stringifyError(error)}`,
            true,
        );
    }

    if (!response.ok) {
        const text = await response.text().catch(() => "");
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
    if (!response.body) throw new LlmProxyError("LOCAL_AI_NO_BODY", "模型供应商返回了空响应流");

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
    let toolIndexFallback = 0;
    const toolIndexes = new Map<string, number>();

    try {
        while (!finished) {
            const { done, value } = await reader.read();
            if (done) break;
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
                            let index: number;
                            if (typeof call.index === "number" && Number.isFinite(call.index)) {
                                index = call.index;
                            } else if (id) {
                                index = toolIndexes.get(id) ?? toolIndexFallback++;
                                toolIndexes.set(id, index);
                            } else {
                                index = 0;
                            }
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
        if (signal?.aborted || (error as { name?: string })?.name === "AbortError") return;
        if (error instanceof LlmProxyError) throw error;
        yield {
            type: "error",
            code: "LOCAL_AI_STREAM_ERROR",
            message: stringifyError(error),
            retryable: false,
            stage: "after_first_delta",
        };
        return;
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // ignore
        }
    }
    if (!sawFinish) yield { type: "finish", reason: finishReason ?? "stop" };
}

/** Direct provider when configured; the legacy proxy only when nothing is configured. */
export function createLocalFirstAgentLlmClient(): AgentLlmClient {
    let proxy: AgentLlmClient | undefined;
    return {
        async *stream(request: LlmStreamRequest, signal?: AbortSignal): AsyncGenerator<LlmStreamEvent> {
            const config = await loadLocalAiRuntimeConfig();
            if (config.providers.length === 0) {
                if (!proxy) {
                    const { createAgentLlmClient } = await import("./llm-transport");
                    proxy = createAgentLlmClient();
                }
                yield* proxy.stream(request, signal);
                return;
            }
            yield* streamLocal(config.providers, config.defaultProviderId, request, signal);
        },
    };
}
