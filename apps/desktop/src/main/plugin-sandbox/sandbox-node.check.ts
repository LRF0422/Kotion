/**
 * Desktop process-lane manager + embedded runner end-to-end check.
 *
 * Runs the real runner script in a Node child process over IPC (the same
 * protocol utilityProcess uses), with the manager's Electron-free core.
 *
 * Run with: pnpm --filter @kn/desktop check:sandbox-node
 */
import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginSandboxNodeManager, type SandboxNodeChild } from "./node-manager";
import { PLUGIN_SANDBOX_NODE_RUNNER_SOURCE } from "./runner-source";

const dir = mkdtempSync(join(tmpdir(), "kn-sandbox-node-"));
const runnerFile = join(dir, "runner.mjs");
writeFileSync(runnerFile, PLUGIN_SANDBOX_NODE_RUNNER_SOURCE, "utf8");

const children: Array<ReturnType<typeof fork>> = [];
const forkChild = (): SandboxNodeChild => {
    const child = fork(runnerFile, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(child);
    return {
        on: (event: string, listener: (...args: any[]) => void): unknown => {
            child.on(event as any, listener as any);
            return child;
        },
        postMessage: (message: unknown) => {
            child.send(message as any);
        },
        kill: () => {
            child.kill();
            return true;
        },
    };
};

const invocations: Array<{ capability: string; params: any }> = [];
const manager = new PluginSandboxNodeManager({
    forkChild,
    defaultTimeoutMs: 5_000,
    maxTimeoutMs: 10_000,
    invokeCapability: async (capability, params) => {
        invocations.push({ capability, params });
        return {
            status: 200,
            statusText: "OK",
            headers: { "content-type": "application/json" },
            bodyText: JSON.stringify({ answer: 42 }),
            bodyBase64: "",
            bodyEncoding: "text",
            bodyBytes: 15,
            durationMs: 3,
        };
    },
});

const run = async (): Promise<void> => {
    try {
        /* -- declared http.request capability is brokered and returns full result -- */
        const status = await manager.run({
            pluginKey: "plugin-node",
            task: "call",
            handlerSource: "async (input, ctx) => { const r = await ctx.call('http.request', input); return { status: r.status, body: await ctx.fetch('https://example.test').then(r2 => r2.json()) } }",
            permissions: ["http.request"],
            input: { url: "https://example.test" },
            timeoutMs: 2_000,
        });
        assert.deepEqual(
            JSON.parse(JSON.stringify(status)),
            { status: 200, body: { answer: 42 } },
        );
        assert.equal(invocations.length, 2, "ctx.call and ctx.fetch both reached the host invoker");
        assert.equal(invocations[0].capability, "http.request");
        assert.equal(manager.size(), 1);

        /* -- handler exceptions are ordinary rejections (no sandbox fault) -- */
        await assert.rejects(
            manager.run({
                pluginKey: "plugin-node",
                task: "boom",
                handlerSource: "() => { throw new Error('handler boom') }",
                timeoutMs: 2_000,
            }),
            (error: any) => error?.message === "handler boom" && error?.sandboxFault !== true,
        );

        /* -- undeclared capability kills the process and is marked as a fault -- */
        await assert.rejects(
            manager.run({
                pluginKey: "plugin-node",
                task: "bad-capability",
                handlerSource: "async (input, ctx) => ctx.call('storage.get', { key: 'x' })",
                permissions: ["http.request"],
                timeoutMs: 2_000,
            }),
            (error: any) => error?.name === "SandboxPermissionError" && error?.sandboxFault === true,
        );
        assert.equal(manager.hasChild("plugin-node"), false, "a capability violation kills the process");

        /* -- timeout kills the process and reports a fault -- */
        await assert.rejects(
            manager.run({
                pluginKey: "plugin-timeout",
                task: "spin",
                handlerSource: "() => new Promise(() => {})",
                timeoutMs: 50,
            }),
            (error: any) => error?.name === "TimeoutError" && error?.sandboxFault === true,
        );
        assert.equal(manager.hasChild("plugin-timeout"), false);
        assert.equal(manager.size(), 0);

        /* -- the next call starts a fresh process -- */
        const after = await manager.run({
            pluginKey: "plugin-timeout",
            task: "ok",
            handlerSource: "async (input, ctx) => input.answer",
            input: { answer: "restarted" },
            timeoutMs: 2_000,
        });
        assert.equal(after, "restarted");
        assert.equal(manager.size(), 1);

        /* -- dispose stops a child without leaving a live process -- */
        manager.disposeAll();
        assert.equal(manager.size(), 0);
    } finally {
        manager.disposeAll();
        for (const child of children) {
            if (child.exitCode === null && !child.killed) child.kill();
        }
    }
};

run().then(async () => {
    await new Promise(resolve => setTimeout(resolve, 100));
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    console.log("plugin node sandbox checks passed");
}).catch(error => {
    console.error(error);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    process.exit(1);
});
