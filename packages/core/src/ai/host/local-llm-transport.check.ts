/**
 * Checks for local provider config + direct OpenAI-compatible streaming.
 *
 * Run with: pnpm --filter @kn/core check:local-llm
 */
import {
    loadLocalAiConfig,
    loadLocalAiRuntimeConfig,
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

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
