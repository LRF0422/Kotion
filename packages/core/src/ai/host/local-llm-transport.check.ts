/**
 * Checks for local provider config + direct OpenAI-compatible / Anthropic streaming.
 *
 * Run with: pnpm --filter @kn/core check:local-llm
 */
import {
    hasLocalAiKey,
    loadLocalAiConfig,
    loadLocalAiRuntimeConfig,
    loadLocalModelCatalog,
    saveLocalAiConfig,
} from "../local-ai-config";
import { createLocalFirstAgentLlmClient } from "./local-llm-transport";

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, actual?: unknown): void => {
    if (condition) {
        pass += 1;
        console.log("  ok   " + name);
    } else {
        fail += 1;
        console.log("  FAIL " + name + (actual === undefined ? "" : "  -> " + JSON.stringify(actual)));
    }
};

class MemoryStorage {
    readonly entries = new Map<string, unknown>();

    async get(namespace: string, key: string) {
        const value = this.entries.get(`${namespace}/${key}`);
        return value === undefined ? null : { value };
    }
    async set(namespace: string, key: string, value: unknown) {
        this.entries.set(`${namespace}/${key}`, value);
        return { value };
    }
    async delete(namespace: string, key: string) {
        return this.entries.delete(`${namespace}/${key}`);
    }
}

function sseResponse(chunks: string[]): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder();
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A response whose body stays open until the consumer cancels it. */
function openSseResponse(chunks: string[], onCancel?: () => void): Response {
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            const encoder = new TextEncoder();
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        },
        cancel() {
            onCancel?.();
        },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const sseData = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

async function collect(
    chunks: string[],
    request: Record<string, unknown>,
    client = createLocalFirstAgentLlmClient(),
): Promise<any[]> {
    globalThis.fetch = (async () => sseResponse(chunks)) as typeof fetch;
    const events: any[] = [];
    for await (const event of client.stream(request as any)) events.push(event);
    return events;
}

