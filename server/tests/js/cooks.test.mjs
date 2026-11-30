import test from "node:test";
import assert from "node:assert/strict";
import { MIN_COOK_MS, cookLine, countsAsCooked, finishMessage } from "../../mamarmiton_server/web/cooks.js";

test("reading the steps quickly is not cooking", () => {
  assert.equal(countsAsCooked(30 * 1000), false);
  assert.equal(countsAsCooked(MIN_COOK_MS - 1), false);
  assert.equal(countsAsCooked(MIN_COOK_MS), true);
  assert.equal(countsAsCooked(45 * 60 * 1000), true);
});

test("the goodbye message", () => {
  assert.equal(finishMessage(1), "Bon appétit ! Première fois pour cette recette.");
  assert.equal(finishMessage(3), "Bon appétit ! C'était la 3e fois.");
  assert.equal(finishMessage(3, false), "Bon appétit !");  // counts hidden
  assert.equal(finishMessage(0), "Bon appétit !");
});

test("the line on the recipe page", () => {
  assert.equal(cookLine(0, ""), "");
  assert.equal(cookLine(1, ""), "Faite une fois");
  assert.equal(cookLine(5, "nonsense"), "Faite 5 fois");
  assert.match(cookLine(2, "2026-11-12T18:00:00+00:00"), /^Faite 2 fois · la dernière le \d\d\/\d\d\/2026$/);
  assert.match(cookLine(1, "2026-11-12T18:00:00+00:00"), /^Faite une fois, le \d\d\/\d\d\/2026$/);
});
