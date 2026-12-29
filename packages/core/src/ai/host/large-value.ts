/**
 * Chunked storage for values that can exceed the StorageService 2 MiB value
 * limit (long chat histories, run envelopes, projections).
 *
 * Small values are stored as-is. Larger values are split into UTF-8-safe string
 * chunks under a generation-specific key prefix; the primary key holds a small
 * manifest. A new generation is written before the manifest flips, so a crash
 * never leaves the current value pointing at half-written chunks.
 */
import type { StorageBatchOperation, StorageService } from "@kn/common";

const DIRECT_LIMIT_BYTES = 1_000_000;
const CHUNK_BYTES = 256 * 1024;
const CHUNK_PREFIX = "__large/";

interface ChunkManifest {
    __large: true;
    generation: string;
    chunks: number;
}

/**
 * Extra keys that must become visible at the same moment as the primary value.
 *
 * Derived indexes (for example the active-run index) live in their own keys:
 * writing them in a second call leaves a window where the primary value and
 * the index disagree, which a crash would make permanent. Folding them into
 * the manifest flip keeps the two in lockstep on the SQLite backend.
 */
export interface LargeValueCompanion {
    set?: ReadonlyArray<{ key: string; value: unknown }>;
    delete?: readonly string[];
}

const isManifest = (value: unknown): value is ChunkManifest =>
    Boolean(
        value &&
            typeof value === "object" &&
            (value as { __large?: unknown }).__large === true &&
            typeof (value as { generation?: unknown }).generation === "string" &&
            typeof (value as { chunks?: unknown }).chunks === "number",
    );

const generationId = (): string =>
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const chunkKey = (key: string, generation: string, index: number): string =>
    `${CHUNK_PREFIX}${encodeURIComponent(key)}/${generation}/${index}`;

async function deleteChunks(
    storage: StorageService,
    namespace: string,
    key: string,
    manifest: ChunkManifest,
): Promise<void> {
    for (let index = 0; index < manifest.chunks; index += 1) {
        await storage.delete(namespace, chunkKey(key, manifest.generation, index));
    }
}

const companionOperations = (
    namespace: string,
    companion: LargeValueCompanion | undefined,
): StorageBatchOperation[] => {
    if (!companion) return [];
    const operations: StorageBatchOperation[] = [];
    for (const entry of companion.set ?? []) {
        operations.push({ type: "set", namespace, key: entry.key, value: entry.value });
    }
    for (const key of companion.delete ?? []) {
        operations.push({ type: "delete", namespace, key });
    }
    return operations;
};

export async function getLargeValue<T>(
    storage: StorageService,
    namespace: string,
    key: string,
): Promise<T | null> {
    // A writer flips the manifest and then deletes the previous generation's
    // chunks. A reader that picked up the old manifest can see a missing chunk
    // in that window; re-reading the manifest once sees the new generation
    // instead of reporting a live value as absent (a blank transcript or a
    // missing run during orphan recovery).
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const entry = await storage.get<unknown>(namespace, key);
        if (!entry) return null;
        if (!isManifest(entry.value)) return entry.value as T;
        const manifest = entry.value;
        const decoder = new TextDecoder();
        let json = "";
        let complete = true;
        for (let index = 0; index < manifest.chunks; index += 1) {
            const chunk = await storage.get<string>(namespace, chunkKey(key, manifest.generation, index));
            if (!chunk || typeof chunk.value !== "string") {
                complete = false;
                break;
            }
            json += chunk.value;
        }
        if (!complete) continue;
        try {
            return JSON.parse(json) as T;
        } catch {
            // The manifest is written only after every chunk, so a complete
            // read that cannot parse means the stored value is corrupt.
            return null;
        }
    }
    return null;
}

export async function setLargeValue<T>(
    storage: StorageService,
    namespace: string,
    key: string,
    value: T,
    companion?: LargeValueCompanion,
): Promise<void> {
    const previous = await storage.get<unknown>(namespace, key);
    const previousManifest = previous && isManifest(previous.value) ? previous.value : null;
    const extra = companionOperations(namespace, companion);
    const commit = async (primary: unknown): Promise<void> => {
        if (extra.length > 0 && typeof storage.batch === "function") {
            await storage.batch([{ type: "set", namespace, key, value: primary }, ...extra]);
            return;
        }
        await storage.set(namespace, key, primary);
        // Minimal test doubles may not implement batch(). Losing atomicity is
        // acceptable there; the desktop SQLite backend always has it.
        for (const operation of extra) {
            if (operation.type === "delete") await storage.delete(namespace, operation.key);
            else await storage.set(namespace, operation.key, operation.value);
        }
    };
    const json = JSON.stringify(value);
    if (json === undefined) {
        await commit(value);
        return;
    }
    const bytes = new TextEncoder().encode(json);
    if (bytes.length <= DIRECT_LIMIT_BYTES) {
        await commit(value);
        if (previousManifest) await deleteChunks(storage, namespace, key, previousManifest);
        return;
    }

    const generation = generationId();
    const decoder = new TextDecoder();
    let chunks = 0;
    let start = 0;
    while (start < bytes.length) {
        let end = Math.min(start + CHUNK_BYTES, bytes.length);
        if (end < bytes.length) {
            // Do not cut in the middle of a multi-byte UTF-8 code point.
            while (end > start && (bytes[end] & 0xc0) === 0x80) end -= 1;
            if (end === start) end = Math.min(start + 4, bytes.length);
        }
        await storage.set(namespace, chunkKey(key, generation, chunks), decoder.decode(bytes.subarray(start, end)));
        chunks += 1;
        start = end;
    }
    await commit({
        __large: true,
        generation,
        chunks,
    } satisfies ChunkManifest);
    if (previousManifest) await deleteChunks(storage, namespace, key, previousManifest);
}

/** Remove a chunked value and every chunk belonging to its current generation. */
export async function deleteLargeValue(
    storage: StorageService,
    namespace: string,
    key: string,
): Promise<void> {
    const previous = await storage.get<unknown>(namespace, key);
    if (previous && isManifest(previous.value)) {
        await deleteChunks(storage, namespace, key, previous.value);
    }
    await storage.delete(namespace, key);
}
