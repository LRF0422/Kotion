/**
 * Durable plugin bundles: round-trip, chunking, corruption tolerance, removal,
 * and operation ordering.
 *
 * Run with: pnpm --filter @kn/core check:plugin-bundle-store
 */
import { strict as assert } from "node:assert";
import type { PluginBundle, StorageService } from "@kn/common";
import { LocalPluginBundleStore } from "./plugin-bundle-store";

const createMemoryStorage = (): StorageService & { keysIn: (namespace: string) => string[] } => {
    const values = new Map<string, unknown>();
    const id = (namespace: string, key: string) => `${namespace}\u0000${key}`;
    const service: {
        keysIn: (namespace: string) => string[];
    } & Partial<StorageService> = {
        keysIn(namespace: string) {
            const prefix = `${namespace}\u0000`;
            return [...values.keys()]
                .filter((key) => key.startsWith(prefix))
                .map((key) => key.slice(prefix.length));
        },
        async get(namespace: string, key: string) {
            const value = values.get(id(namespace, key));
            return value === undefined
                ? null
                : { value, namespace, key, rev: 1, updatedAt: 0 } as never;
        },
        async set(namespace: string, key: string, value: unknown) {
            values.set(id(namespace, key), value);
            return { value, namespace, key, rev: 1, updatedAt: 0 } as never;
        },
        async delete(namespace: string, key: string) {
            return values.delete(id(namespace, key));
        },
        async keys(namespace: string, prefix?: string) {
            return service.keysIn(namespace)
                .filter((key) => !prefix || key.startsWith(prefix))
                .sort();
        },
    };
    return service as unknown as StorageService & { keysIn: (namespace: string) => string[] };
};

const main = async (): Promise<void> => {
    const storage = createMemoryStorage();
    const store = new LocalPluginBundleStore(storage);

    const small: PluginBundle = {
        code: "console.log('small')",
        pluginKey: "small-plugin",
        name: "Small Plugin",
        version: "1.0.0",
        source: "installed",
    };
    await store.save(small);
    assert.deepEqual(await store.list(), [small], "a small bundle must round-trip");

    const largeCode = `console.log('${"x".repeat(1_100_000)}')`;
    const large: PluginBundle = {
        code: largeCode,
        pluginKey: "large-plugin",
        name: "Large Plugin",
        version: "2.0.0",
        source: "dev",
        sourceLabel: "/tmp/large-plugin",
        css: ".large { color: red }",
    };
    await store.save(large);
    const listed = await store.list();
    assert.equal(listed.length, 2, "both bundles must be listed");
    const restored = listed.find((bundle) => bundle.pluginKey === "large-plugin");
    assert(restored, "the large bundle must be present");
    assert.equal(restored!.code, largeCode, "chunked code must round-trip intact");
    assert.equal(restored!.sourceLabel, "/tmp/large-plugin");
    assert.equal(restored!.css, ".large { color: red }");

    const chunkKeys = (await storage.keys("app.plugin-bundles", "__large/")).length;
    assert(chunkKeys > 0, "a >1 MiB bundle must be stored in chunks");

    await store.remove("large-plugin");
    assert.deepEqual(await store.list(), [small], "removing one bundle must keep the other");
    assert.equal(
        (await storage.keys("app.plugin-bundles", "__large/")).length,
        0,
        "removing a chunked bundle must delete its chunks",
    );

    await storage.set("app.plugin-bundles", "bundle-corrupt", { version: 1, savedAt: 1, bundle: {} });
    assert.deepEqual(
        await store.list(),
        [small],
        "a corrupt persisted entry must be skipped instead of blocking the store",
    );

    await store.save(small);
    const remove = store.remove("small-plugin");
    const saveAgain = store.save({ ...small, version: "1.0.1" });
    await Promise.all([remove, saveAgain]);
    const after = await store.list();
    assert.equal(after.length, 1, "serialized save/remove must leave exactly one bundle");
    assert.equal(after[0].version, "1.0.1", "the later save must win over the earlier remove");

    let rejected = false;
    try {
        await store.save({ code: "", pluginKey: "bad", name: "Bad" });
    } catch {
        rejected = true;
    }
    assert(rejected, "an empty bundle code must be rejected");

    console.log("plugin bundle store checks passed");
};

void main();
