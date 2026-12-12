// "Faite 3 fois": how often I finished a recipe in kitchen mode. Counted with no extra step
// (pressing "Terminer" on the last step is the signal), shown quietly, and hideable per device.

const KEY = "mamarmiton.showcooks";

/** Flipping through the steps to read them is not cooking: under this, "Terminer" does not count. */
export const MIN_COOK_MS = 2 * 60 * 1000;

export const countsAsCooked = (elapsedMs) => elapsedMs >= MIN_COOK_MS;

export function showCooks() {
  try { return localStorage.getItem(KEY) !== "0"; } catch { return true; }
}

export function setShowCooks(on) {
  try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* private mode: back to shown next time */ }
}

const ordinal = (n) => (n === 1 ? "1re" : `${n}e`);

/** The toast after "Terminer": "Bon appétit ! C'était la 3e fois." (just "Bon appétit !" when hidden or unknown). */
export function finishMessage(count, shown = true) {
  if (!shown || !count) return "Bon appétit !";
  return count === 1 ? "Bon appétit ! Première fois pour cette recette." : `Bon appétit ! C'était la ${ordinal(count)} fois.`;
}

const DAY = 24 * 60 * 60 * 1000;

/** "Dernière fois : il y a 3 semaines" from the last cook date (ISO). "" when never cooked or unreadable. */
export function lastCookedText(last, now = new Date()) {
  const d = last ? new Date(last) : null;
  if (!d || isNaN(d)) return "";
  const days = Math.floor((now - d) / DAY);
  let ago;
  if (days < 1) ago = "aujourd'hui";
  else if (days < 2) ago = "hier";
  else if (days < 7) ago = `il y a ${days} jours`;
  else if (days < 30) ago = Math.floor(days / 7) === 1 ? "il y a une semaine" : `il y a ${Math.floor(days / 7)} semaines`;
  else if (days < 365) ago = Math.floor(days / 30) === 1 ? "il y a un mois" : `il y a ${Math.floor(days / 30)} mois`;
  else ago = Math.floor(days / 365) === 1 ? "il y a plus d'un an" : `il y a plus de ${Math.floor(days / 365)} ans`;
  return `Dernière fois : ${ago}`;
}

/** Under the recipe title: "Faite 3 fois · la dernière le 12/11/2026". "" when never cooked. */
export function cookLine(count, last) {
  if (!count) return "";
  const d = last ? new Date(last) : null;
  const when = d && !isNaN(d) ? d.toLocaleDateString("fr-FR") : "";
  if (count === 1) return when ? `Faite une fois, le ${when}` : "Faite une fois";
  return when ? `Faite ${count} fois · la dernière le ${when}` : `Faite ${count} fois`;
}
