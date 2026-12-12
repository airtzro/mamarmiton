// What this device remembers per person, without the server: the recipes opened lately
// ("Récemment consultées") and the servings chosen for each recipe (the cake is always for 8).
// Pure functions over a Storage, so they are tested with node --test.

const RECENT_KEY = "mamarmiton.recent.";
const SERVINGS_KEY = "mamarmiton.servings.";
export const MAX_RECENT = 12;

function read(storage, key, fallback) {
  try {
    const value = JSON.parse(storage.getItem(key));
    return value && typeof value === "object" ? value : fallback;
  } catch { return fallback; }
}

function write(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* private mode or full: it is only a nicety */ }
}

/** The ids of the recipes `username` opened on this device, the latest first. */
export function recentlyViewed(storage, username) {
  const ids = read(storage, RECENT_KEY + username, []);
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

/** Puts `id` first in the list of recently opened recipes. */
export function rememberViewed(storage, username, id) {
  const ids = [id, ...recentlyViewed(storage, username).filter((x) => x !== id)].slice(0, MAX_RECENT);
  write(storage, RECENT_KEY + username, ids);
}

/** The servings last chosen for recipe `id` on this device, or null. */
export function savedServings(storage, username, id) {
  const n = read(storage, SERVINGS_KEY + username, {})[id];
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Remembers `servings` for recipe `id`; back to the recipe's own number (`stored`) forgets it. */
export function rememberServings(storage, username, id, servings, stored) {
  const all = read(storage, SERVINGS_KEY + username, {});
  if (servings === stored) delete all[id];
  else all[id] = servings;
  write(storage, SERVINGS_KEY + username, all);
}
