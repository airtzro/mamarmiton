import test from "node:test";
import assert from "node:assert/strict";
import { bytesText, level, spaceLines } from "../../mamarmiton_server/web/space.js";

const MB = 1024 * 1024;

test("sizes in French", () => {
  assert.equal(bytesText(0), "0 o");
  assert.equal(bytesText(1536), "1,5 Ko");
  assert.equal(bytesText(2048 * MB), "2 Go");
  assert.equal(bytesText(350 * MB), "350 Mo");
});

test("levels", () => {
  assert.equal(level(10, 100), "ok");
  assert.equal(level(90, 100), "high");
  assert.equal(level(100, 100), "full");
  assert.equal(level(5, 0), "ok");
});

test("lines from /me", () => {
  const lines = spaceLines({ recipes_used: 12, recipes_limit: 5000, storage_used: 1.5 * MB, storage_limit: 2048 * MB,
    ai_allowance: 30, ai_used: 30 });
  assert.deepEqual(lines.map((l) => l.key), ["recipes", "storage", "ai"]);
  assert.equal(lines[0].text, "12 sur 5000");
  assert.equal(lines[1].text, "1,5 Mo sur 2 Go");
  assert.equal(lines[2].level, "full");
  assert.match(lines[2].note, /lecture simple/);
});

test("a full book says so; no AI in the plan says so", () => {
  const lines = spaceLines({ recipes_used: 5, recipes_limit: 5, ai_allowance: 0, ai_used: 0 });
  assert.equal(lines[0].level, "full");
  assert.match(lines[0].note, /plein/);
  assert.equal(lines.at(-1).text, "non inclus dans votre formule");
});

test("an older server without the numbers shows nothing", () => {
  assert.deepEqual(spaceLines({ username: "x" }), []);
  assert.deepEqual(spaceLines(null), []);
});
