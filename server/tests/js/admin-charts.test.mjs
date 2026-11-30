import test from "node:test";
import assert from "node:assert/strict";
import { addDays, binDays, chooseBin, cumulative, dayList, frDay, frMonth, labelIndices, linePath, niceTicks, shapeStats,
  sparkPoints, stack, weekStart, compact, areaPath } from "../../mamarmiton_server/web/admin/chartmath.js";

test("days and weeks (UTC, Monday first)", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.deepEqual(dayList("2026-12-30", 3), ["2026-12-30", "2026-12-31", "2027-01-01"]);
  assert.equal(weekStart("2026-11-30"), "2026-11-30"); // a Monday
  assert.equal(weekStart("2026-12-06"), "2026-11-30"); // the Sunday after
  assert.equal(frDay("2026-11-27"), "27/11");
  assert.equal(frDay("2026-11-27", true), "27/11/2026");
  assert.equal(frMonth("2026-08"), "août 2026");
});

test("chooseBin: days up to a quarter, then weeks", () => {
  assert.equal(chooseBin(30), "day");
  assert.equal(chooseBin(92), "day");
  assert.equal(chooseBin(180), "week");
});

test("binDays by day keeps every value and labels", () => {
  const slots = binDays("2026-11-28", [[1, 2, 3]], "day");
  assert.deepEqual(slots.map((s) => s.values), [[1], [2], [3]]);
  assert.equal(slots[0].label, "28/11");
  assert.equal(slots[2].title, "30/11/2026");
});

test("binDays by week sums, takes the last level or the max", () => {
  // Sat 28, Sun 29 (week of 23/11), then Mon 30 .. Wed 02 (week of 30/11)
  const input = [[1, 2, 3, 4, 5]];
  const sum = binDays("2026-11-28", input, "week");
  assert.deepEqual(sum.map((s) => s.values[0]), [3, 12]);
  assert.deepEqual(sum.map((s) => s.from), ["2026-11-28", "2026-11-30"]);
  assert.match(sum[1].title, /30\/11 → 02\/12\/2026/);
  assert.deepEqual(binDays("2026-11-28", input, "week", "last").map((s) => s.values[0]), [2, 5]);
  assert.deepEqual(binDays("2026-11-28", input, "week", "max").map((s) => s.values[0]), [2, 5]);
  const two = binDays("2026-11-28", [[1, 1, 1, 1, 1], [0, 0, 5, 0, 0]], "week");
  assert.deepEqual(two.map((s) => s.values), [[2, 0], [3, 5]]);
});

test("binDays on no data", () => {
  assert.deepEqual(binDays("2026-11-28", [[]], "day"), []);
});

test("cumulative", () => {
  assert.deepEqual(cumulative([1, 0, 2], 10), [11, 11, 13]);
  assert.deepEqual(cumulative([]), []);
});

test("niceTicks gives round steps that cover the max", () => {
  assert.deepEqual(niceTicks(0).ticks, [0, 1]);
  assert.deepEqual(niceTicks(7, 4).ticks, [0, 2, 4, 6, 8]);
  assert.deepEqual(niceTicks(100, 4).ticks, [0, 25, 50, 75, 100]);
  const big = niceTicks(1234, 4);
  assert.ok(big.max >= 1234 && big.ticks.length <= 7);
  assert.deepEqual(niceTicks(0.5, 2, { integer: false }).ticks, [0, 0.25, 0.5]);
  assert.deepEqual(niceTicks(3).ticks, [0, 1, 2, 3]);
  assert.equal(niceTicks(NaN).max, 1);
});

test("labelIndices never prints more than asked, always starts at 0", () => {
  assert.deepEqual(labelIndices(3, 5), [0, 1, 2]);
  const idx = labelIndices(90, 8);
  assert.equal(idx[0], 0);
  assert.ok(idx.length <= 8);
  assert.deepEqual(labelIndices(0, 4), []);
});

test("stack", () => {
  const rows = stack([[1, 2], [0, 0], [3, 1]]);
  assert.deepEqual(rows[0], { parts: [{ y0: 0, y1: 1 }, { y0: 1, y1: 3 }], total: 3 });
  assert.equal(rows[1].total, 0);
  assert.equal(rows[2].parts[1].y1, 4);
});

test("paths", () => {
  assert.equal(linePath([[0, 10], [5.55, 2]]), "M0.0 10.0 L5.5 2.0".replace("5.5", (5.55).toFixed(1)));
  assert.equal(areaPath([], 10), "");
  assert.match(areaPath([[0, 5], [10, 1]], 20), /^M0\.0 5\.0 L10\.0 1\.0 L10\.0 20\.0 L0\.0 20\.0 Z$/);
});

