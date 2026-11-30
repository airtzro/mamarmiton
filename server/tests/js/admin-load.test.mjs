import test from "node:test";
import assert from "node:assert/strict";
import { POLL_MS, levelOf, minuteLabel, ms, percent, seriesOf, sparkLabel, thresholdRows, totals }
  from "../../mamarmiton_server/web/admin/loadlogic.js";

const THRESHOLDS = {
  load_per_cpu: { loaded: 0.8, overloaded: 1.5, label: "Charge" },
  p95_ms: { loaded: 1000, overloaded: 3000, label: "Latence" },
  memory_free_ratio: { loaded: 0.15, overloaded: 0.05, label: "Mémoire", low: true },
};

test("formatters", () => {
  assert.equal(ms(null), "—");
  assert.equal(ms(25), "25 ms");
  assert.equal(ms(1500), "1,5 s");
  assert.equal(percent(0.1234), "12 %");
  assert.equal(percent(0.0123, 1), "1,2 %");
  assert.equal(percent(null), "—");
});

test("thresholdRows says which side of the limit is bad", () => {
  const rows = thresholdRows(THRESHOLDS);
  assert.deepEqual(rows[0], { signal: "load_per_cpu", label: "Charge", loaded: "≥ 0,8", overloaded: "≥ 1,5" });
  assert.equal(rows[1].loaded, "≥ 1,0 s");
  assert.deepEqual([rows[2].loaded, rows[2].overloaded], ["< 15 %", "< 5 %"]);
});

test("levelOf follows the same rule as the server", () => {
  assert.equal(levelOf(0.5, THRESHOLDS.load_per_cpu), "normal");
  assert.equal(levelOf(0.8, THRESHOLDS.load_per_cpu), "loaded");
  assert.equal(levelOf(1.5, THRESHOLDS.load_per_cpu), "overloaded");
  assert.equal(levelOf(0.2, THRESHOLDS.memory_free_ratio), "normal");
  assert.equal(levelOf(0.1, THRESHOLDS.memory_free_ratio), "loaded");
  assert.equal(levelOf(0.01, THRESHOLDS.memory_free_ratio), "overloaded");
  assert.equal(levelOf(null, THRESHOLDS.p95_ms), "normal");
});

const series = [
  { t: "2026-11-30T12:56+00:00", requests: 0, p95_ms: null },
  { t: "2026-11-30T12:57+00:00", requests: 12, p95_ms: 250 },
  { t: "2026-11-30T12:58+00:00", requests: 3, p95_ms: null, errors_4xx: 1, errors_5xx: 2, rate_limited: 1 },
];

test("series helpers", () => {
  assert.deepEqual(seriesOf(series, "p95_ms"), [null, 250, null]);
  assert.equal(minuteLabel(series[1]), "12:57");
  assert.equal(minuteLabel({}), "?");
  assert.deepEqual(totals(series), { requests: 15, errors_4xx: 1, errors_5xx: 2, rate_limited: 1 });
});

test("sparkLabel handles empty and busy hours", () => {
  assert.match(sparkLabel("Latence", series, "p95_ms", ms), /maximum 250 ms, dernière minute sans requête/);
  assert.match(sparkLabel("Requêtes", series, "requests"), /maximum 12, dernière minute 3/);
  assert.match(sparkLabel("Latence", [{ p95_ms: null }], "p95_ms", ms), /pas de données/);
});

test("polling is every few seconds", () => {
  assert.ok(POLL_MS >= 2000 && POLL_MS <= 15000);
});
