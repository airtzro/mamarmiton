import test from "node:test";
import assert from "node:assert/strict";
import { MOST_COOKED, SORTS, search, sortRecipes } from "../../mamarmiton_server/web/search.js";

const recipe = (nom, extra = {}, ings = []) => ({ nom, ingredients: ings.map((n) => ({ nom: n })), tags: [], temps: 0, temps_cuisson: 0, ...extra });
const names = (list) => list.map((x) => x.nom);

test("a typo in a title word still finds the recipe", () => {
  const list = [recipe("Blanquette de veau"), recipe("Gâteau au chocolat"), recipe("Tarte aux pommes")];
  assert.deepEqual(names(search(list, { text: "blanquete" })), ["Blanquette de veau"]);
  assert.deepEqual(names(search(list, { text: "gatau chocolat" })), ["Gâteau au chocolat"]);
  assert.deepEqual(names(search(list, { text: "GATEAU" })), ["Gâteau au chocolat"]);
});

test("typos are also found in ingredient names", () => {
  const list = [recipe("Plat du dimanche", {}, ["Poulet fermier"]), recipe("Salade")];
  assert.deepEqual(names(search(list, { text: "poullet" })), ["Plat du dimanche"]);
});

test("short words and wrong first words are not forgiven", () => {
  const list = [recipe("Pain perdu"), recipe("Pâtes au thon")];
  assert.deepEqual(names(search(list, { text: "pon" })), []);  // 3 letters: no typo allowed
  assert.deepEqual(names(search(list, { text: "gateau pain" })), []);  // every word must match
  assert.deepEqual(names(search(list, { text: "pian" })), ["Pain perdu"]);  // 4 letters: one swap
});

test("longer words tolerate two typos", () => {
  const list = [recipe("Ratatouille provençale")];
  assert.equal(search(list, { text: "ratatuile" }).length, 1);
  assert.equal(search(list, { text: "provencael" }).length, 1);  // swapped letters
  assert.equal(search(list, { text: "provenqaxo" }).length, 0);  // three edits
});

test("exact matches rank before typo matches, whatever the sort", () => {
  const mixed = [recipe("Tarte aux pomes"), recipe("Compote de pommes")];
  assert.deepEqual(names(search(mixed, { text: "pommes" })), ["Compote de pommes", "Tarte aux pomes"]);
});

test("the quick filter keeps recipes of 30 minutes or less, with a known time", () => {
  const list = [recipe("A", { temps: 10, temps_cuisson: 20 }), recipe("B", { temps: 10, temps_cuisson: 21 }), recipe("C")];
  assert.deepEqual(names(search(list, { quick: true })), ["A"]);
  assert.equal(search(list, { quick: false }).length, 3);
});

test("the cooking filter keeps one method", () => {
  const list = [recipe("A", { type_cuisson: "Four" }), recipe("B", { type_cuisson: "Poêle" }), recipe("C")];
  assert.deepEqual(names(search(list, { cooking: "Four" })), ["A"]);
  assert.deepEqual(names(search(list, { cooking: "Four", quick: true })), []);
});

const r = (nom, cooked = 0, cooked_last = "") => ({ nom, cooked, cooked_last });

test("« Plus cuisinées » puts the recipes made most often first", () => {
  assert.ok(SORTS.includes(MOST_COOKED));
  const list = [r("Crêpes", 2, "2026-11-01"), r("Tarte", 0), r("Gâteau", 5, "2026-10-01"), r("Abricots", 0), r("Pain", 2, "2026-11-20")];
  // ties: the one made last first; never made: by name, at the end
  assert.deepEqual(sortRecipes(list, MOST_COOKED).map((x) => x.nom), ["Gâteau", "Pain", "Crêpes", "Abricots", "Tarte"]);
});

test("recipes without a count (older data) sort as never made", () => {
  const list = [{ nom: "B" }, r("A", 1, "2026-11-01"), { nom: "C", cooked: 3 }];
  assert.deepEqual(sortRecipes(list, MOST_COOKED).map((x) => x.nom), ["C", "A", "B"]);
});
