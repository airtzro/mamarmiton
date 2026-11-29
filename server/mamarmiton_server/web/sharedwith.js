/**
 * "Partagée avec …" under a recipe I own: everyone who can see it, from a share of just this
 * recipe or of my whole book (GET /shares). Pure, so the tests can run it without a page.
 */

const nameOf = (s) => s.display_name || s.username;

/** The people who can see this recipe, once each: shared one by one first, then through the book. */
export function sharedPeople(shares, recipeId) {
  if (!shares) return [];
  const seen = new Set();
  const out = [];
  const single = (shares.recipes_shared || []).filter((s) => s.recipe_id === recipeId);
  for (const s of [...single, ...(shares.book_shared_with || [])]) {
    if (seen.has(s.username)) continue;
    seen.add(s.username);
    out.push(s);
  }
  return out;
}

/** "Partagée avec A", "… A et B", "… A, B et C", then "… A, B et 3 autres personnes"; "" for nobody. */
export function sharedWithText(people) {
  const names = people.map(nameOf);
  if (!names.length) return "";
  if (names.length === 1) return `Partagée avec ${names[0]}`;
  if (names.length <= 3) return `Partagée avec ${names.slice(0, -1).join(", ")} et ${names.at(-1)}`;
  const rest = names.length - 2;
  return `Partagée avec ${names.slice(0, 2).join(", ")} et ${rest} autres personnes`;
}

/** Every name, for the tooltip when the line is cut short. */
export const sharedWithAll = (people) => people.map(nameOf).join(", ");
