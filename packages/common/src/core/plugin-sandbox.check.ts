/**
 * Plugin sandbox (P1) host + bootstrap checks.
 *
 * Run with: pnpm check:plugin-sandbox
 */
import { strict as assert } from "node:assert";
import * as vm from "node:vm";
import {
    PLUGIN_SANDBOX_WORKER_SOURCE,
    PluginSandboxHost,
    type PluginSandboxWorker,
} from "./plugin-sandbox";
import { PluginRuntimeHealth } from "./plugin-runtime-health";
import { KPlugin, PluginManager } from "./PluginManager";
import type { PluginRegistration } from "./global-namespace";
import { pluginScriptLoader } from "../utils/import-util";

class FakeWorker implements PluginSandboxWorker {
    posted: any[] = [];
    terminated = false;
    private listeners = new Map<string, Set<(event: any) => void>>();

    constructor(private readonly onPost: (worker: FakeWorker, message: any) => void) {}

    postMessage(message: unknown): void {
        this.posted.push(message);
        this.onPost(this, message);
    }

    addEventListener(type: string, listener: (event: any) => void): void {
        let listeners = this.listeners.get(type);
        if (!listeners) {
            listeners = new Set();
            this.listeners.set(type, listeners);
        }
        listeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: any) => void): void {
        this.listeners.get(type)?.delete(listener);
    }

    terminate(): void {
        this.terminated = true;
    }

    emit(type: string, event: any): void {
        for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    }

    respond(message: unknown): void {
        this.emit("message", { data: message });
    }
}

