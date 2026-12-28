/**
 * Plugin runtime health + quarantine checks.
 *
 * Run with: pnpm check:plugin-health
 */
import { PluginRuntimeHealth, type PluginHealthPersistenceState } from "./plugin-runtime-health";
import { KPlugin, PluginManager } from "./PluginManager";
import type { PluginRegistration } from "./global-namespace";
import type { PluginBundle, PluginBundleStore } from "./plugin-bundle";
import { pluginScriptLoader } from "../utils/import-util";

let checks = 0;
const assert = (condition: unknown, message: string): void => {
    checks += 1;
    if (!condition) throw new Error(message);
};

const registration = (name: string): PluginRegistration => ({
    exports: {
        default: new KPlugin({ name, status: "active" } as any),
    },
    meta: { apiVersion: "2.3.0" },
});

class FakeBundleStore implements PluginBundleStore {
    bundles = new Map<string, PluginBundle>();

    async list(): Promise<PluginBundle[]> {
        return [...this.bundles.values()];
    }

    async save(bundle: PluginBundle): Promise<void> {
        this.bundles.set(bundle.pluginKey, bundle);
    }

    async remove(pluginKey: string): Promise<void> {
        this.bundles.delete(pluginKey);
    }
}

const healthChecks = (): void => {
    let now = 1_000;
    const health = new PluginRuntimeHealth({ maxFaults: 3, windowMs: 1_000, now: () => now });
    const events: string[] = [];
    health.subscribe(event => events.push(event.type));

    health.reportFault("demo", "render", new Error("boom"), { pluginName: "Demo" });
    health.reportFault("demo", "render", new Error("boom"));
    assert(!health.isQuarantined("demo"), "two failures below the threshold must not quarantine");

    // Let the first two roll out of the sliding window.
    now += 1_001;
    health.reportFault("demo", "tool", new Error("boom2"));
    health.reportFault("demo", "tool", new Error("boom2"));
    assert(!health.isQuarantined("demo"), "old failures must leave the sliding window");

    health.reportFault("demo", "tool", new Error("boom3"));
    assert(health.isQuarantined("demo"), "the third failure inside the window quarantines");
    assert(events.includes("quarantined"), "quarantine must be announced to subscribers");
    assert(health.quarantineOf("demo")?.pluginName === "Demo", "quarantine keeps the display name");

    const faultEvents = events.filter(type => type === "fault").length;
    health.reportFault("demo", "render", new Error("ignored"));
    assert(
        events.filter(type => type === "fault").length === faultEvents,
        "faults reported after quarantine must be ignored",
    );

    assert(health.snapshot().some(entry => entry.pluginKey === "demo" && entry.quarantined), "snapshot exposes quarantine");
    assert(health.reinstate("demo"), "reinstate reports the state change");
    assert(!health.isQuarantined("demo"), "reinstate lifts the quarantine");
    assert(health.reinstate("demo") === false, "a second reinstate is a no-op");

    // A fresh start after reinstate must be able to quarantine again.
    health.reportFault("demo", "render", new Error("again"));
    health.reportFault("demo", "render", new Error("again"));
    health.reportFault("demo", "render", new Error("again"));
    assert(health.isQuarantined("demo"), "reinstate resets the fault window");

    // The window must count per plugin.
    health.reportFault("other", "render", new Error("x"));
    health.reportFault("other", "render", new Error("x"));
    assert(!health.isQuarantined("other"), "another plugin's failures must not quarantine this one");

    assert(health.clearFaults("other") === undefined, "clearFaults is a void reset");
    health.reportFault("other", "render", new Error("x"));
    assert(!health.isQuarantined("other"), "clearFaults starts the window over");
};

const persistenceChecks = async (): Promise<void> => {
    let saved: PluginHealthPersistenceState | undefined;
    const health = new PluginRuntimeHealth({
        maxFaults: 1,
        persistence: {
            load: async () => ({
                version: 1,
                quarantined: [{
                    pluginKey: "old",
                    pluginName: "Old Plugin",
                    kind: "render",
                    reason: "bad render",
                    at: 42,
                }],
            }),
            save: async (state) => {
                saved = state;
            },
        },
    });
    await health.hydrate();
    assert(health.isQuarantined("old"), "hydrate restores persisted quarantine decisions");
    assert(health.quarantineOf("old")?.reason === "bad render", "hydrate keeps the stored reason");

    assert(health.reinstate("old"), "reinstate clears a hydrated quarantine");
    await Promise.resolve();
    assert(saved !== undefined && saved.quarantined.length === 0, "reinstate persists the empty quarantine set");
};

