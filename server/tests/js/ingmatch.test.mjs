import test from "node:test";
import assert from "node:assert/strict";
import { ingredientTerms, splitByIngredients } from "../../mamarmiton_server/web/ingmatch.js";

const marked = (text, ings) =>
  splitByIngredients(text, ingredientTerms(ings.map((nom) => ({ nom })))).filter((p) => p.ing).map((p) => p.text);

test("plain name, case and accents", () => {
  assert.deepEqual(marked("Ajouter la Farine et le sucre.", ["farine", "sucre"]), ["Farine", "sucre"]);
  assert.deepEqual(marked("Casser les œufs.", ["oeufs"]), ["œufs"]);
  assert.deepEqual(marked("Casser les oeufs.", ["œuf"]), ["oeufs"]);
  assert.deepEqual(marked("Verser la crème fraîche.", ["creme fraiche"]), ["crème fraîche"]);
});

test("plural either way", () => {
  assert.deepEqual(marked("Éplucher la carotte.", ["carottes"]), ["carotte"]);
  assert.deepEqual(marked("Couper les poireaux.", ["poireau"]), ["poireaux"]);
});

test("main word of a longer name, containers and articles", () => {
  assert.deepEqual(marked("Faire fondre le beurre.", ["beurre doux"]), ["beurre"]);
  assert.deepEqual(marked("Hacher l'ail.", ["gousses d'ail"]), ["ail"]);
  assert.deepEqual(marked("Ajouter le persil.", ["brins de persil"]), ["persil"]);
  assert.deepEqual(marked("Saler et poivrer, ajouter le sel.", ["sel et poivre"]), ["sel"]);
  assert.deepEqual(marked("Cuire les pommes de terre.", ["pommes de terre (grosses)"]), ["pommes de terre"]);
});

test("plural inside a longer name matches the whole name, not just its head", () => {
  assert.deepEqual(marked("Éplucher les pommes de terre.", ["pomme de terre"]), ["pommes de terre"]);
  assert.deepEqual(marked("Éplucher la pomme de terre.", ["pommes de terre"]), ["pomme de terre"]);
  assert.deepEqual(marked("Râper les noix de coco.", ["noix de coco"]), ["noix de coco"]);
});

test("whole words only", () => {
  assert.deepEqual(marked("Saler le plat.", ["sel"]), []);
  assert.deepEqual(marked("Ajouter le sucre glace.", ["sucre"]), ["sucre"]);
  assert.deepEqual(marked("Le riz, puis du rizotto.", ["riz"]), ["riz"]);
});

test("pieces rebuild the original text", () => {
  const text = "Mélanger œufs, farine\net lait.";
  const pieces = splitByIngredients(text, ingredientTerms([{ nom: "oeufs" }, { nom: "lait" }]));
  assert.equal(pieces.map((p) => p.text).join(""), text);
  assert.deepEqual(splitByIngredients("Rien.", []), [{ text: "Rien.", ing: false }]);
});