const hostTests = async (): Promise<void> => {
    /* -- normal result + worker reuse -- */
    const health = new PluginRuntimeHealth({ maxFaults: 10 });
    const workers: FakeWorker[] = [];
    let reply = true;
    const host = new PluginSandboxHost({
        health,
        createWorker: () => {
            const worker = new FakeWorker((self, message) => {
                if (message.type !== "run" || !reply) return;
                queueMicrotask(() => self.respond({
                    type: "result",
                    id: message.id,
                    ok: true,
                    value: { echo: message.input },
                }));
            });
            workers.push(worker);
            return worker;
        },
    });
    const first = await host.run({
        pluginKey: "plugin-a",
        pluginName: "Plugin A",
        task: "echo",
        handlerSource: "(input) => input",
        input: { answer: 42 },
    });
    assert.deepEqual(first, { echo: { answer: 42 } });
    await host.run({
        pluginKey: "plugin-a",
        task: "echo",
        handlerSource: "(input) => input",
        input: { answer: 43 },
    });
    assert.equal(workers.length, 1, "the same plugin reuses its worker for consecutive tasks");
    assert.equal(workers[0].posted.length, 2, "both runs reached the worker");

    /* -- allowed capability is brokered -- */
    const calls: any[] = [];
    const capabilityHost = new PluginSandboxHost({
        health: new PluginRuntimeHealth({ maxFaults: 10 }),
        invokeCapability: async (capability, params) => {
            calls.push({ capability, params });
            return { ok: true };
        },
        createWorker: () => new FakeWorker((worker, message) => {
            if (message.type === "run") {
                worker.respond({
                    type: "capability",
                    id: message.id,
                    callId: 1,
                    capability: "http.request",
                    params: { url: "https://example.test" },
                });
            } else if (message.type === "capability-result") {
                queueMicrotask(() => worker.respond({
                    type: "result",
                    id: message.id,
                    ok: true,
                    value: message.ok ? { capabilityValue: message.value } : { capabilityError: message.error },
                }));
            }
        }),
    });
    const capabilityResult = await capabilityHost.run({
        pluginKey: "plugin-b",
        task: "network",
        handlerSource: "(input, ctx) => ctx.call('http.request', { url: input.url })",
        permissions: ["http.request"],
        input: { url: "https://example.test" },
    });
    assert.equal(calls.length, 1, "the host invoker was called once");
    assert.deepEqual(calls[0], { capability: "http.request", params: { url: "https://example.test" } });
    assert.deepEqual(capabilityResult, { capabilityValue: { ok: true } });

    /* -- undeclared capability is refused and counted as a fault -- */
    const deniedHealth = new PluginRuntimeHealth({ maxFaults: 10 });
    let deniedResponse: any;
    const deniedHost = new PluginSandboxHost({
        health: deniedHealth,
        invokeCapability: async () => ({ shouldNotBeCalled: true }),
        createWorker: () => new FakeWorker((worker, message) => {
            if (message.type === "run") {
                worker.respond({
                    type: "capability",
                    id: message.id,
                    callId: 1,
                    capability: "http.request",
                    params: {},
                });
            } else if (message.type === "capability-result") {
                deniedResponse = message;
                queueMicrotask(() => worker.respond({
                    type: "result",
                    id: message.id,
                    ok: false,
                    error: message.error,
                    fault: false,
                }));
            }
        }),
    });
    await assert.rejects(deniedHost.run({
        pluginKey: "plugin-c",
        task: "network",
        handlerSource: "(input, ctx) => ctx.call('http.request', {})",
        permissions: [],
    }));
    assert.equal(deniedResponse.ok, false, "the worker is told the capability was refused");
    assert.equal(deniedResponse.error.name, "SandboxPermissionError");
    assert.equal(
        deniedHealth.snapshot().find(entry => entry.pluginKey === "plugin-c")?.faults,
        1,
        "an undeclared capability call counts as a worker fault",
    );

    /* -- unsupported declared permission is rejected before a worker starts -- */
    let started = 0;
    const rejectingHost = new PluginSandboxHost({
        createWorker: () => {
            started += 1;
            return new FakeWorker(() => {});
        },
    });
    await assert.rejects(rejectingHost.run({
        pluginKey: "plugin-d",
        task: "bad",
        handlerSource: "() => 1",
        permissions: ["shell.browserOpen"],
    }), /unsupported capabilities/);
    assert.equal(started, 0);

    /* -- timeout terminates, reports, and the next call restarts -- */
    const timeoutHealth = new PluginRuntimeHealth({ maxFaults: 10 });
    reply = false;
    const timeoutWorkers: FakeWorker[] = [];
    const timeoutHost = new PluginSandboxHost({
        health: timeoutHealth,
        defaultTimeoutMs: 1_000,
        maxTimeoutMs: 5_000,
        createWorker: () => {
            const worker = new FakeWorker((self, message) => {
                if (message.type !== "run" || !reply) return;
                queueMicrotask(() => self.respond({
                    type: "result", id: message.id, ok: true, value: "restarted",
                }));
            });
            timeoutWorkers.push(worker);
            return worker;
        },
    });
    await assert.rejects(
        timeoutHost.run({
            pluginKey: "plugin-timeout",
            task: "spin",
            handlerSource: "() => new Promise(() => {})",
            timeoutMs: 20,
        }),
        (error: any) => error?.name === "TimeoutError",
    );
    assert.equal(timeoutWorkers[0].terminated, true, "a timed-out worker is terminated");
    assert.equal(timeoutHost.hasWorker("plugin-timeout"), false);
    assert.equal(
        timeoutHealth.snapshot().find(entry => entry.pluginKey === "plugin-timeout")?.faults,
        1,
    );
    reply = true;
    assert.equal(
        await timeoutHost.run({
            pluginKey: "plugin-timeout",
            task: "now-fine",
            handlerSource: "() => 'restarted'",
            timeoutMs: 1_000,
        }),
        "restarted",
    );
    assert.equal(timeoutWorkers.length, 2, "the next call starts a fresh worker");

    /* -- abort rejects without a plugin fault and terminates -- */
    const abortHealth = new PluginRuntimeHealth({ maxFaults: 10 });
    const abortWorkers: FakeWorker[] = [];
    const abortHost = new PluginSandboxHost({
        health: abortHealth,
        createWorker: () => {
            const worker = new FakeWorker(() => {});
            abortWorkers.push(worker);
            return worker;
        },
    });
    const controller = new AbortController();
    const aborted = abortHost.run({
        pluginKey: "plugin-abort",
        task: "slow",
        handlerSource: "() => new Promise(() => {})",
        timeoutMs: 1_000,
        signal: controller.signal,
    });
    queueMicrotask(() => controller.abort());
    await assert.rejects(aborted, (error: any) => error?.name === "AbortError");
    assert.equal(abortWorkers[0].terminated, true);
    assert.equal(abortHealth.snapshot().length, 0, "cancellation is not a plugin fault");

    /* -- a hard worker crash fails the call and reports -- */
    const crashHealth = new PluginRuntimeHealth({ maxFaults: 10 });
    let crashWorker!: FakeWorker;
    const crashHost = new PluginSandboxHost({
        health: crashHealth,
        createWorker: () => {
            crashWorker = new FakeWorker((self, message) => {
                if (message.type === "run") {
                    queueMicrotask(() => self.emit("error", { message: "segfault-like crash" }));
                }
            });
            return crashWorker;
        },
    });
    await assert.rejects(
        crashHost.run({
            pluginKey: "plugin-crash",
            task: "crash",
            handlerSource: "() => 1",
            timeoutMs: 1_000,
        }),
        /crashed/,
    );
    assert.equal(crashWorker.terminated, true);
    assert.equal(
        crashHealth.snapshot().find(entry => entry.pluginKey === "plugin-crash")?.faults,
        1,
    );

    /* -- ReferenceError = handler closed over host module state -- */
    const referenceHealth = new PluginRuntimeHealth({ maxFaults: 10 });
    const referenceHost = new PluginSandboxHost({
        health: referenceHealth,
        createWorker: () => new FakeWorker((self, message) => {
            if (message.type !== "run") return;
            queueMicrotask(() => self.respond({
                type: "result",
                id: message.id,
                ok: false,
                error: { name: "ReferenceError", message: "helper is not defined" },
                fault: false,
            }));
        }),
    });
    await assert.rejects(
        referenceHost.run({
            pluginKey: "plugin-ref",
            task: "closure",
            handlerSource: "() => helper()",
            timeoutMs: 1_000,
        }),
        /helper is not defined/,
    );
    assert.equal(
        referenceHealth.snapshot().find(entry => entry.pluginKey === "plugin-ref")?.faults,
        1,
        "a ReferenceError from a non-self-contained handler counts as a runtime fault",
    );

    /* -- scoped storage capability -- */
    const storageCalls: any[] = [];
    const storageHost = new PluginSandboxHost({
        health: new PluginRuntimeHealth({ maxFaults: 10 }),
        storage: {
            get: async (pluginKey, key) => {
                storageCalls.push(["get", pluginKey, key]);
                return { stored: true };
            },
            set: async (pluginKey, key, value) => {
                storageCalls.push(["set", pluginKey, key, value]);
            },
            delete: async (pluginKey, key) => {
                storageCalls.push(["delete", pluginKey, key]);
                return true;
            },
        },
        createWorker: () => new FakeWorker((worker, message) => {
            if (message.type === "run") {
                worker.respond({
                    type: "capability",
                    id: message.id,
                    callId: 1,
                    capability: "storage.set",
                    params: { key: "counter", value: message.input.value },
                });
            } else if (message.type === "capability-result") {
                queueMicrotask(() => worker.respond({
                    type: "result", id: message.id, ok: true, value: message.ok,
                }));
            }
        }),
    });
    assert.equal(
        await storageHost.run({
            pluginKey: "plugin-storage",
            task: "save",
            handlerSource: "(input, ctx) => ctx.storage.set('counter', input.value)",
            permissions: ["storage.set"],
            input: { value: 7 },
        }),
        true,
    );
    assert.deepEqual(storageCalls, [["set", "plugin-storage", "counter", 7]]);

    /* -- node lane is used when declared and supported, and its dispose is forwarded -- */
    const nodeCalls: any[] = [];
    let disposedKey = "";
    const nodeHost = new PluginSandboxHost({
        health: new PluginRuntimeHealth({ maxFaults: 10 }),
        node: {
            run: async (request) => {
                nodeCalls.push(request);
                return { viaNode: true };
            },
            cancel: () => {},
            dispose: (pluginKey) => {
                disposedKey = pluginKey;
            },
        },
        createWorker: () => {
            throw new Error("worker must not be used for an eligible node task");
        },
    });
    const nodeResult = await nodeHost.run({
        pluginKey: "plugin-node",
        task: "node-only",
        handlerSource: "() => 1",
        runtime: "node",
        permissions: ["http.request"],
        timeoutMs: 1_234,
    });
    assert.deepEqual(nodeResult, { viaNode: true });
    assert.equal(nodeCalls.length, 1);
    assert.equal(nodeCalls[0].runtime, "node");
    assert.equal(nodeCalls[0].timeoutMs, 1_234);
    nodeHost.disposePlugin("plugin-node");
    assert.equal(disposedKey, "plugin-node", "dispose reaches the node backend");
};

