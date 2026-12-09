import { test } from "node:test";
import assert from "node:assert/strict";
import { trimSlashes, trimTrailingSlashes } from "../src/core/strings.ts";
import { normalizeMeetUrl } from "../src/core/meet.ts";

test("slash trimming is linear and exact", () => {
  assert.equal(trimTrailingSlashes("https://x.test///"), "https://x.test");
  assert.equal(trimTrailingSlashes("/"), "");
  assert.equal(trimSlashes("//abc-defg-hij/"), "abc-defg-hij");
  const long = "/".repeat(200_000) + "a" + "/".repeat(200_000);
  const t = performance.now();
  assert.equal(trimSlashes(long), "a");
  assert.ok(performance.now() - t < 200);
});

test("Meet URLs still normalise", () => {
  assert.equal(normalizeMeetUrl("meet.google.com/ABC-defg-hij/?authuser=0"), "https://meet.google.com/abc-defg-hij");
  assert.equal(normalizeMeetUrl("https://zoom.us/j/1"), null);
});
