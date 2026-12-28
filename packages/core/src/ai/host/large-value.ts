/**
 * Chunked storage for values that can exceed the StorageService 2 MiB value
 * limit (long chat histories, run envelopes, projections).
 *
 * Small values are stored as-is. Larger values are split into UTF-8-safe string
 * chunks under a generation-specific key prefix; the primary key holds a small
 * manifest. A new generation is written before the manifest flips, so a crash
 * never leaves the current value pointing at half-written chunks.
 */
import type { StorageService } from "@kn/common";

const DIRECT_LIMIT_BYTES = 1_000_000;
const CHUNK_BYTES = 256 * 1024;
const CHUNK_PREFIX = "__large/";

interface ChunkManifest {
    __large: true;
    generation: string;
    chunks: number;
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
): Promise<void> {
    const previous = await storage.get<unknown>(namespace, key);
    const previousManifest = previous && isManifest(previous.value) ? previous.value : null;
    const json = JSON.stringify(value);
    if (json === undefined) {
        await storage.set(namespace, key, value);
        return;
    }
    const bytes = new TextEncoder().encode(json);
    if (bytes.length <= DIRECT_LIMIT_BYTES) {
        await storage.set(namespace, key, value);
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
    await storage.set(namespace, key, {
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
