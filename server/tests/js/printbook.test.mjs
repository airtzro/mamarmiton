import test from "node:test";
import assert from "node:assert/strict";
import { ALL, MINE } from "../../mamarmiton_server/web/books.js";
import { OTHER_SECTION, bookChapters, canPrintBook, defaultTitle, pdfTitle, printedOn, recipeCount } from "../../mamarmiton_server/web/printbook.js";

const r = (nom, type_plat, access = "owner", owner = "tristan") => ({ id: nom, nom, type_plat, access, owner });
const recipes = [
  r("Tarte aux pommes", "Dessert"), r("éclair", "Dessert"), r("Clafoutis", "Dessert"),
  r("Gratin", "Plat"), r("Soupe", "Entrée"), r("Smoothie", "Boisson"),
  r("Pot-au-feu", "Plat", "read", "maman"), r("Recette 10", "Plat"), r("Recette 2", "Plat"),
];

test("only the Plus plan prints a book", () => {
  assert.equal(canPrintBook({ tier: "plus" }), true);
  assert.equal(canPrintBook({ tier: "base" }), false);
  assert.equal(canPrintBook({}), false);  // an older cached profile without a tier
  assert.equal(canPrintBook(null), false);
});

test("chapters follow the menu order, unknown types last, empty ones left out", () => {
  const chapters = bookChapters(recipes, MINE);
  assert.deepEqual(chapters.map((c) => c.title), ["Entrée", "Plat", "Dessert", OTHER_SECTION]);
});

test("recipes are sorted the French way (accents, numbers) and numbered in reading order", () => {
  const chapters = bookChapters(recipes, MINE);
  const flat = chapters.flatMap((c) => c.recipes.map(({ n, recipe }) => [n, recipe.nom]));
  assert.deepEqual(flat, [
    [1, "Soupe"],
    [2, "Gratin"], [3, "Recette 2"], [4, "Recette 10"],
    [5, "Clafoutis"], [6, "éclair"], [7, "Tarte aux pommes"],
    [8, "Smoothie"]]);
  assert.equal(recipeCount(chapters), 8);
});

test("the book chosen decides what goes in: mine, one person's, or all", () => {
  assert.equal(recipeCount(bookChapters(recipes, MINE)), 8);
  assert.deepEqual(bookChapters(recipes, "maman").flatMap((c) => c.recipes.map((x) => x.recipe.nom)), ["Pot-au-feu"]);
  assert.equal(recipeCount(bookChapters(recipes, ALL)), recipes.length);
  assert.deepEqual(bookChapters([], MINE), []);
});

test("the input list is not reordered", () => {
  const copy = recipes.slice();
  bookChapters(recipes, ALL);
  assert.deepEqual(recipes, copy);
});

test("default title and PDF file name", () => {
  assert.equal(defaultTitle("Maman"), "Les recettes de Maman");
  assert.equal(defaultTitle("  "), "Nos recettes");
  assert.equal(defaultTitle(""), "Nos recettes");
  assert.equal(pdfTitle('Les recettes: "Maman" / Papa'), "Les recettes Maman Papa");
  assert.equal(pdfTitle("  "), "Mes recettes");
});

test("printed date in French", () => {
  assert.match(printedOn(new Date(2026, 10, 29)), /^Imprimé le 29 novembre 2026$/);
});
