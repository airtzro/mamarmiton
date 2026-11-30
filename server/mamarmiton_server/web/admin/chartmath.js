// Pure helpers for the admin charts (no DOM, no globals: tested with node --test).
// Dates are "YYYY-MM-DD" strings handled in UTC, like the server's day columns.

const MS_DAY = 86400000;
const utc = (iso) => new Date(`${iso}T00:00:00Z`);
const iso = (date) => date.toISOString().slice(0, 10);

export const addDays = (day, n) => iso(new Date(utc(day).getTime() + n * MS_DAY));
export const dayList = (start, n) => Array.from({ length: n }, (_, i) => addDays(start, i));

/** Monday of the week that holds `day`. */
export function weekStart(day) {
  const dow = (utc(day).getUTCDay() + 6) % 7; // Monday = 0
  return addDays(day, -dow);
}

const MONTHS = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
/** "2026-11-27" -> "27/11" ; with year -> "27/11/2026" */
export function frDay(day, withYear = false) {
  const [y, m, d] = day.split("-");
  return withYear ? `${d}/${m}/${y}` : `${d}/${m}`;
}
/** "2026-11" -> "nov. 2026" */
export function frMonth(month) {
  const [y, m] = month.split("-");
  return `${MONTHS[Number(m) - 1] || m} ${y}`;
}

/** Bars per day up to this many, then per week. */
export const MAX_DAILY_BARS = 92;
export const chooseBin = (n) => (n <= MAX_DAILY_BARS ? "day" : "week");

/**
 * Group per-day values. `how`: "sum" (counts per period), "last" (a level, like a running total) or "max".
 * Returns [{ from, to, label, title, values: [...] }] in the same order, one entry per period;
 * `values` has one number per input series.
 */
export function binDays(start, seriesList, bin = "day", how = "sum") {
  const n = seriesList[0]?.length ?? 0;
  const days = dayList(start, n);
  if (bin === "day") {
    return days.map((day, i) => ({ from: day, to: day, label: frDay(day), title: frDay(day, true), values: seriesList.map((s) => s[i] ?? 0) }));
  }
  const groups = new Map();
  days.forEach((day, i) => {
    const key = weekStart(day);
    if (!groups.has(key)) groups.set(key, { from: day, to: day, values: seriesList.map(() => 0) });
    const g = groups.get(key);
    g.to = day;
    seriesList.forEach((s, k) => {
      const v = s[i] ?? 0;
      g.values[k] = how === "last" ? v : how === "max" ? Math.max(g.values[k], v) : g.values[k] + v;
    });
  });
  return [...groups.values()].map((g) => ({ ...g, label: frDay(g.from),
    title: g.from === g.to ? frDay(g.from, true) : `${frDay(g.from)} → ${frDay(g.to, true)}` }));
}

/** Running total, starting from `base`. */
export function cumulative(values, base = 0) {
  let sum = base;
  return values.map((v) => (sum += v));
}

/** A tidy axis: ticks 0..max with a 1/2/5 step, at most about `count` intervals (whole numbers unless integer: false). */
export function niceTicks(rawMax, count = 4, { integer = true } = {}) {
  const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 1;
  const rough = max / count;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const found = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= rough) ?? 10 * pow;
  const step = integer ? Math.max(1, found) : found; // counts never get a 0,25 tick
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top + step / 1e9; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { ticks, max: top, step };
}

/** Indices of the x labels to print so they do not collide: first, last-ish, evenly spaced. */
export function labelIndices(n, maxLabels) {
  if (n <= 0) return [];
  if (n <= maxLabels) return Array.from({ length: n }, (_, i) => i);
  const step = Math.ceil(n / maxLabels);
  const out = [];
  for (let i = 0; i < n; i += step) out.push(i);
  return out;
}

/** Stack several series: for each slot, [{ y0, y1 }] per series, plus the slot total. */
export function stack(slots) {
  return slots.map((values) => {
    let acc = 0;
    const parts = values.map((v) => { const part = { y0: acc, y1: acc + v }; acc += v; return part; });
    return { parts, total: acc };
  });
}