/**
 * Execute the real bootstrap script in a Node VM with Worker-like globals.
 * This catches bootstrap protocol/regression bugs the fake-worker tests cannot.
 */
const bootstrapVmTests = async (): Promise<void> => {
    const context: any = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        DOMException,
        URLSearchParams,
        URL,
        TextDecoder,
        TextEncoder,
        atob,
        btoa,
        queueMicrotask,
    };
    vm.createContext(context);
    // In a real Worker the global object is `self`.
    context.self = context;
    let onPost: (message: any) => void = () => {};
    context.postMessage = (message: any) => onPost(message);
    vm.runInContext(PLUGIN_SANDBOX_WORKER_SOURCE, context, { filename: "plugin-sandbox-worker.js" });

    let nextId = 1;
    const runInVm = (
        handler: (input: any, ctx: any) => any,
        input: unknown,
        permissions: string[] = ["http.request"],
    ): Promise<any> => {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("VM sandbox task timed out")), 2_000);
            onPost = (message: any) => {
                if (message.type === "capability") {
                    if (message.capability === "http.request") {
                        context.onmessage({
                            data: {
                                type: "capability-result",
                                id: message.id,
                                callId: message.callId,
                                ok: true,
                                value: {
                                    status: 200,
                                    statusText: "OK",
                                    headers: { "content-type": "application/json" },
                                    bodyText: JSON.stringify({ answer: 42 }),
                                    bodyBase64: "",
                                    bodyEncoding: "text",
                                },
                            },
                        });
                        return;
                    }
                    if (message.capability === "storage.set") {
                        context.onmessage({
                            data: {
                                type: "capability-result",
                                id: message.id,
                                callId: message.callId,
                                ok: true,
                                value: undefined,
                            },
                        });
                        return;
                    }
                    return;
                }
                if (message.type === "result" && message.id === id) {
                    clearTimeout(timer);
                    if (message.ok) resolve(message.value);
                    else reject(new Error(message.error?.message || "sandbox task failed"));
                }
            };
            context.onmessage({
                data: {
                    type: "run",
                    id,
                    handlerSource: handler.toString(),
                    input,
                    permissions,
                    fetchTimeoutMs: 1_000,
                },
            });
        });
    };

    const result = await runInVm(async (input: any, ctx: any) => {
        const response = await ctx.fetch(input.url);
        const data = await response.json();
        return {
            ok: response.ok,
            status: response.status,
            answer: data.answer,
            signalAborted: ctx.signal.aborted,
        };
    }, { url: "https://example.test/data" });
    // Objects created inside the VM have that realm's prototypes; compare by
    // value rather than by prototype identity.
    assert.deepEqual(JSON.parse(JSON.stringify(result)), {
        ok: true, status: 200, answer: 42, signalAborted: false,
    });

    const blocked = await runInVm(async () => {
        try {
            await globalThis.fetch("https://example.test/blocked");
            return "allowed";
        } catch {
            return "blocked";
        }
    }, null);
    assert.equal(blocked, "blocked", "the global fetch path is disabled inside the worker");

    const storageResult = await runInVm(
        async (input: any, ctx: any) => {
            await ctx.storage.set("last", input);
            return "stored";
        },
        { value: 7 },
        ["storage.set"],
    );
    assert.equal(storageResult, "stored", "ctx.storage is wired through the capability broker");
};

