/**
 * Checks that values over the StorageService limit round-trip through chunks.
 *
 * Run with: pnpm --filter @kn/core check:large-value
 */
import { getLargeValue, setLargeValue } from "./large-value";
import type { StorageService } from "@kn/common";

let pass = 0;
let fail = 0;
function check(name: string, condition: boolean, actual?: unknown): void {
    if (condition) {
        pass += 1;
        console.log("  ok   " + name);
    } else {
        fail += 1;
        console.log("  FAIL " + name + (actual === undefined ? "" : "  -> " + JSON.stringify(actual)));
    }
}

const MAX = 2 * 1024 * 1024;
class LimitedStorage {
    readonly entries = new Map<string, unknown>();

    async get(namespace: string, key: string) {
        const value = this.entries.get(`${namespace}/${key}`);
        return value === undefined ? null : { value };
    }
    async set(namespace: string, key: string, value: unknown) {
        const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
        if (bytes > MAX) throw new Error(`oversized storage value: ${bytes} bytes`);
        this.entries.set(`${namespace}/${key}`, value);
        return { value };
    }
    async delete(namespace: string, key: string) {
        return this.entries.delete(`${namespace}/${key}`);
    }
}

async function main(): Promise<void> {
    const storage = new LimitedStorage();
    const ns = "app.agent";
    const large = {
        messages: [
            {
                role: "user",
                content: "汉".repeat(300_000) + "🙂".repeat(40_000) + "x".repeat(1_500_000),
            },
        ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(large)).length;
    check("the test value is over the direct limit", bytes > 1_000_000, bytes);

    let threw = false;
    try {
        await setLargeValue(storage as unknown as StorageService, ns, "run/big", large);
    } catch (error) {
        threw = true;
        console.log("    error: " + (error instanceof Error ? error.message : String(error)));
    }
    check("every chunk fits under the storage limit", !threw);
    const manifest = storage.entries.get(`${ns}/run/big`) as { __large?: boolean; chunks?: number } | undefined;
    check("the primary key holds a manifest", manifest?.__large === true && (manifest?.chunks ?? 0) > 1, manifest);
    const restored = await getLargeValue<typeof large>(storage as unknown as StorageService, ns, "run/big");
    check("the value round-trips exactly", restored?.messages?.[0]?.content === large.messages[0].content);

    await setLargeValue(storage as unknown as StorageService, ns, "run/big", { small: true });
    check(
        "overwriting with a small value removes old chunks",
        ![...storage.entries.keys()].some((key) => key.startsWith(`${ns}/__large/`)),
    );
    check("the small value is readable", (await getLargeValue<{ small: boolean }>(storage as unknown as StorageService, ns, "run/big"))?.small === true);

    console.log("\n" + pass + " passed, " + fail + " failed");
    if (fail > 0) process.exit(1);
}

void main();
