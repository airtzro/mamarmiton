// The printed recipe book (Plus plan): which recipes go in, in what order, and how they are numbered.
// Pure functions (no DOM, no state import) so they are tested with node --test.

import { DISH_TYPES } from "./search.js";
import { inBook } from "./books.js";

export const PLUS_TIER = "plus";
export const OTHER_SECTION = "Autres recettes";

/** Whether this account's plan includes the printed book. */
export const canPrintBook = (me) => !!me && me.tier === PLUS_TIER;

/** The title the cover starts with: "Les recettes de Maman" for one person's book, "Nos recettes" for all of them. */
export function defaultTitle(ownerName) {
  const name = String(ownerName || "").trim();
  return name ? `Les recettes de ${name}` : "Nos recettes";
}

/** French alphabetical order, ignoring case and accents ("Éclair" next to "Eclair"). */
const byName = (a, b) => String(a.nom || "").localeCompare(String(b.nom || ""), "fr", { sensitivity: "base", numeric: true });

/**
 * The book's chapters: one per dish type in the menu order (Entrée, Plat, …), then any other type,
 * each sorted by name. Empty chapters are left out. Every recipe gets a number (1, 2, …) in reading
 * order: the contents page points to it, since a web page cannot know which paper page it lands on.
 */
export function bookChapters(recipes, book = "") {
  const groups = new Map(DISH_TYPES.map((type) => [type, []]));
  const others = [];
  for (const r of recipes) {
    if (!inBook(r, book)) continue;
    (groups.has(r.type_plat) ? groups.get(r.type_plat) : others).push(r);
  }
  const chapters = [...groups.entries()].map(([title, list]) => ({ title, recipes: list }));
  chapters.push({ title: OTHER_SECTION, recipes: others });
  let n = 0;
  return chapters
    .filter((c) => c.recipes.length)
    .map((c) => ({ title: c.title, recipes: c.recipes.sort(byName).map((recipe) => ({ n: ++n, recipe })) }));
}

export const recipeCount = (chapters) => chapters.reduce((sum, c) => sum + c.recipes.length, 0);

/** "Imprimé le 29 novembre 2026", for the cover. */
export function printedOn(date = new Date()) {
  return `Imprimé le ${date.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}`;
}

/** The file name the browser suggests when "Enregistrer en PDF" is chosen (it takes the page title). */
export function pdfTitle(title) {
  const clean = String(title || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim();
  return clean || "Mes recettes";
}
