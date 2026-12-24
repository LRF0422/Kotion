/**
 * Persisted plugin bundles: installs are saved, restores come back offline, and
 * uninstall/remote-install keep the local store honest.
 *
 * Run with: pnpm --filter @kn/common check:plugin-bundle-persistence
 */
import { strict as assert } from "node:assert";
import { KPlugin, PluginManager } from "./PluginManager";
import type { PluginBundle, PluginBundleStore } from "./plugin-bundle";
import type { PluginRegistration } from "./global-namespace";
import { pluginScriptLoader } from "../utils/import-util";

class FakeBundleStore implements PluginBundleStore {
    bundles = new Map<string, PluginBundle>();
    saved = 0;

    async list(): Promise<PluginBundle[]> {
        return [...this.bundles.values()];
    }

    async save(bundle: PluginBundle): Promise<void> {
        this.saved += 1;
        this.bundles.set(bundle.pluginKey, bundle);
    }

    async remove(pluginKey: string): Promise<void> {
        this.bundles.delete(pluginKey);
    }
}

const registration = (plugin: KPlugin<any>, apiVersion = "2.0.0"): PluginRegistration => ({
    exports: { default: plugin },
    meta: { apiVersion },
});

const managerWith = (store: PluginBundleStore): PluginManager =>
    new PluginManager(
        { resolveUrl: (path) => path, hostApiVersion: "2.0.0", bundleStore: store },
        [],
    );

async function main(): Promise<void> {
    const originalLoad = pluginScriptLoader.load;
    const originalFetch = globalThis.fetch;
    let nextRegistration: PluginRegistration = registration(
        new KPlugin({ name: "Stored Dev", status: "ACTIVE" }),
    );
    pluginScriptLoader.load = async () => nextRegistration;

    try {
        /* -- installBundle persists and restoreBundles brings it back -- */
        const devStore = new FakeBundleStore();
        const devManager = managerWith(devStore);
        const installed = await devManager.installBundle({
            code: "export default {}",
            pluginKey: "stored-dev",
            name: "Stored Dev",
            version: "1.0.0",
        });
        assert(installed.ok, "the dev install must succeed");
        assert.equal(devStore.bundles.get("stored-dev")?.source, "dev");
        assert.equal(devStore.bundles.get("stored-dev")?.code, "export default {}");
        const savedAfterInstall = devStore.saved;

        const devRestoreManager = managerWith(devStore);
        await devRestoreManager.init([]);
        const devRestore = await devRestoreManager.restoreBundles();
        assert.deepEqual(devRestore.restored, ["stored-dev"]);
        assert.deepEqual(devRestore.failed, []);
        assert.equal(devRestoreManager.getPluginEntry("stored-dev")?.source, "dev");
        assert.equal(devStore.saved, savedAfterInstall, "restore must not re-save the bundle");

        /* -- an installed bundle stays runtime-local across init([]) -- */
        const installedStore = new FakeBundleStore();
        const installedManager = managerWith(installedStore);
        nextRegistration = registration(new KPlugin({ name: "Stored Installed", status: "ACTIVE" }));
        const installedBundle = await installedManager.installBundle({
            code: "export default {}",
            pluginKey: "stored-installed",
            name: "Stored Installed",
            version: "2.0.0",
            source: "installed",
        });
        assert(installedBundle.ok, "the installed-source bundle must install");
        assert.equal(installedStore.bundles.get("stored-installed")?.source, "installed");

        const installedRestoreManager = managerWith(installedStore);
        await installedRestoreManager.init([]);
        await installedRestoreManager.restoreBundles();
        assert.equal(
            installedRestoreManager.getPluginEntry("stored-installed")?.source,
            "installed",
        );
        await installedRestoreManager.init([]);
        assert(
            installedRestoreManager.hasPlugin("stored-installed"),
            "a locally persisted installed bundle must survive a plugin re-init",
        );

        installedRestoreManager.uninstallPlugin("stored-installed");
        assert.equal(
            installedStore.bundles.has("stored-installed"),
            false,
            "uninstall must remove the persisted bundle",
        );

        /* -- remote installs are downloaded and persisted as installed -- */
        const remoteStore = new FakeBundleStore();
        const remoteManager = managerWith(remoteStore);
        nextRegistration = registration(new KPlugin({ name: "Remote Plugin", status: "ACTIVE" }));
        const remoteCode = "console.log('remote code')";
        globalThis.fetch = (async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => new TextEncoder().encode(remoteCode).buffer,
        })) as unknown as typeof fetch;
        const remoteInstalled = await remoteManager.installPlugin({
            name: "Remote Plugin",
            pluginKey: "remote-plugin",
            resourcePath: "/remote.js",
            version: "3.0.0",
            versionId: 7,
        });
        assert(remoteInstalled, "the remote install must succeed");
        const persistedRemote = remoteStore.bundles.get("remote-plugin");
        assert(persistedRemote, "the remote install must be persisted");
        assert.equal(persistedRemote!.code, remoteCode);
        assert.equal(persistedRemote!.source, "installed");
        assert.equal(persistedRemote!.version, "3.0.0");
        assert.equal(persistedRemote!.versionId, 7);

        /* -- an integrity mismatch refuses to persist the downloaded copy -- */
        const integrityStore = new FakeBundleStore();
        const integrityManager = managerWith(integrityStore);
        nextRegistration = registration(new KPlugin({ name: "Integrity Plugin", status: "ACTIVE" }));
        await integrityManager.installPlugin({
            name: "Integrity Plugin",
            pluginKey: "integrity-plugin",
            resourcePath: "/integrity.js",
            integrity: "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        });
        assert.equal(
            integrityStore.bundles.has("integrity-plugin"),
            false,
            "a downloaded copy that does not match SRI must not be persisted",
        );
    } finally {
        pluginScriptLoader.load = originalLoad;
        globalThis.fetch = originalFetch;
    }

    console.log("plugin bundle persistence checks passed");
}

void main();