test("sparkPoints stay inside the box and treat null as 0", () => {
  const pts = sparkPoints([0, 5, null, 10], 100, 20);
  assert.equal(pts.length, 4);
  for (const [x, y] of pts) { assert.ok(x >= 0 && x <= 100); assert.ok(y >= 0 && y <= 20); }
  assert.equal(pts[3][1] < pts[1][1], true);   // higher value, higher on the screen
  assert.equal(pts[2][1], pts[0][1]);          // null drawn like 0
  const flat = sparkPoints([0, 0], 100, 20);
  assert.equal(flat[0][1], 18);                // all zeros sit on the baseline
  assert.deepEqual(sparkPoints([], 100, 20), []);
});

test("compact", () => {
  assert.equal(compact(0), "0");
  assert.equal(compact(7.5), "7,5");
  assert.equal(compact(1200), "1,2 k");
  assert.equal(compact(3000), "3 k");
  assert.equal(compact(2_500_000), "2,5 M");
});

function raw(days = 4) {
  const z = Array(days).fill(0);
  return {
    start: "2026-11-27", end: addDays("2026-11-27", days - 1), days,
    accounts: { daily: [1, 0, 0, 2].slice(0, days).concat(z).slice(0, days), before: 3 },
    recipes: { daily: [2, 0, 1, 0].slice(0, days).concat(z).slice(0, days), before: 10, edited_daily: z, total: 13 },
    cooks: { daily: [0, 1, 1, 0].slice(0, days).concat(z).slice(0, days), people_daily: [0, 1, 1, 0].slice(0, days).concat(z).slice(0, days), total: 2, recipes_cooked: 2,
      duration: { known: 1, unknown: 1, average_s: 1800 } },
    photos: { daily: z }, reports: { daily: z }, invites: { daily: z, state: { used: 1, open: 0, expired: 0 } },
    active_devices: { desktop: z, web: [1, 1, 0, 0].slice(0, days).concat(z).slice(0, days), other: z },
    imports: { pdf_import: z, url_import: [0, 1, 0, 0].slice(0, days).concat(z).slice(0, days) },
    ai: { months: [{ month: "2026-10", used: 0, people: 0 }, { month: "2026-11", used: 4, people: 2 }] },
    tiers: { base: 3, plus: 1 },
    last_activity: { buckets: [{ key: "today", label: "Aujourd'hui", count: 2 }, { key: "never", label: "Jamais connecté", count: 1 }] },
    top_storage: [{ name: "Maman", photo_bytes: 2048, photos: 2, recipes: 5 }],
    top_recipes: [{ name: "Maman", recipes: 5 }],
  };
}

test("shapeStats: running totals start from the count before the period", () => {
  const m = shapeStats(raw());
  const accounts = m.charts.find((c) => c.id === "accounts");
  assert.deepEqual(accounts.slots.map((s) => s.values[0]), [4, 4, 4, 6]);
  const recipes = m.charts.find((c) => c.id === "recipes-total");
  assert.deepEqual(recipes.slots.map((s) => s.values[0]), [12, 12, 13, 13]);
});

test("shapeStats: only the device kinds that were seen get a series, stacked", () => {
  const devices = shapeStats(raw()).charts.find((c) => c.id === "devices");
  assert.equal(devices.stacked, true);
  assert.deepEqual(devices.series.map((s) => s.name), ["Navigateur / téléphone"]);
  assert.equal(devices.slots[0].values.length, 1);
});

test("shapeStats: imports keep both kinds even at zero", () => {
  const imports = shapeStats(raw()).charts.find((c) => c.id === "imports");
  assert.deepEqual(imports.series.map((s) => s.name), ["PDF / photo", "Site web"]);
  assert.deepEqual(imports.slots[1].values, [0, 1]);
});

test("shapeStats: long ranges are grouped by week, months stay months", () => {
  const long = shapeStats(raw(120));
  assert.equal(long.bin, "week");
  const cooks = long.charts.find((c) => c.id === "cooks");
  assert.ok(cooks.slots.length < 30 && cooks.title.includes("par semaine"));
  assert.equal(cooks.slots.reduce((a, s) => a + s.values[0], 0), 2);
  const ai = long.charts.find((c) => c.id === "ai");
  assert.deepEqual(ai.slots.map((s) => s.label), ["oct.", "nov."]);
  assert.equal(ai.slots[1].extra, "2 personnes");
});

test("shapeStats: tiles and bars, with unknown durations said honestly", () => {
  const m = shapeStats(raw());
  assert.equal(m.tiles[0].value, 4);
  assert.equal(m.tiles[3].value, "30 min");
  assert.match(m.tiles[3].sub, /1 sans durée/);
  assert.equal(m.bars.find((b) => b.id === "tiers").rows[1].value, 1);
  assert.equal(m.bars.find((b) => b.id === "storage").unit, "bytes");
  const none = raw();
  none.cooks.duration = { known: 0, unknown: 2, average_s: null };
  const t = shapeStats(none).tiles[3];
  assert.equal(t.value, "?");
  assert.match(t.sub, /aucune durée/);
});

test("shapeStats does not mutate its input", () => {
  const input = raw();
  const copy = JSON.stringify(input);
  shapeStats(input);
  assert.equal(JSON.stringify(input), copy);
});
