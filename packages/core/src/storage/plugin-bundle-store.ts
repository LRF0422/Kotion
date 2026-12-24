/**
 * Durable plugin bundles in the app's StorageService.
 *
 * Desktop StorageService is SQLite. Bundle code can exceed the single-value
 * limit, so values go through the chunked large-value helper. Operations are
 * serialized per store: an uninstall (fire-and-forget at the sync registry API)
 * can never delete a bundle that was just installed again.
 */
import type { PluginBundle, PluginBundleStore, StorageService } from "@kn/common";
import { deleteLargeValue, getLargeValue, setLargeValue } from "../ai/host/large-value";

const NAMESPACE = "app.plugin-bundles";
const KEY_PREFIX = "bundle-";
const STORED_VERSION = 1;
const MAX_TOKEN_LENGTH = 360;

interface StoredPluginBundle {
    version: number;
    savedAt: number;
    bundle: PluginBundle;
}

const stableHash = (value: string): string => {
    let left = 0x811c9dc5;
    let right = 0x9e3779b9;
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        left = Math.imul(left ^ code, 0x01000193);
        right = Math.imul(right + code, 0x85ebca6b);
    }
    return `${(left >>> 0).toString(36).padStart(7, "0")}${(right >>> 0).toString(36).padStart(7, "0")}`;
};

const tokenFor = (pluginKey: string): string => {
    try {
        const bytes = new TextEncoder().encode(pluginKey);
        let binary = "";
        for (let index = 0; index < bytes.length; index += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
        }
        const token = btoa(binary)
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/g, "");
        if (token.length <= MAX_TOKEN_LENGTH) return `b-${token}`;
    } catch {
        // Fall through to the stable hash.
    }
    return `h-${stableHash(pluginKey)}`;
};

const isBundle = (value: unknown): value is PluginBundle => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const bundle = value as Partial<PluginBundle>;
    return typeof bundle.code === "string" && bundle.code.length > 0
        && typeof bundle.pluginKey === "string" && bundle.pluginKey.length > 0
        && typeof bundle.name === "string" && bundle.name.length > 0;
};

const isStoredBundle = (value: unknown): value is StoredPluginBundle => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const stored = value as Partial<StoredPluginBundle>;
    return stored.version === STORED_VERSION
        && typeof stored.savedAt === "number"
        && isBundle(stored.bundle);
};

export class LocalPluginBundleStore implements PluginBundleStore {
    private tail: Promise<void> = Promise.resolve();

    constructor(private readonly storage: StorageService) {}

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.tail.then(operation, operation);
        this.tail = next.then(() => undefined, () => undefined);
        return next;
    }

    private keyFor(pluginKey: string): string {
        return `${KEY_PREFIX}${tokenFor(pluginKey)}`;
    }

    async list(): Promise<PluginBundle[]> {
        return this.serialize(async () => {
            const keys = await this.storage.keys(NAMESPACE, KEY_PREFIX);
            const found: StoredPluginBundle[] = [];
            for (const key of keys) {
                try {
                    const stored = await getLargeValue<unknown>(this.storage, NAMESPACE, key);
                    if (isStoredBundle(stored)) found.push(stored);
                } catch {
                    // A corrupt entry must not block the rest of the bundles.
                }
            }
            found.sort((left, right) => left.savedAt - right.savedAt);
            return found.map((stored) => stored.bundle);
        });
    }

    async save(bundle: PluginBundle): Promise<void> {
        if (!isBundle(bundle)) {
            throw new Error("PLUGIN_BUNDLE_INVALID: code, name and pluginKey are required");
        }
        await this.serialize(async () => {
            const stored: StoredPluginBundle = {
                version: STORED_VERSION,
                savedAt: Date.now(),
                bundle,
            };
            await setLargeValue(this.storage, NAMESPACE, this.keyFor(bundle.pluginKey), stored);
        });
    }

    async remove(pluginKey: string): Promise<void> {
        const key = this.keyFor(pluginKey);
        await this.serialize(() => deleteLargeValue(this.storage, NAMESPACE, key));
    }
}