/** SVG path "M x y L x y …" for points [[x, y], …] (numbers rounded to 0.1). */
export function linePath(points) {
  return points.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
}

/** Same line closed down to `baseline` to fill the area under it. */
export function areaPath(points, baseline) {
  if (!points.length) return "";
  const first = points[0];
  const last = points[points.length - 1];
  return `${linePath(points)} L${last[0].toFixed(1)} ${baseline.toFixed(1)} L${first[0].toFixed(1)} ${baseline.toFixed(1)} Z`;
}

/** Points for a sparkline of `values` in a w×h box (null = gap, drawn as 0). Max never below `floor`. */
export function sparkPoints(values, w, h, { floor = 1, pad = 2 } = {}) {
  const max = Math.max(floor, ...values.map((v) => v ?? 0));
  const step = values.length > 1 ? (w - pad * 2) / (values.length - 1) : 0;
  return values.map((v, i) => [pad + i * step, h - pad - ((v ?? 0) / max) * (h - pad * 2)]);
}

/** Compact number for axes: 1 200 -> "1,2 k". */
export function compact(n) {
  const v = Math.abs(n);
  if (v >= 1e6) return `${(n / 1e6).toFixed(1).replace(".", ",").replace(/,0$/, "")} M`;
  if (v >= 1e3) return `${(n / 1e3).toFixed(1).replace(".", ",").replace(/,0$/, "")} k`;
  return String(Math.round(n * 10) / 10).replace(".", ",");
}

const sum = (a) => a.reduce((x, y) => x + y, 0);

/**
 * The API's answer -> what each chart needs. Pure: the view only draws it.
 * Every chart is { id, title, kind, ... } with its data already binned.
 */
