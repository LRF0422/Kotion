/**
 * Renderer recovery URL rules.
 *
 * Run with: pnpm --filter @kn/desktop check:renderer-recovery
 */
import { strict as assert } from "node:assert";
import { isSafeModeUrl, SAFE_MODE_PARAM, withSafeMode } from "./renderer-recovery";

assert.equal(SAFE_MODE_PARAM, "knSafeMode");
assert.equal(isSafeModeUrl("app://./"), false);
assert.equal(isSafeModeUrl("app://./page/space/page?x=1"), false);
assert.equal(isSafeModeUrl("app://./?knSafeMode=1"), true);
assert.equal(isSafeModeUrl("http://localhost:5173/page?knSafeMode=1&foo=bar"), true);
assert.equal(isSafeModeUrl("not a url"), false);
assert.equal(isSafeModeUrl(undefined), false);

assert.equal(withSafeMode("app://./page?x=1", true), "app://./page?x=1&knSafeMode=1");
assert.equal(withSafeMode("app://./page?knSafeMode=1&x=1", false), "app://./page?x=1");
assert.equal(withSafeMode("app://./page#section", true), "app://./page?knSafeMode=1#section");
assert.equal(withSafeMode("app://./page?knSafeMode=1", true).match(/knSafeMode/g)?.length, 1);
assert.equal(withSafeMode("not a url", true), "not a url");

console.log("renderer recovery checks passed");
