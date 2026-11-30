// "Mon espace" in Mon compte: how much of their room a person has used (recipes, photos, AI imports).
// Pure logic: the account dialog draws the bars from these lines.

const n = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : null);

/** A size in bytes, the French way: "350 Ko", "1,2 Mo", "2 Go". */
export function bytesText(value) {
  const v0 = n(value) || 0;
  if (v0 < 1024) return `${v0} o`;
  const units = ["Ko", "Mo", "Go", "To"];
  let v = v0 / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const rounded = v >= 100 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(1).replace(".", ",");
  return `${rounded} ${units[i]}`;
}

/** A level for the bar: "ok", "high" (90 % or more) or "full". */
export function level(used, limit) {
  if (!limit) return "ok";
  if (used >= limit) return "full";
  return used / limit >= 0.9 ? "high" : "ok";
}

/**
 * The lines to show, from /me: [{key, label, text, used, limit, level, note}].
 * A line whose numbers are missing (older server) is left out.
 */
export function spaceLines(me) {
  if (!me) return [];
  const lines = [];
  const recipes = n(me.recipes_used);
  const recipeLimit = n(me.recipes_limit);
  if (recipes !== null && recipeLimit) {
    lines.push({ key: "recipes", label: "Recettes", used: recipes, limit: recipeLimit,
      text: `${recipes} sur ${recipeLimit}`, level: level(recipes, recipeLimit),
      note: recipes >= recipeLimit ? "Votre livre est plein : vous ne pouvez plus ajouter de recette." : "" });
  }
  const stored = n(me.storage_used);
  const storeLimit = n(me.storage_limit);
  if (stored !== null && storeLimit) {
    lines.push({ key: "storage", label: "Photos", used: stored, limit: storeLimit,
      text: `${bytesText(stored)} sur ${bytesText(storeLimit)}`, level: level(stored, storeLimit),
      note: level(stored, storeLimit) === "ok" ? "" : "Presque plus de place pour les photos : supprimez-en ou demandez plus de place." });
  }
  const aiAllowance = n(me.ai_allowance);
  const aiUsed = n(me.ai_used);
  if (aiAllowance && aiUsed !== null) {
    const used = Math.min(aiUsed, aiAllowance);
    lines.push({ key: "ai", label: "Imports IA ce mois-ci", used, limit: aiAllowance,
      text: `${used} sur ${aiAllowance}`, level: level(used, aiAllowance),
      note: used >= aiAllowance ? "Les imports restent possibles en lecture simple jusqu'au mois prochain." : "" });
  } else if (aiAllowance === 0) {
    lines.push({ key: "ai", label: "Imports IA", used: 0, limit: 0, text: "non inclus dans votre formule", level: "ok",
      note: "Les imports se font en lecture simple." });
  }
  return lines;
}

/** The sentence under the bars: who to ask for more room. */
export const MORE_ROOM = "Besoin de plus de place ? Demandez à la personne qui s'occupe de Mamarmiton.";
