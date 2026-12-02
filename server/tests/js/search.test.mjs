import test from "node:test";
import assert from "node:assert/strict";
import { MOST_COOKED, SORTS, sortRecipes } from "../../mamarmiton_server/web/search.js";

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
