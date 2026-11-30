// Pure helpers for the "Charge" (server load) view: no DOM, tested with node --test.
import { compact } from "./chartmath.js";

export const POLL_MS = 5000;
export const STATUS_TONE = { normal: "ok", loaded: "warn", overloaded: "bad" };
export const STATUS_HELP = {
  normal: "Tout va bien : le serveur répond sans effort.",
  loaded: "Le serveur travaille beaucoup : surveillez-le, ça peut ralentir pour tout le monde.",
  overloaded: "Le serveur n'arrive plus à suivre : les réponses sont lentes ou échouent.",
};

export const ms = (v) => (v == null ? "—" : v >= 1000 ? `${(v / 1000).toFixed(1).replace(".", ",")} s` : `${Math.round(v)} ms`);
export const percent = (ratio, digits = 0) => (ratio == null ? "—" : `${(ratio * 100).toFixed(digits).replace(".", ",")} %`);

const FORMATS = {
  load_per_cpu: (v) => String(v).replace(".", ","),
  p95_ms: ms,
  error_5xx_rate: (v) => percent(v),
  avg_inflight: (v) => String(v).replace(".", ","),
  rate_limited: (v) => String(v),
  memory_free_ratio: (v) => percent(v),
  disk_free_ratio: (v) => percent(v),
};

/** Rows for the thresholds table: [{ signal, label, loaded: "≥ 0,8", overloaded: "≥ 1,5" }]. */
export function thresholdRows(thresholds) {
  return Object.entries(thresholds).map(([signal, rule]) => {
    const f = FORMATS[signal] || String;
    const sign = rule.low ? "<" : "≥";
    return { signal, label: rule.label, loaded: `${sign} ${f(rule.loaded)}`, overloaded: `${sign} ${f(rule.overloaded)}` };
  });
}

/** Level of one signal's current value (same rule as the server, to color the live figures). */
export function levelOf(value, rule) {
  if (value == null || !rule) return "normal";
  if (rule.low) return value < rule.overloaded ? "overloaded" : value < rule.loaded ? "loaded" : "normal";
  return value >= rule.overloaded ? "overloaded" : value >= rule.loaded ? "loaded" : "normal";
}

/** One metric of the minute series as numbers (null stays null: no request that minute). */
export const seriesOf = (series, key) => series.map((s) => s[key]);

/** "Il y a 23 min" label of series index i, for sparkline tooltips: "14:32 : 12 requêtes". */
export function minuteLabel(point) {
  const t = String(point?.t || "");
  return t.length >= 16 ? t.slice(11, 16) : "?";
}

/** Text for a sparkline's tooltip and screen reader label. */
export function sparkLabel(name, series, key, format = compact) {
  const values = series.map((s) => s[key]).filter((v) => v != null);
  if (!values.length) return `${name} : pas de données sur l'heure écoulée`;
  const last = series[series.length - 1][key];
  return `${name} sur la dernière heure : maximum ${format(Math.max(...values))}, dernière minute ${last == null ? "sans requête" : format(last)}`;
}

/** Whole-window totals of the minute series. */
export function totals(series) {
  const sum = (k) => series.reduce((a, s) => a + (s[k] || 0), 0);
  return { requests: sum("requests"), errors_4xx: sum("errors_4xx"), errors_5xx: sum("errors_5xx"), rate_limited: sum("rate_limited") };
}
