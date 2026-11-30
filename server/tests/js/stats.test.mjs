import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_COOK_SECONDS, accuracyNote, bucketCooks, elapsedSeconds, formatDuration, timesText, weekStart,
} from "../../mamarmiton_server/web/statslogic.js";

test("durations read like a person says them", () => {
  assert.equal(formatDuration(0), "0 min");
  assert.equal(formatDuration(null), "0 min");
  assert.equal(formatDuration(20), "moins d'une minute");
  assert.equal(formatDuration(45 * 60), "45 min");
  assert.equal(formatDuration(3600), "1 h");
  assert.equal(formatDuration(2 * 3600 + 15 * 60), "2 h 15 min");
  assert.equal(formatDuration(3600 + 29), "1 h");           // rounded to the minute
  assert.equal(formatDuration(59 * 60 + 40), "1 h");        // 59 min 40 s rounds up to the hour
});

test("elapsed seconds are whole, never negative, never over 6 h", () => {
  assert.equal(elapsedSeconds(1000, 61_400), 60);
  assert.equal(elapsedSeconds(5000, 1000), 0);
  assert.equal(elapsedSeconds(0, 20 * 3600 * 1000), MAX_COOK_SECONDS);
  assert.equal(elapsedSeconds(NaN, 5), 0);
});

test("the week starts on Monday, in local time", () => {
  const sunday = new Date(2026, 10, 29, 22, 30);   // Sun 29 Nov 2026
  assert.deepEqual(weekStart(sunday), new Date(2026, 10, 23));
  const monday = new Date(2026, 10, 30, 0, 5);
  assert.deepEqual(weekStart(monday), new Date(2026, 10, 30));
  const wednesday = new Date(2026, 11, 2, 12);
  assert.deepEqual(weekStart(wednesday), new Date(2026, 10, 30));  // across a month boundary
});

const at = (...args) => new Date(...args).toISOString();

test("cooks are cut into today and this week by local days", () => {
  const now = new Date(2026, 10, 25, 15, 0);        // Wednesday 25 Nov, 15:00
  const out = bucketCooks([
    { cooked_at: at(2026, 10, 25, 9, 0), seconds: 1800 },    // today
    { cooked_at: at(2026, 10, 25, 0, 0, 1), seconds: 600 },  // today, just after local midnight
    { cooked_at: at(2026, 10, 24, 23, 59), seconds: 900 },   // yesterday: this week only
    { cooked_at: at(2026, 10, 23, 8, 0), seconds: 3600 },    // Monday: this week
    { cooked_at: at(2026, 10, 22, 23, 59), seconds: 5000 },  // Sunday before: last week
    { cooked_at: at(2026, 10, 25, 10, 0), seconds: null },   // today, duration unknown
  ], now);
  assert.deepEqual(out.today, { seconds: 2400, cooks: 3 });
  assert.deepEqual(out.week, { seconds: 2400 + 900 + 3600, cooks: 5 });
  assert.equal(out.unknown, 1);
});

test("garbage and future dates are ignored, empty input is fine", () => {
  const now = new Date(2026, 10, 25, 15, 0);
  const out = bucketCooks([{ cooked_at: "nope", seconds: 5 }, { cooked_at: at(2026, 11, 3), seconds: 5 }], now);
  assert.deepEqual(out, { today: { seconds: 0, cooks: 0 }, week: { seconds: 0, cooks: 0 }, unknown: 0 });
  assert.equal(bucketCooks(undefined, now).week.cooks, 0);
});

test("wording", () => {
  assert.equal(timesText(1), "1 fois");
  assert.equal(timesText(4), "4 fois");
  assert.equal(accuracyNote({ estimated: 0, unknown: 0 }), "");
  assert.match(accuracyNote({ estimated: 2, unknown: 1 }), /approximatif.*2 fois.*1 fois sans durée connue, non comptées/);
});
