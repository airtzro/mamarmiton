// First ported from the old desktop app's search.py: accent-insensitive search on name + ingredients.

export const DISH_TYPES = ["Entrée", "Plat", "Accompagnement", "Dessert", "Boulangerie"];
export const COOKING_TYPES = ["Four", "Poêle", "Casserole", "Vapeur", "Micro-ondes", "Sans cuisson"];
export const SORTS = ["Favoris d'abord", "Nom (A → Z)", "Plus rapides", "Plus récentes", "Plus cuisinées"];
export const MOST_COOKED = "Plus cuisinées";

export function fold(text) {
  return String(text ?? "").normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase().trim();
}

export function totalTime(recipe) {
  return (recipe.temps || 0) + (recipe.temps_cuisson || 0);
}

/** "1 h 05" / "45 min" (same as models.format_minutes). */
export function formatMinutes(minutes) {
  minutes = Math.max(0, Math.trunc(minutes || 0));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${String(rest).padStart(2, "0")}`;
}

export const MAX_TAGS = 20, MAX_TAG_LEN = 30;

/** Same rules as models.normalize_tags: trimmed, single spaces, no duplicates (case/accents), bounded. */
export function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item.split(/\s+/).filter(Boolean).join(" ").slice(0, MAX_TAG_LEN).trim();
    const key = fold(tag);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Every tag of the book with its recipe count: most used first, then A to Z. */
export function tagCounts(recipes) {
  const counts = new Map();
  for (const r of recipes) {
    for (const tag of r.tags || []) {
      const key = fold(tag);
      const known = counts.get(key);
      if (known) known.n += 1; else counts.set(key, { tag, n: 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.n - a.n || (fold(a.tag) < fold(b.tag) ? -1 : 1));
}

export const QUICK_MINUTES = 30;

/** How many typos a query word may have: none under 4 letters, one up to 7, two from 8. */
const allowedTypos = (word) => (word.length >= 8 ? 2 : word.length >= 4 ? 1 : 0);

/** Is the edit distance between a and b at most `max`? (insert, delete, replace, or swap two letters) */
function within(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let before = null;
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2] + 1);
      next.push(d);
    }
    before = row;
    row = next;
  }
  return row[b.length] <= max;
}

const nameWords = (recipe) => [fold(recipe.nom), ...recipe.ingredients.map((i) => fold(i.nom))].join(" ").split(/\s+/).filter(Boolean);

/**
 * How well a recipe answers the typed words: 0 when each one is written exactly (or starts a word),
 * 1 when some only match a title or ingredient word with a typo, null when one matches nothing.
 */
export function textMatch(recipe, text) {
  const words = fold(text).split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const haystack = [fold(recipe.nom), ...recipe.ingredients.map((i) => fold(i.nom)), ...(recipe.tags || []).map(fold), fold(recipe.source || "")].join(" ");
  let known = null;
  let tier = 0;
  for (const w of words) {
    if (haystack.includes(w)) continue;
    const typos = allowedTypos(w);
    if (!typos) return null;
    known ||= nameWords(recipe);
    if (!known.some((v) => within(w, v, typos))) return null;
    tier = 1;
  }
  return tier;
}

/**
 * filters: {text, category, tags, quick, cooking}; category is "" (all), "favoris", "partagees" or a dish type;
 * quick keeps the recipes ready in QUICK_MINUTES or less, cooking one `type_cuisson`.
 */
export function matches(recipe, filters) {
  const cat = filters.category || "";
  if (cat === "favoris" && !recipe.favori) return false;
  if (cat === "partagees" && recipe.access === "owner") return false;
  if (DISH_TYPES.includes(cat) && recipe.type_plat !== cat) return false;
  if (filters.quick && !(totalTime(recipe) > 0 && totalTime(recipe) <= QUICK_MINUTES)) return false;
  if (filters.cooking && recipe.type_cuisson !== filters.cooking) return false;
  if (filters.tags?.length) {
    const have = new Set((recipe.tags || []).map(fold));
    if (!filters.tags.every((t) => have.has(fold(t)))) return false;
  }
  return textMatch(recipe, filters.text) !== null;
}

const byName = (a, b) => {
  const x = fold(a.nom), y = fold(b.nom);
  return x < y ? -1 : x > y ? 1 : 0;
};

export function sortRecipes(recipes, how = SORTS[0]) {
  const list = [...recipes].sort(byName);  // stable: ties keep the name order
  if (how === "Nom (A → Z)") return list;
  if (how === "Plus rapides") return list.sort((a, b) => totalTime(a) - totalTime(b));
  if (how === "Plus récentes") return list.sort((a, b) => (a.cree_le < b.cree_le ? 1 : a.cree_le > b.cree_le ? -1 : 0));
  // the ones I make most (kitchen mode "Terminer"); a tie goes to the one made last, then the name
  if (how === MOST_COOKED) {
    return list.sort((a, b) => (b.cooked || 0) - (a.cooked || 0)
      || ((a.cooked_last || "") < (b.cooked_last || "") ? 1 : (a.cooked_last || "") > (b.cooked_last || "") ? -1 : 0));
  }
  return list.sort((a, b) => Number(!!b.favori) - Number(!!a.favori));
}

/** The recipes that match, in the chosen order; with a typed text, exact matches come before typo matches. */
export function search(recipes, filters, how = SORTS[0]) {
  const found = sortRecipes(recipes.filter((r) => matches(r, filters)), how);
  if (!fold(filters.text)) return found;
  const tier = new Map(found.map((r) => [r, textMatch(r, filters.text)]));
  return found.sort((a, b) => tier.get(a) - tier.get(b));  // stable: the chosen order stays within each group
}
