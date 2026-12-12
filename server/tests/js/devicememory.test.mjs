import test from "node:test";
import assert from "node:assert/strict";
import { MAX_RECENT, recentlyViewed, rememberServings, rememberViewed, savedServings } from "../../mamarmiton_server/web/devicememory.js";

function memoryStorage() {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
}

test("recently viewed: the latest first, no duplicates, at most MAX_RECENT, per person", () => {
  const s = memoryStorage();
  rememberViewed(s, "maman", "a");
  rememberViewed(s, "maman", "b");
  rememberViewed(s, "maman", "a");
  assert.deepEqual(recentlyViewed(s, "maman"), ["a", "b"]);
  assert.deepEqual(recentlyViewed(s, "zoe"), []);
  for (let i = 0; i < 20; i++) rememberViewed(s, "maman", `r${i}`);
  assert.equal(recentlyViewed(s, "maman").length, MAX_RECENT);
  assert.equal(recentlyViewed(s, "maman")[0], "r19");
});

test("servings: remembered per recipe, forgotten when back to the recipe's own number", () => {
  const s = memoryStorage();
  assert.equal(savedServings(s, "maman", "cake"), null);
  rememberServings(s, "maman", "cake", 8, 6);
  assert.equal(savedServings(s, "maman", "cake"), 8);
  assert.equal(savedServings(s, "zoe", "cake"), null);
  rememberServings(s, "maman", "cake", 6, 6);
  assert.equal(savedServings(s, "maman", "cake"), null);
});

test("a broken or hand-edited value never breaks the page", () => {
  const s = memoryStorage();
  s.setItem("mamarmiton.recent.maman", "{oops");
  s.setItem("mamarmiton.servings.maman", JSON.stringify({ cake: "huit", pie: -2 }));
  assert.deepEqual(recentlyViewed(s, "maman"), []);
  assert.equal(savedServings(s, "maman", "cake"), null);
  assert.equal(savedServings(s, "maman", "pie"), null);
  const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.deepEqual(recentlyViewed(throwing, "maman"), []);
  rememberViewed(throwing, "maman", "a");  // does not throw
});