export function shapeStats(raw, bin = chooseBin(raw.days)) {
  const perWord = bin === "week" ? "par semaine" : "par jour";
  const slots = (lists, how = "sum") => binDays(raw.start, lists, bin, how);
  const kindsActive = ["desktop", "web", "other"].filter((k) => sum(raw.active_devices[k] || []) > 0);
  const KIND = { desktop: "Ordinateur", web: "Navigateur / téléphone", other: "Autre" };
  const IMPORT = { pdf_import: "PDF / photo", url_import: "Site web" };

  const accountsTotal = cumulative(raw.accounts.daily, raw.accounts.before);
  const recipesTotal = cumulative(raw.recipes.daily, raw.recipes.before);
  const aiMonths = raw.ai.months;
  const tiersTotal = raw.tiers.base + raw.tiers.plus;
  const dur = raw.cooks.duration;

  return {
    bin,
    tiles: [
      { label: "Comptes", value: tiersTotal, sub: `+${sum(raw.accounts.daily)} sur la période` },
      { label: "Recettes", value: raw.recipes.total, sub: `+${sum(raw.recipes.daily)} créées sur la période` },
      { label: "Recettes cuisinées", value: raw.cooks.recipes_cooked, sub: `${raw.cooks.total} cuissons en tout` },
      { label: "Durée moyenne d'une cuisson", value: dur.average_s == null ? "?" : `${Math.round(dur.average_s / 60)} min`,
        sub: dur.known ? `mesurée sur ${dur.known} cuisson${dur.known > 1 ? "s" : ""}${dur.unknown ? `, ${dur.unknown} sans durée` : ""}` : "aucune durée mesurée" },
    ],
    charts: [
      { id: "accounts", title: "Comptes au fil du temps", kind: "line", yLabel: "comptes", xLabel: "date",
        slots: slots([accountsTotal], "last"), series: [{ name: "Comptes (total)", tone: 1 }],
        note: `${sum(raw.accounts.daily)} nouveau${sum(raw.accounts.daily) > 1 ? "x" : ""} compte${sum(raw.accounts.daily) > 1 ? "s" : ""} sur la période.` },
      { id: "recipes", title: `Recettes créées ${perWord}`, kind: "bars", yLabel: "recettes", xLabel: "date de création",
        slots: slots([raw.recipes.daily]), series: [{ name: "Créées", tone: 1 }],
        note: "Date indiquée par la recette elle-même (importée ou créée) ; les recettes supprimées ne comptent pas." },
      { id: "recipes-total", title: "Recettes dans les carnets", kind: "line", yLabel: "recettes", xLabel: "date",
        slots: slots([recipesTotal], "last"), series: [{ name: "Recettes (total)", tone: 2 }] },
      { id: "cooks", title: `Cuissons ${perWord}`, kind: "bars", yLabel: "cuissons", xLabel: "date",
        slots: slots([raw.cooks.daily]), series: [{ name: "Cuissons terminées (mode cuisine)", tone: 3 }] },
      { id: "cooks-people", title: `Cuisiniers actifs ${perWord}`, kind: "bars", yLabel: "personnes", xLabel: "date",
        slots: slots([raw.cooks.people_daily], "max"), series: [{ name: "Personnes ayant cuisiné", tone: 4 }],
        note: bin === "week" ? "Par semaine : la valeur du jour le plus actif de la semaine." : null },
      { id: "devices", title: `Appareils actifs ${perWord}`, kind: "bars", stacked: true, yLabel: "appareils", xLabel: "date",
        slots: slots(kindsActive.map((k) => raw.active_devices[k])), series: kindsActive.map((k, i) => ({ name: KIND[k], tone: i + 1 })),
        note: "Compteurs anonymes envoyés par les applications (un appareil compte une fois par jour)." },
      { id: "imports", title: `Imports de recettes ${perWord}`, kind: "bars", stacked: true, yLabel: "imports", xLabel: "date",
        slots: slots(Object.keys(IMPORT).map((e) => raw.imports[e] || [])), series: Object.values(IMPORT).map((name, i) => ({ name, tone: i + 1 })),
        note: "Imports lancés depuis l'application (compteurs anonymes)." },
      { id: "photos", title: `Photos ajoutées ${perWord}`, kind: "bars", yLabel: "photos", xLabel: "date",
        slots: slots([raw.photos.daily]), series: [{ name: "Photos", tone: 5 }] },
      { id: "ai", title: "Crédits IA utilisés par mois", kind: "bars", yLabel: "imports par IA", xLabel: "mois",
        slots: aiMonths.map((m) => ({ from: m.month, to: m.month, label: frMonth(m.month).replace(/ \d{4}$/, ""), title: frMonth(m.month),
          values: [m.used], extra: `${m.people} personne${m.people > 1 ? "s" : ""}` })),
        series: [{ name: "Crédits utilisés", tone: 3 }], note: "12 derniers mois, quelle que soit la période choisie ci-dessus." },
      { id: "reports", title: `Messages reçus ${perWord}`, kind: "bars", yLabel: "messages", xLabel: "date",
        slots: slots([raw.reports.daily]), series: [{ name: "« Signaler un problème »", tone: 2 }] },
    ],
    bars: [
      { id: "tiers", title: "Formule Base ou Plus", unit: "comptes",
        rows: [{ label: "Base", value: raw.tiers.base, tone: 1 }, { label: "Plus", value: raw.tiers.plus, tone: 2 }] },
      { id: "last-activity", title: "Dernière activité des comptes", unit: "comptes",
        rows: raw.last_activity.buckets.map((b, i) => ({ label: b.label, value: b.count, tone: i === 0 ? 3 : i < 3 ? 1 : 4 })) },
      { id: "storage", title: "Photos par compte (les plus gros)", unit: "bytes",
        rows: raw.top_storage.map((r) => ({ label: r.name, value: r.photo_bytes, detail: `${r.photos} photo${r.photos > 1 ? "s" : ""}`, tone: 5 })) },
      { id: "recipes-by-account", title: "Recettes par compte (les plus fournis)", unit: "recettes",
        rows: raw.top_recipes.map((r) => ({ label: r.name, value: r.recipes, tone: 1 })) },
    ],
  };
}
