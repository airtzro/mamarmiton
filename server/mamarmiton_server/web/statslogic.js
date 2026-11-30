// "Mes statistiques": the pure part (no DOM). The server sends the last cooks as UTC instants;
// "today" and "this week" (Monday to Sunday) are cut here, in the device's own timezone.

/** One kitchen-mode session never counts for more than this (a tab left open overnight). */
export const MAX_COOK_SECONDS = 6 * 3600;

/** Seconds spent in kitchen mode, from two Date.now() values; a whole number within 0..6 h. */
export function elapsedSeconds(startMs, endMs) {
  const s = Math.round((endMs - startMs) / 1000);
  return Number.isFinite(s) ? Math.max(0, Math.min(s, MAX_COOK_SECONDS)) : 0;
}

/** "2 h 15 min", "45 min", "1 h", "moins d'une minute", "0 min" when there is nothing yet. */
export function formatDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "0 min";
  const minutes = Math.round(s / 60);
  if (minutes < 1) return "moins d'une minute";
  const h = Math.floor(minutes / 60), m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** Local midnight that starts the Monday of the week containing `date`. */
export function weekStart(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));  // getDay(): Sunday 0 -> 6 days back, Monday 1 -> 0
  return d;
}

/** Local midnight of `date`'s day. */
export const dayStart = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());

/**
 * Cut the cooks into today / this week, in local time. `cooks` is [{cooked_at, seconds}]; cooks
 * with no known time (seconds null) are counted in `unknown` but add nothing to the totals.
 */
export function bucketCooks(cooks, now = new Date()) {
  const dayFrom = dayStart(now).getTime();
  const weekFrom = weekStart(now).getTime();
  const out = { today: { seconds: 0, cooks: 0 }, week: { seconds: 0, cooks: 0 }, unknown: 0 };
  for (const cook of cooks || []) {
    const at = new Date(cook.cooked_at).getTime();
    if (!Number.isFinite(at) || at > now.getTime() + 60_000 || at < weekFrom) continue;  // a future clock is not "today"
    const seconds = Number.isFinite(cook.seconds) && cook.seconds > 0 ? cook.seconds : 0;
    if (cook.seconds == null) out.unknown += 1;
    out.week.seconds += seconds; out.week.cooks += 1;
    if (at >= dayFrom) { out.today.seconds += seconds; out.today.cooks += 1; }
  }
  return out;
}

/** "1 fois" (the French way: one is still "fois"), "3 fois". */
export const timesText = (n) => (n === 1 ? "1 fois" : `${n} fois`);

/** The honest note under the time figures; "" when every time was measured. */
export function accuracyNote({ estimated = 0, unknown = 0 } = {}) {
  const parts = [];
  if (estimated) parts.push(`${estimated} fois d'après le temps indiqué dans la recette`);
  if (unknown) parts.push(`${unknown} fois sans durée connue, non comptées`);
  if (!parts.length) return "";
  return `Le temps total est approximatif : ${parts.join(" et ")}. Les prochaines fois seront mesurées dans le mode cuisine.`;
}

/** The date of a recipe's last cook, "12/11/2026" (device timezone); "" when unreadable. */
export function shortDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? "" : d.toLocaleDateString("fr-FR");
}
