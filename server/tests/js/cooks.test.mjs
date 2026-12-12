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

test("lastCookedText: how long ago, in plain words", async () => {
  const { lastCookedText } = await import("../../mamarmiton_server/web/cooks.js");
  const now = new Date("2026-12-12T18:00:00Z");
  const ago = (days) => new Date(now - days * 86400000).toISOString();
  assert.equal(lastCookedText("", now), "");
  assert.equal(lastCookedText("not a date", now), "");
  assert.equal(lastCookedText(ago(0.2), now), "Dernière fois : aujourd'hui");
  assert.equal(lastCookedText(ago(1.5), now), "Dernière fois : hier");
  assert.equal(lastCookedText(ago(4), now), "Dernière fois : il y a 4 jours");
  assert.equal(lastCookedText(ago(8), now), "Dernière fois : il y a une semaine");
  assert.equal(lastCookedText(ago(22), now), "Dernière fois : il y a 3 semaines");
  assert.equal(lastCookedText(ago(45), now), "Dernière fois : il y a un mois");
  assert.equal(lastCookedText(ago(200), now), "Dernière fois : il y a 6 mois");
  assert.equal(lastCookedText(ago(400), now), "Dernière fois : il y a plus d'un an");
  assert.equal(lastCookedText(ago(800), now), "Dernière fois : il y a plus de 2 ans");
});