async function main(): Promise<void> {
    const storage = new MemoryStorage();
    (globalThis as any).__llmTestStorage = storage;
    (globalThis as any).__llmTestDesktop = undefined;

    await saveLocalAiConfig(
        {
            providers: [
                {
                    id: "deepseek",
                    name: "DeepSeek",
                    baseUrl: "https://api.deepseek.com/v1",
                    models: [{ id: "deepseek-chat", maxTokens: 2048 }],
                },
            ],
        },
        { deepseek: "sk-test" },
    );
    const config = await loadLocalAiConfig();
    check("provider metadata is stored locally", config.providers.length === 1 && config.providers[0].id === "deepseek");
    check("legacy providers default to the OpenAI protocol", config.providers[0].protocol === "openai", config.providers[0].protocol);
    const catalog = await loadLocalModelCatalog();
    check(
        "configured providers feed the local model catalog",
        catalog.some((model) => model.id === "deepseek-chat"),
        catalog,
    );
    const runtime = await loadLocalAiRuntimeConfig();
    check("the API key is available to the runtime", runtime.providers[0].apiKey === "sk-test");
    check("model ids are normalized", runtime.providers[0].models[0].id === "deepseek-chat");

    let invalid = false;
    try {
        await saveLocalAiConfig({ providers: [{ id: "bad", name: "Bad", baseUrl: "not-a-url", models: [{ id: "x" }] }] });
    } catch {
        invalid = true;
    }
    check("an invalid provider is rejected instead of silently dropped", invalid);

    let captured: { url: string; init: RequestInit } | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = { url: String(input), init: init ?? {} };
        return sseResponse([
            'data: {"model":"deepseek-chat","choices":[{"delta":{"reasoning_content":"think","content":"hello"}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"getPage","arguments":"{\\"id\\":"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"p1\\"}"}}]}}]}\n\n',
            'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n',
            'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":3}}}\n\n',
            "data: [DONE]\n\n",
        ]);
    }) as typeof fetch;

    const events: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient().stream({
        model: "deepseek-chat",
        messages: [
            { role: "user", content: "hi" },
            {
                role: "assistant",
                tool_calls: [{ id: "call_0", function: { name: "x", arguments: "{}" } }],
            },
            { role: "tool", tool_call_id: "call_0", content: "ok" },
        ],
        tools: [
            {
                name: "getPage",
                description: "Read a page",
                inputSchema: { type: "object" },
                kind: "frontend",
                readOnly: true,
                source: "client",
            },
        ],
        toolChoice: "auto",
    } as any)) {
        events.push(event);
    }

    check("the direct request goes to the provider chat endpoint", captured?.url === "https://api.deepseek.com/v1/chat/completions", captured?.url);
    const headers = (captured?.init.headers ?? {}) as Record<string, string>;
    check("the vendor receives the local API key", headers.Authorization === "Bearer sk-test", headers);
    const body = JSON.parse(String(captured?.init.body ?? "{}"));
    check("the model id is sent", body.model === "deepseek-chat", body.model);
    check("streaming is requested", body.stream === true);
    check("the model's maxTokens default is applied", body.max_tokens === 2048, body.max_tokens);
    check("tools are translated to the OpenAI shape", body.tools?.[0]?.function?.name === "getPage");
    check("tool choice is forwarded", body.tool_choice === "auto");
    check(
        "the message log keeps the assistant/tool pair",
        body.messages?.length === 3 && body.messages[2].role === "tool",
        body.messages,
    );

    check("a start frame names the resolved model", events.some((event) => event.type === "start" && event.model === "deepseek-chat"));
    check("reasoning deltas are forwarded", events.some((event) => event.type === "reasoning.delta"));
    check("text deltas are forwarded", events.some((event) => event.type === "text.delta" && event.content === "hello"));
    const toolDeltas = events.filter((event) => event.type === "tool_call.delta");
    check("tool-call fragments are indexed", toolDeltas.length === 2 && toolDeltas[0].index === 0);
    check("the tool call id and name arrive once", toolDeltas[0].id === "call_1" && toolDeltas[0].name === "getPage");
    check("arguments are streamed", toolDeltas[1].argumentsDelta?.includes("p1"));
    check("usage is normalised", events.some((event) => event.type === "usage" && event.usage.promptTokens === 10 && event.usage.cachedPromptTokens === 3));
    check("finish reason is forwarded", events.some((event) => event.type === "finish" && event.reason === "tool_calls"));
    check("provider requests refuse redirects", captured?.init.redirect === "error", captured?.init.redirect);

    console.log("\nOpenAI-compatible fragmented tool calls");
    const concurrent = await collect(
        [
            sseData({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "a", arguments: '{"a":' } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ index: 1, id: "call_b", function: { name: "b", arguments: '{"b":' } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ function: { arguments: "1}" } }] } }] }),
            sseData({ choices: [{ finish_reason: "tool_calls" }] }),
            "data: [DONE]\n\n",
        ],
        { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
    );
    const concurrentDeltas = concurrent.filter((event) => event.type === "tool_call.delta");
    check(
        "concurrent calls keep their own indexes",
        concurrentDeltas.length === 3 &&
            concurrentDeltas[0].index === 0 &&
            concurrentDeltas[1].index === 1 &&
            concurrentDeltas[2].index === 1,
        concurrentDeltas,
    );
    check(
        "tool call ids and names stay on their own call",
        concurrentDeltas[0].id === "call_a" &&
            concurrentDeltas[1].id === "call_b" &&
            concurrentDeltas[1].name === "b" &&
            concurrentDeltas[2].id === undefined,
        concurrentDeltas,
    );

    const mixed = await collect(
        [
            sseData({ choices: [{ delta: { tool_calls: [{ index: 2, id: "call_x", function: { name: "x", arguments: "{" } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ id: "call_x", function: { arguments: "}" } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ id: "call_y", function: { name: "y", arguments: "{" } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ function: { arguments: "1}" } }] } }] }),
            sseData({ choices: [{ finish_reason: "tool_calls" }] }),
            "data: [DONE]\n\n",
        ],
        { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
    );
    const mixedDeltas = mixed.filter((event) => event.type === "tool_call.delta");
    check(
        "explicit indexes are reused for id-only continuations",
        mixedDeltas.length === 4 && mixedDeltas[0].index === 2 && mixedDeltas[1].index === 2,
        mixedDeltas,
    );
    check(
        "synthetic indexes start above explicit ones",
        mixedDeltas[2]?.index === 3 && mixedDeltas[2]?.id === "call_y",
        mixedDeltas,
    );
    check(
        "index/id-less fragments attach to the most recently opened call",
        mixedDeltas[3]?.index === 3 && mixedDeltas[3]?.argumentsDelta === "1}",
        mixedDeltas,
    );

    const idOnly = await collect(
        [
            sseData({ choices: [{ delta: { tool_calls: [{ id: "call_m", function: { name: "m", arguments: "{" } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ id: "call_n", function: { name: "n", arguments: "{" } }] } }] }),
            sseData({ choices: [{ delta: { tool_calls: [{ function: { arguments: "1}" } }] } }] }),
            sseData({ choices: [{ finish_reason: "tool_calls" }] }),
            "data: [DONE]\n\n",
        ],
        { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
    );
    const idOnlyDeltas = idOnly.filter((event) => event.type === "tool_call.delta");
    check(
        "id-only concurrent calls get distinct synthetic indexes",
        idOnlyDeltas.length === 3 &&
            idOnlyDeltas[0].index === 0 &&
            idOnlyDeltas[1].index === 1 &&
            idOnlyDeltas[2].index === 1,
        idOnlyDeltas,
    );

    console.log("\nOpenAI-compatible stream termination");
    const truncated = await collect(
        [sseData({ choices: [{ delta: { content: "partial" } }] })],
        { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
    );
    check(
        "an EOF before finish_reason/[DONE] yields a retryable error frame",
        truncated.some(
            (event) =>
                event.type === "error" &&
                event.retryable === true &&
                event.stage === "after_first_delta" &&
                event.code === "LOCAL_AI_STREAM_TRUNCATED",
        ) && !truncated.some((event) => event.type === "finish"),
        truncated,
    );

    globalThis.fetch = (async () => new Response('{"error":"not sse"}', { status: 200 })) as typeof fetch;
    const nonSse: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient().stream({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
    } as any)) {
        nonSse.push(event);
    }
    check(
        "a 200 non-SSE body is treated as a broken stream",
        nonSse.some((event) => event.type === "error" && event.code === "LOCAL_AI_STREAM_TRUNCATED"),
        nonSse,
    );

    globalThis.fetch = (async () =>
        new Response(
            new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode(sseData({ choices: [{ delta: { content: "partial" } }] })));
                    controller.error(new Error("socket reset"));
                },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
        )) as typeof fetch;
    const upstreamAbortEvents: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient().stream({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
    } as any)) {
        upstreamAbortEvents.push(event);
    }
    check(
        "an upstream stream error yields a retryable error frame",
        upstreamAbortEvents.some(
            (event) =>
                event.type === "error" &&
                event.code === "LOCAL_AI_STREAM_ERROR" &&
                event.retryable === true &&
                event.stage === "after_first_delta",
        ),
        upstreamAbortEvents,
    );

    const doneOnly = await collect(
        [
            sseData({ choices: [{ delta: { content: "ok" } }] }),
            "data: [DONE]\n\n",
        ],
        { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
    );
    check(
        "[DONE] without finish_reason still finishes normally",
        doneOnly.some((event) => event.type === "finish" && event.reason === "stop") &&
            !doneOnly.some((event) => event.type === "error"),
        doneOnly,
    );

    console.log("\nOpenAI-compatible stream lifecycle");
    let cancelled = false;
    globalThis.fetch = (async () =>
        openSseResponse([sseData({ error: { message: "boom" } })], () => {
            cancelled = true;
        })) as typeof fetch;
    const errorFrameEvents: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient().stream({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
    } as any)) {
        errorFrameEvents.push(event);
    }
    check(
        "the response body is cancelled when the stream ends on an error frame",
        cancelled && errorFrameEvents.some((event) => event.type === "error"),
        { cancelled, errorFrameEvents },
    );

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal) {
                signal.addEventListener(
                    "abort",
                    () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                    { once: true },
                );
            }
        })) as typeof fetch;
    let connectTimeout: any;
    try {
        for await (const _event of createLocalFirstAgentLlmClient({ connectTimeoutMs: 30, idleTimeoutMs: 1000 }).stream({
            model: "deepseek-chat",
            messages: [{ role: "user", content: "hi" }],
        } as any)) {
            // no events expected
        }
    } catch (error) {
        connectTimeout = error;
    }
    check(
        "a stalled connect fails with a retryable timeout",
        connectTimeout?.code === "LOCAL_AI_TIMEOUT" && connectTimeout?.retryable === true,
        connectTimeout,
    );

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(sseData({ choices: [{ delta: { content: "before idle" } }] })));
                signal?.addEventListener(
                    "abort",
                    () => {
                        try {
                            controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
                        } catch {
                            // already closed
                        }
                    },
                    { once: true },
                );
            },
        });
        return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof fetch;
    const idleEvents: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient({ connectTimeoutMs: 1000, idleTimeoutMs: 25 }).stream({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "hi" }],
    } as any)) {
        idleEvents.push(event);
    }
    check(
        "an idle stream fails with a retryable error frame",
        idleEvents.some(
            (event) =>
                event.type === "error" &&
                event.code === "LOCAL_AI_IDLE_TIMEOUT" &&
                event.retryable === true &&
                event.stage === "after_first_delta",
        ),
        idleEvents,
    );

    const abortController = new AbortController();
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                signal?.addEventListener(
                    "abort",
                    () => {
                        try {
                            controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
                        } catch {
                            // already closed
                        }
                    },
                    { once: true },
                );
            },
        });
        return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof fetch;
    const cancellationEvents: any[] = [];
    const cancellation = (async () => {
        for await (const event of createLocalFirstAgentLlmClient({ connectTimeoutMs: 1000, idleTimeoutMs: 60_000 }).stream(
            {
                model: "deepseek-chat",
                messages: [{ role: "user", content: "hi" }],
            } as any,
            abortController.signal,
        )) {
            cancellationEvents.push(event);
            if (event.type === "start") abortController.abort();
        }
    })();
    await cancellation;
    check(
        "caller cancellation remains silent",
        cancellationEvents.length === 1 && cancellationEvents[0].type === "start",
        cancellationEvents,
    );

    console.log("\nAnthropic Messages");
    await saveLocalAiConfig(
        {
            providers: [
                {
                    id: "deepseek",
                    name: "DeepSeek",
                    baseUrl: "https://api.deepseek.com/v1",
                    models: [{ id: "deepseek-chat" }],
                },
                {
                    id: "anthropic",
                    name: "Anthropic",
                    baseUrl: "https://api.anthropic.com",
                    protocol: "anthropic",
                    models: [{ id: "claude-sonnet-4-5", maxTokens: 1024 }],
                },
            ],
        },
        { anthropic: "sk-ant" },
    );
    const withAnthropic = await loadLocalAiConfig();
    check(
        "the Anthropic protocol is stored",
        withAnthropic.providers.find((provider) => provider.id === "anthropic")?.protocol === "anthropic",
    );

    captured = undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        captured = { url: String(input), init: init ?? {} };
        return sseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":12,"cache_read_input_tokens":4,"cache_creation_input_tokens":8,"output_tokens":1}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"analyze"}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"getPage","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"id\\":"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"p1\\"}"}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"hello"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":8}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
    }) as typeof fetch;

    const anthropicEvents: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient().stream({
        model: "claude-sonnet-4-5",
        temperature: 0.2,
        messages: [
            { role: "system", content: "sys one" },
            { role: "system", content: "sys two" },
            {
                role: "user",
                content: "hello",
                contentParts: [
                    { type: "text", text: "hello" },
                    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
                ],
            },
            {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "tool_0", function: { name: "getPage", arguments: '{"id":"p1"}' } }],
            },
            { role: "tool", tool_call_id: "tool_0", content: '{"title":"Notes"}' },
        ],
        tools: [
            {
                name: "getPage",
                description: "Read a page",
                inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
                kind: "frontend",
                readOnly: true,
                source: "client",
            },
        ],
        toolChoice: "auto",
    } as any)) {
        anthropicEvents.push(event);
    }

    const anthropicCaptured = captured as { url: string; init: RequestInit } | undefined;
    check("Anthropic requests go to the Messages endpoint", anthropicCaptured?.url === "https://api.anthropic.com/v1/messages", anthropicCaptured?.url);
    const anthropicHeaders = (anthropicCaptured?.init.headers ?? {}) as Record<string, string>;
    check("Anthropic receives x-api-key", anthropicHeaders["x-api-key"] === "sk-ant", anthropicHeaders);
    check("Anthropic receives its version header", anthropicHeaders["anthropic-version"] === "2023-06-01", anthropicHeaders);
    check("Anthropic does not receive a Bearer header", anthropicHeaders.Authorization === undefined, anthropicHeaders);
    check("Anthropic requests refuse redirects", anthropicCaptured?.init.redirect === "error", anthropicCaptured?.init.redirect);
    const anthropicBody = JSON.parse(String(anthropicCaptured?.init.body ?? "{}"));
    check("the system prompt is a top-level field", anthropicBody.system === "sys one\n\nsys two", anthropicBody.system);
    check("Anthropic max_tokens falls back to the model/default", anthropicBody.max_tokens === 1024, anthropicBody.max_tokens);
    check("Anthropic sends the model and temperature", anthropicBody.model === "claude-sonnet-4-5" && anthropicBody.temperature === 0.2);
    check("Anthropic receives tool input_schema", anthropicBody.tools?.[0]?.input_schema?.required?.[0] === "id", anthropicBody.tools);
    check("Anthropic tool choice maps to auto", anthropicBody.tool_choice?.type === "auto", anthropicBody.tool_choice);
    check("the image part becomes an Anthropic image block", anthropicBody.messages?.[0]?.content?.[1]?.source?.type === "base64", anthropicBody.messages?.[0]);
    check(
        "the history becomes tool_use / tool_result blocks",
        anthropicBody.messages?.[1]?.content?.[0]?.type === "tool_use" &&
            anthropicBody.messages?.[1]?.content?.[0]?.input?.id === "p1" &&
            anthropicBody.messages?.[2]?.content?.[0]?.type === "tool_result" &&
            anthropicBody.messages?.[2]?.content?.[0]?.tool_use_id === "tool_0",
        anthropicBody.messages,
    );

    check("a start frame names the Anthropic model", anthropicEvents.some((event) => event.type === "start" && event.model === "claude-sonnet-4-5"));
    check("thinking deltas become reasoning", anthropicEvents.some((event) => event.type === "reasoning.delta" && event.content === "analyze"));
    check("text deltas are forwarded", anthropicEvents.some((event) => event.type === "text.delta" && event.content === "hello"));
    const anthropicToolDeltas = anthropicEvents.filter((event) => event.type === "tool_call.delta");
    check("Anthropic tool blocks are indexed", anthropicToolDeltas.some((event) => event.index === 1 && event.id === "toolu_1" && event.name === "getPage"));
    check("Anthropic argument fragments are forwarded", anthropicToolDeltas.some((event) => event.index === 1 && event.argumentsDelta?.includes("p1")));
    check(
        "Anthropic usage includes cached prompt tokens",
        anthropicEvents.some((event) => event.type === "usage" && event.usage.promptTokens === 24 && event.usage.completionTokens === 8 && event.usage.cachedPromptTokens === 4),
        anthropicEvents.filter((event) => event.type === "usage"),
    );
    check("stop_reason tool_use maps to tool_calls", anthropicEvents.some((event) => event.type === "finish" && event.reason === "tool_calls"));

    console.log("\nAnthropic termination");
    const anthropicTruncated = await collect(
        [
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}\n\n',
        ],
        { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] },
    );
    check(
        "an Anthropic EOF before message_stop/stop_reason yields a retryable error frame",
        anthropicTruncated.some(
            (event) =>
                event.type === "error" &&
                event.code === "LOCAL_AI_STREAM_TRUNCATED" &&
                event.retryable === true &&
                event.stage === "after_first_delta",
        ) && !anthropicTruncated.some((event) => event.type === "finish"),
        anthropicTruncated,
    );

    const anthropicDoneOnly = await collect(
        [
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ],
        { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] },
    );
    check(
        "message_stop without stop_reason still finishes normally",
        anthropicDoneOnly.some((event) => event.type === "finish" && event.reason === "stop") &&
            !anthropicDoneOnly.some((event) => event.type === "error"),
        anthropicDoneOnly,
    );

    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(
                    new TextEncoder().encode(
                        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n',
                    ),
                );
                signal?.addEventListener(
                    "abort",
                    () => {
                        try {
                            controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
                        } catch {
                            // already closed
                        }
                    },
                    { once: true },
                );
            },
        });
        return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }) as typeof fetch;
    const anthropicIdleEvents: any[] = [];
    for await (const event of createLocalFirstAgentLlmClient({ connectTimeoutMs: 1000, idleTimeoutMs: 25 }).stream({
        model: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "hi" }],
    } as any)) {
        anthropicIdleEvents.push(event);
    }
    check(
        "an idle Anthropic stream fails with a retryable error frame",
        anthropicIdleEvents.some(
            (event) =>
                event.type === "error" &&
                event.code === "LOCAL_AI_IDLE_TIMEOUT" &&
                event.retryable === true &&
                event.stage === "after_first_delta",
        ),
        anthropicIdleEvents,
    );

    // Missing key on a non-loopback provider must be a clear, local error.
    await saveLocalAiConfig(
        { providers: [{ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", models: [{ id: "deepseek-chat" }] }] },
        { deepseek: null },
    );
    let missingKey: any;
    try {
        for await (const _event of createLocalFirstAgentLlmClient().stream({
            model: "deepseek-chat",
            messages: [{ role: "user", content: "hi" }],
        } as any)) {
            // no events expected
        }
    } catch (error) {
        missingKey = error;
    }
    check("a missing API key fails with a local code", missingKey?.code === "LOCAL_AI_KEY_MISSING", missingKey?.code);

    console.log("\nNo provider configured");
    await saveLocalAiConfig({ providers: [] }, {});
    check("an empty provider list yields an empty local catalog", (await loadLocalModelCatalog()).length === 0);
    let notConfigured: any;
    try {
        for await (const _event of createLocalFirstAgentLlmClient().stream({
            model: "deepseek-chat",
            messages: [{ role: "user", content: "hi" }],
        } as any)) {
            // no events expected
        }
    } catch (error) {
        notConfigured = error;
    }
    check(
        "no provider fails locally instead of calling the server proxy",
        notConfigured?.code === "LOCAL_AI_NOT_CONFIGURED",
        notConfigured?.code,
    );

    console.log("\nSecret storage");
    const setDesktop = (value: any): void => {
        (globalThis as any).__llmTestDesktop = value;
    };
    const brokenProbe = {
        available: async () => {
            throw new Error("keychain probe failed");
        },
        get: async () => null,
        has: async () => false,
        set: async () => ({ ok: true }),
        remove: async () => ({ ok: true }),
    };

    setDesktop({ secrets: brokenProbe });
    await saveLocalAiConfig({
        providers: [{ id: "secret-read", name: "Read", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }],
    });
    let readProbeError: any;
    try {
        await loadLocalAiRuntimeConfig();
    } catch (error) {
        readProbeError = error;
    }
    check(
        "a broken keychain probe is an error, not a plaintext fallback",
        readProbeError instanceof Error && /钥匙串/.test(readProbeError.message),
        readProbeError,
    );

    setDesktop(undefined);
    await saveLocalAiConfig(
        { providers: [{ id: "secret-write", name: "Write", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
        { "secret-write": "old-plaintext-key" },
    );
    setDesktop({ secrets: brokenProbe });
    let writeProbeError: any;
    try {
        await saveLocalAiConfig(
            { providers: [{ id: "secret-write", name: "Write", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
            { "secret-write": "new-key" },
        );
    } catch (error) {
        writeProbeError = error;
    }
    check(
        "a broken probe does not overwrite the plaintext fallback",
        writeProbeError instanceof Error &&
            storage.entries.get("app.ai/api-key/secret-write") === "old-plaintext-key",
        { error: writeProbeError, value: storage.entries.get("app.ai/api-key/secret-write") },
    );

    setDesktop({
        secrets: {
            available: async () => false,
            get: async () => null,
            has: async () => false,
            set: async () => ({ ok: false, code: "SECRET_NO_KEYCHAIN" }),
            remove: async () => ({ ok: true }),
        },
    });
    await saveLocalAiConfig(
        { providers: [{ id: "secret-fallback", name: "Fallback", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
        { "secret-fallback": "plain-key" },
    );
    const fallbackRuntime = await loadLocalAiRuntimeConfig();
    check(
        "no keychain still uses the documented plaintext fallback",
        fallbackRuntime.providers.find((provider) => provider.id === "secret-fallback")?.apiKey === "plain-key",
        fallbackRuntime,
    );

    setDesktop(undefined);
    await saveLocalAiConfig(
        { providers: [{ id: "secret-set-fail", name: "SetFail", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
        { "secret-set-fail": "old-set-key" },
    );
    setDesktop({
        secrets: {
            available: async () => true,
            get: async () => null,
            has: async () => false,
            set: async () => ({ ok: false, code: "SECRET_TOO_LARGE", error: "too large" }),
            remove: async () => ({ ok: true }),
        },
    });
    let setFailError: any;
    try {
        await saveLocalAiConfig(
            { providers: [{ id: "secret-set-fail", name: "SetFail", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
            { "secret-set-fail": "new-key" },
        );
    } catch (error) {
        setFailError = error;
    }
    check(
        "a failed keychain write is reported and leaves the plaintext fallback intact",
        setFailError instanceof Error &&
            storage.entries.get("app.ai/api-key/secret-set-fail") === "old-set-key",
        { error: setFailError, value: storage.entries.get("app.ai/api-key/secret-set-fail") },
    );

    setDesktop(undefined);
    await saveLocalAiConfig(
        { providers: [{ id: "secret-remove", name: "Remove", baseUrl: "https://example.test/v1", models: [{ id: "m" }] }] },
        { "secret-remove": "plain-remove" },
    );
    setDesktop({
        secrets: {
            available: async () => true,
            get: async () => null,
            has: async () => false,
            set: async () => ({ ok: true }),
            remove: async () => ({ ok: false, code: "SECRET_INVALID_NAMESPACE", error: "remove failed" }),
        },
    });
    let removeFailError: any;
    try {
        await saveLocalAiConfig({ providers: [] }, {});
    } catch (error) {
        removeFailError = error;
    }
    check(
        "a failed keychain removal is reported",
        removeFailError instanceof Error &&
            /钥匙串/.test(removeFailError.message) &&
            !storage.entries.has("app.ai/api-key/secret-remove"),
        removeFailError,
    );

    setDesktop({
        secrets: {
            available: async () => true,
            get: async () => ({ key: "provider.decoy", size: 10, createdAt: 1, updatedAt: 1, value: "", decrypted: false }),
            has: async () => true,
            set: async () => ({ ok: true }),
            remove: async () => ({ ok: true }),
        },
    });
    check(
        "an undecryptable keychain entry is not reported as a saved key",
        (await hasLocalAiKey("decoy")) === false,
    );

    console.log("\nProvider headers");
    setDesktop(undefined);
    await saveLocalAiConfig({
        providers: [
            {
                id: "header-test",
                name: "Header",
                baseUrl: "https://example.test/v1",
                models: [{ id: "m" }],
                headers: {
                    Authorization: "Bearer leaked",
                    "X-Api-Key": "leaked-x",
                    "api-key": "leaked-api",
                    "x-goog-api-key": "leaked-google",
                    "Proxy-Authorization": "Basic leaked",
                    Cookie: "session=leaked",
                    "X-Custom": "keep-me",
                },
            },
        ],
    });
    const headerConfig = await loadLocalAiConfig();
    const headerProvider = headerConfig.providers.find((provider) => provider.id === "header-test");
    check(
        "credential headers are dropped from provider metadata",
        headerProvider?.headers?.Authorization === undefined &&
            headerProvider?.headers?.["X-Api-Key"] === undefined &&
            headerProvider?.headers?.["api-key"] === undefined &&
            headerProvider?.headers?.["x-goog-api-key"] === undefined &&
            headerProvider?.headers?.["Proxy-Authorization"] === undefined &&
            headerProvider?.headers?.Cookie === undefined &&
            headerProvider?.headers?.["X-Custom"] === "keep-me",
        headerProvider?.headers,
    );
    check(
        "no credential header value is persisted",
        !JSON.stringify(storage.entries.get("app.ai/providers") ?? "").includes("leaked"),
        storage.entries.get("app.ai/providers"),
    );

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