const managerReinstallChecks = async (): Promise<void> => {
    const health = new PluginRuntimeHealth({ maxFaults: 1, windowMs: 60_000 });
    const manager = new PluginManager({
        resolveUrl: (resourcePath: string) => resourcePath,
        hostApiVersion: "2.3.0",
        runtimeHealth: health,
    }, []);
    const originalLoad = pluginScriptLoader.load;
    (pluginScriptLoader as any).load = async () => registration("Reinstall Demo");
    const descriptor = {
        pluginKey: "reinstall-demo",
        name: "Reinstall Demo",
        version: "1.0.0",
        versionId: "v1",
        resourcePath: "/reinstall-demo.js",
    };
    try {
        assert(await manager.installPlugin(descriptor as any), "fixture plugin installs");
        health.reportFault("reinstall-demo", "render", new Error("boom"));
        assert(!manager.hasPlugin("reinstall-demo"), "single-fault threshold quarantines the plugin");
        assert(
            manager.getQuarantinedPlugins().some(record => record.pluginKey === "reinstall-demo"),
            "the quarantine record is visible while the plugin is inactive",
        );
        assert(await manager.installPlugin(descriptor as any), "an explicit reinstall lifts the quarantine");
        assert(!health.isQuarantined("reinstall-demo"), "reinstall clears the quarantine record");
        assert(manager.hasPlugin("reinstall-demo"), "the reinstalled plugin is active again");
    } finally {
        (pluginScriptLoader as any).load = originalLoad;
    }
};

const managerRetryChecks = async (): Promise<void> => {
    const health = new PluginRuntimeHealth({ maxFaults: 1, windowMs: 60_000 });
    const store = new FakeBundleStore();
    const manager = new PluginManager({
        resolveUrl: (resourcePath: string) => resourcePath,
        hostApiVersion: "2.3.0",
        bundleStore: store,
        runtimeHealth: health,
    }, []);
    const originalLoad = pluginScriptLoader.load;
    (pluginScriptLoader as any).load = async () => registration("Retry Demo");
    try {
        const installed = await manager.installBundle({
            code: "export default {}",
            pluginKey: "retry-demo",
            name: "Retry Demo",
            version: "1.0.0",
        });
        assert(installed.ok, "fixture bundle installs");
        health.reportFault("retry-demo", "render", new Error("boom"));
        assert(!manager.hasPlugin("retry-demo"), "quarantine drops the plugin");
        assert(store.bundles.has("retry-demo"), "quarantine keeps the persisted bundle");

        assert(await manager.retryPlugin("retry-demo"), "retryPlugin restores the persisted bundle");
        assert(manager.hasPlugin("retry-demo"), "the plugin is active after retry");
        assert(!health.isQuarantined("retry-demo"), "retry lifts the quarantine");
    } finally {
        (pluginScriptLoader as any).load = originalLoad;
    }
};

const commandAttributionChecks = async (): Promise<void> => {
    const health = new PluginRuntimeHealth({ maxFaults: 10, windowMs: 60_000 });
    const manager = new PluginManager({
        resolveUrl: (resourcePath: string) => resourcePath,
        hostApiVersion: "2.3.0",
        runtimeHealth: health,
    }, []);
    const originalLoad = pluginScriptLoader.load;
    const plugin = new KPlugin({
        name: "Action Demo",
        status: "active",
        editorExtension: [{
            name: "action-demo",
            extendsion: [],
            slashConfig: [{
                slash: "demo",
                text: "Demo",
                action: () => {
                    throw new Error("slash action exploded");
                },
            }],
        }],
    } as any);
    (pluginScriptLoader as any).load = async () => ({
        exports: { default: plugin },
        meta: { apiVersion: "2.3.0" },
    });
    try {
        assert(await manager.installPlugin({
            pluginKey: "action-demo",
            name: "Action Demo",
            version: "1.0.0",
            versionId: "v1",
            resourcePath: "/action-demo.js",
        } as any), "action fixture installs");
        const extension = manager.resolveEditorExtensions().find(item => item.name === "action-demo");
        const action = (extension?.slashConfig?.[0] as { action?: (editor: unknown) => void } | undefined)?.action;
        assert(typeof action === "function", "slash action is resolved");
        let threw = false;
        try {
            action?.(null);
        } catch (error) {
            threw = error instanceof Error && error.message === "slash action exploded";
        }
        assert(threw, "the guard rethrows the original error");
        const snapshot = health.snapshot().find(entry => entry.pluginKey === "action-demo");
        assert(snapshot?.faults === 1, "a throwing slash action is attributed to its plugin");
    } finally {
        (pluginScriptLoader as any).load = originalLoad;
    }
};

const run = async (): Promise<void> => {
    healthChecks();
    await persistenceChecks();
    await managerReinstallChecks();
    await managerRetryChecks();
    await commandAttributionChecks();
    console.log(`plugin runtime health checks passed (${checks} assertions)`);
};

run().catch(error => {
    console.error(error);
    process.exit(1);
});