const managerSandboxTests = async (): Promise<void> => {
    const health = new PluginRuntimeHealth({ maxFaults: 10 });
    const workers: FakeWorker[] = [];
    const sandboxHost = new PluginSandboxHost({
        health,
        createWorker: () => {
            const worker = new FakeWorker((self, message) => {
                if (message.type !== "run") return;
                queueMicrotask(() => self.respond({
                    type: "result",
                    id: message.id,
                    ok: true,
                    value: { handled: message.input },
                }));
            });
            workers.push(worker);
            return worker;
        },
    });
    const manager = new PluginManager({
        resolveUrl: (resourcePath: string) => resourcePath,
        hostApiVersion: "2.3.0",
        runtimeHealth: health,
        sandboxHost,
    }, []);
    const handler = async (input: any) => input;
    const plugin = new KPlugin({
        name: "Sandbox Manager Demo",
        status: "active",
        sandbox: { tasks: { echo: { handler, permissions: [] } } },
    } as any);
    const originalLoad = pluginScriptLoader.load;
    (pluginScriptLoader as any).load = async (): Promise<PluginRegistration> => ({
        exports: { default: plugin },
        meta: { apiVersion: "2.3.0" },
    });
    try {
        assert(await manager.installPlugin({
            pluginKey: "sandbox-manager",
            name: "Sandbox Manager Demo",
            version: "1.0.0",
            versionId: "v1",
            resourcePath: "/sandbox-manager.js",
        } as any), "sandbox fixture installs");
        assert.equal(manager.hasSandboxTask(handler), true, "the active plugin declares the handler");
        const result = await manager.runSandboxTask(handler, { hello: "world" });
        assert.deepEqual(JSON.parse(JSON.stringify(result)), { handled: { hello: "world" } });
        assert.equal(workers.length, 1);

        manager.uninstallPlugin("sandbox-manager");
        assert.equal(manager.hasSandboxTask(handler), false, "uninstall removes the task declaration");
        assert.equal(workers[0].terminated, true, "uninstall terminates the plugin worker");
        await assert.rejects(
            manager.runSandboxTask(handler, {}),
            /not a declared sandbox task/,
        );
    } finally {
        (pluginScriptLoader as any).load = originalLoad;
    }
};

const run = async (): Promise<void> => {
    // The bootstrap is a string in the bundle; syntax-check it before any VM run.
    new Function(PLUGIN_SANDBOX_WORKER_SOURCE);
    await hostTests();
    await bootstrapVmTests();
    await managerSandboxTests();
    console.log("plugin sandbox checks passed");
};

run().catch(error => {
    console.error(error);
    process.exit(1);
});
