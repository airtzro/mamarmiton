// Servings scaling, first ported from mamarmiton/quantities.py: "1/2 sachet" x 2 -> "1 sachet",
// "200 g" x 1.5 -> "300 g". The web version now goes further (the desktop is abandoned):
// metric amounts switch to the unit that reads best, and eggs / pinches / counted things round sensibly.
// Python's \b only knows ASCII word edges in JS, so it is spelled out with
// Unicode-aware lookaheads (accented units such as "boîte" must still match).

const WB = String.raw`(?![\p{L}\p{N}_])`;
const UNICODE_FRACTIONS = { "½": "1/2", "¼": "1/4", "¾": "3/4", "⅓": "1/3", "⅔": "2/3", "⅛": "1/8" };
const NUMBER_WORDS = {
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10, douze: 12,
};

// A number: "2", "2,5", "2.5", "1/2", "1 1/2"
const NUM = String.raw`\d+(?:[.,]\d+)?(?:\s*/\s*\d+)?`;
const MIXED = String.raw`\d+\s+\d+\s*/\s*\d+`;
export const NUMBER_RE = new RegExp(String.raw`(?<num>${MIXED}|${NUM})(?:\s*(?:-|à)\s*(?<num2>${MIXED}|${NUM}))?`, "iu");
const METRIC_RE = new RegExp(String.raw`^\s*(?:kg|g|gr|grammes?|mg|l|litres?|dl|cl|ml)${WB}`, "iu");
const FIRST_WORD_RE = /^\s*([\p{L}\p{N}_]+)/u;
const AMOUNT_RE = new RegExp(
  String.raw`^\s*(?<amount>(?:${MIXED}|${NUM})(?:\s*(?:-|à)\s*(?:${MIXED}|${NUM}))?)\s*(?<unit>.*)$`, "u");

// ------------------------------------------------ exact fractions (small ints)
const gcd = (a, b) => (b === 0 ? Math.abs(a) : gcd(b, a % b));

export function frac(n, d = 1) {
  if (d < 0) { n = -n; d = -d; }
  const g = gcd(n, d) || 1;
  return { n: n / g, d: d / g };
}
const sub = (a, b) => frac(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => frac(a.n * b.n, a.d * b.d);
const toFloat = (a) => a.n / a.d;
const cmp = (a, b) => a.n * b.d - b.n * a.d;
const abs = (a) => ({ n: Math.abs(a.n), d: a.d });

/** Closest fraction with a denominator <= max (same algorithm as Python's Fraction). */
function limitDenominator(x, max = 1000) {
  if (x.d <= max) return x;
  let [p0, q0, p1, q1] = [0, 1, 1, 0];
  let [n, d] = [x.n, x.d];
  for (;;) {
    const a = Math.floor(n / d);
    const q2 = q0 + a * q1;
    if (q2 > max) break;
    [p0, q0, p1, q1] = [p1, q1, p0 + a * p1, q2];
    [n, d] = [d, n - a * d];
  }
  const k = Math.floor((max - q0) / q1);
  const bound1 = frac(p0 + k * p1, q0 + k * q1);
  const bound2 = frac(p1, q1);
  return cmp(abs(sub(bound2, x)), abs(sub(bound1, x))) <= 0 ? bound2 : bound1;
}

function normalize(text) {
  for (const [char, ascii] of Object.entries(UNICODE_FRACTIONS)) {
    text = text.replace(new RegExp(String.raw`(\d)\s*${char}`, "g"), `$1 ${ascii}`);
    text = text.split(char).join(ascii);
  }
  return text;
}

export function parseNumber(token) {
  token = token.trim().replace(",", ".");
  let m = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(token);
  if (m) {
    if (Number(m[3]) === 0) return null;
    return frac(Number(m[1]) * Number(m[3]) + Number(m[2]), Number(m[3]));
  }
  m = /^(\d+)\s*\/\s*(\d+)$/.exec(token);
  if (m) return Number(m[2]) === 0 ? null : frac(Number(m[1]), Number(m[2]));
  m = /^(\d+)(?:\.(\d+))?$/.exec(token);
  if (m) {
    const decimals = m[2] || "";
    return frac(Number(m[1] + decimals), 10 ** decimals.length);
  }
  return null;
}

function pyRound(x) {  // Python rounds halves to the even number
  const whole = Math.floor(x.n / x.d);
  const rest = sub(x, frac(whole));
  const c = cmp(rest, frac(1, 2));
  if (c > 0) return whole + 1;
  if (c < 0) return whole;
  return whole % 2 === 0 ? whole : whole + 1;
}

/** Like Python's f"{x:.{digits}f}": exact ties (3.125) go to the even digit, JS toFixed rounds them up. */
function fixed(x, digits) {
  if ((x.d & (x.d - 1)) === 0) {  // power of two: the float is exact, so ties are real ties
    const scale = 10 ** digits;
    const r = pyRound(frac(x.n * scale, x.d));
    return (r / scale).toFixed(digits);
  }
  return toFloat(x).toFixed(digits);
}

/** Readable number: "1/2", "1 1/4", "2,5" (decimal=true avoids fractions). */
export function formatNumber(value, decimal = false) {
  value = limitDenominator(value, 1000);
  if (value.n <= 0) return "0";
  const whole = Math.floor(value.n / value.d);
  const rest = sub(value, frac(whole));
  if (cmp(value, frac(10)) >= 0) return String(pyRound(value));
  if (decimal) {
    return fixed(value, 2).replace(/0+$/, "").replace(/\.$/, "").replace(".", ",");
  }
  for (const f of [frac(1, 4), frac(1, 3), frac(1, 2), frac(2, 3), frac(3, 4)]) {
    if (cmp(abs(sub(rest, f)), frac(1, 40)) < 0) {
      const text = `${f.n}/${f.d}`;
      return whole === 0 ? text : `${whole} ${text}`;
    }
  }
  if (cmp(rest, frac(1, 20)) < 0) return String(whole);
  if (cmp(rest, frac(19, 20)) > 0) return String(whole + 1);
  return fixed(value, 1).replace(".", ",");
}

// ------------------------------------------------ metric units
// Each unit: the words that spell it, its kind, its size in the base unit (g or ml),
// and the range (in that unit) where it reads naturally: 0,9 kg reads better as 900 g.
const METRIC_UNITS = [
  { name: "kg", words: "kg|kgs|kilos?|kilogrammes?", dim: "mass", size: frac(1000), min: 1, max: Infinity },
  { name: "g", words: "g|gr|grs|grammes?", dim: "mass", size: frac(1), min: 1, max: 1000 },
  { name: "mg", words: "mg|milligrammes?", dim: "mass", size: frac(1, 1000), min: 0, max: 1000 },
  { name: "l", words: "l|litres?", dim: "vol", size: frac(1000), min: 1, max: Infinity },
  { name: "dl", words: "dl|décilitres?", dim: "vol", size: frac(100), min: 1, max: 10 },
  { name: "cl", words: "cl|centilitres?", dim: "vol", size: frac(10), min: 1, max: 100 },
  { name: "ml", words: "ml|millilitres?", dim: "vol", size: frac(1), min: 0, max: 1000 },
].map((u) => ({ ...u, re: new RegExp(String.raw`^(\s*)(?:${u.words})${WB}\.?`, "iu") }));
const UNIT_BY_NAME = Object.fromEntries(METRIC_UNITS.map((u) => [u.name, u]));

/** The metric unit `rest` starts with ("g de farine" -> g), or null. */
function metricUnitAt(rest) {
  for (const unit of METRIC_UNITS) {
    const m = unit.re.exec(rest);
    if (m) return { unit, length: m[0].length, space: m[1] };
  }
  return null;
}

/** Best unit for `base` (grams or millilitres): keep the written unit when it reads well. */
function bestUnit(base, written) {
  const inWritten = toFloat(base) / toFloat(written.size);
  if (inWritten >= written.min && inWritten < written.max) return written;
  const x = toFloat(base);
  if (written.dim === "mass") return UNIT_BY_NAME[x >= 1000 ? "kg" : x >= 1 ? "g" : "mg"];
  if (x >= 1000) return UNIT_BY_NAME.l;
  // French recipes speak in cl; keep ml when the recipe already does (or for a few drops)
  return UNIT_BY_NAME[written.name === "ml" || x < 10 ? "ml" : "cl"];
}

// ------------------------------------------------ things you cannot cut
// Nobody uses half an egg or half a pinch: these round to whole ones (at least 1).
const WHOLE_UNITS = new Set(["pincee", "pincees", "feuille", "feuilles", "brin", "brins", "zeste", "zestes"]);
// Counted things (no unit, or "gousse", "sachet"…): quarters below 1, halves above.
const COUNT_UNITS = new Set(["gousse", "sachet", "tranche", "morceau", "boite", "pot", "brique", "paquet", "tablette",
  "carre", "filet", "botte", "poignee", "piece"]);
const foldText = (s) => String(s || "").normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase().replaceAll("œ", "oe");
const EGG_RE = /(?:^|[^a-z])oeufs?(?![a-z])|^(?:jaunes?|blancs?)$/;

/** How a counted quantity may be rounded: "whole", "count" or null (any fraction is fine). */
function countRule(unitText, name) {
  const word = foldText(unitText).trim().split(/[\s.,;]+/)[0] || "";
  if (!word) return EGG_RE.test(foldText(name).trim()) ? "whole" : "count";
  if (WHOLE_UNITS.has(word)) return "whole";
  const singular = word.endsWith("x") ? word.slice(0, -1) : word.replace(/s$/, "");
  return COUNT_UNITS.has(singular) ? "count" : null;
}

function roundTo(x, step) {  // nearest multiple of `step` (a fraction), halves up
  const steps = Math.floor(toFloat(x) / toFloat(step) + 0.5);
  return mul(frac(steps), step);
}

function roundCount(value, rule) {
  if (rule === "whole") {
    const r = roundTo(value, frac(1));
    return r.n === 0 ? frac(1) : r;
  }
  const r = roundTo(value, cmp(value, frac(1)) < 0 ? frac(1, 4) : frac(1, 2));
  return r.n === 0 ? frac(1, 4) : r;
}

/**
 * Round a counted amount the way scaleQuantity does ({n, d} `value`, its unit text, the ingredient name):
 * {value, approx}, approx when the rounded value differs ("1,5 œuf" -> {2, true}). Other units are kept as they are.
 */
export function roundCounted(value, unitText, name = "") {
  const rule = countRule(unitText, name);
  if (!rule) return { value, approx: false };
  const rounded = roundCount(value, rule);
  return { value: rounded, approx: cmp(rounded, value) !== 0 };
}

/**
 * Scale the first number (or range) in `quantity` by `factor` (a {n, d} fraction), for display.
 * Metric amounts move to the unit that reads best ("0,9 kg" -> "900 g", even unscaled);
 * counted things are rounded to what you can actually use, given the ingredient `name`
 * ("1" œuf x 1/2 -> "1", marked "≈" when it differs from the exact amount).
 */
export function scaleQuantity(quantity, factor, name = "") {
  if (!quantity) return quantity;
  factor = limitDenominator(factor, 1000);
  const text = normalize(quantity);

  const match = NUMBER_RE.exec(text);
  if (match === null) {
    if (factor.n === factor.d) return quantity;
    const word = FIRST_WORD_RE.exec(text);
    if (word && Object.hasOwn(NUMBER_WORDS, word[1].toLowerCase())) {
      const start = word[0].length - word[1].length;
      const rest = text.slice(word[0].length);
      const exact = mul(frac(NUMBER_WORDS[word[1].toLowerCase()]), factor);
      const rule = countRule(rest, name);
      const value = rule ? roundCount(exact, rule) : exact;
      const approx = cmp(value, exact) !== 0 ? "≈ " : "";
      return text.slice(0, start) + approx + formatNumber(value) + rest;
    }
    return quantity;
  }
  const first = parseNumber(match.groups.num);
  if (first === null) return quantity;
  const second = match.groups.num2 ? parseNumber(match.groups.num2) : null;
  const before = text.slice(0, match.index);
  const rest = text.slice(match.index + match[0].length);
  const sep = match[0].includes("-") ? "-" : " à ";

  const metric = metricUnitAt(rest);
  if (metric) {
    const written = metric.unit;
    const bases = [first, second].filter(Boolean).map((v) => mul(mul(v, factor), written.size));
    const unit = bestUnit(bases[bases.length - 1], written);
    if (unit === written && factor.n === factor.d) return quantity;
    const numbers = bases.map((b) => formatNumber(frac(b.n * unit.size.d, b.d * unit.size.n), true));
    const unitText = unit === written ? rest.slice(metric.space.length, metric.length) : unit.name;
    return before + numbers.join(sep) + (metric.space || " ") + unitText + rest.slice(metric.length);
  }

  if (factor.n === factor.d) return quantity;
  const decimal = METRIC_RE.test(rest) || /[.,]/.test(match[0]);
  const rule = second === null ? countRule(rest, name) : null;
  const exact = mul(first, factor);
  if (rule) {
    const value = roundCount(exact, rule);
    const approx = cmp(value, exact) !== 0 ? "≈ " : "";
    return before + approx + formatNumber(value) + rest;
  }
  let replacement = formatNumber(exact, decimal);
  if (second !== null) replacement += sep + formatNumber(mul(second, factor), decimal);
  return before + replacement + rest;
}

// Units offered in the editor (any other text is accepted too)
export const COMMON_UNITS = ["g", "kg", "ml", "cl", "l", "cuil. à soupe", "cuil. à café", "pincée", "sachet",
  "tranche", "gousse", "verre", "boîte", "botte"];

/** "500 g" -> ["500", "g"]; "une pincée" -> ["1", "pincée"]; "sel" -> ["", "sel"]. */
export function splitAmountUnit(quantity) {
  const text = normalize((quantity || "").trim());
  const match = AMOUNT_RE.exec(text);
  if (match) return [match.groups.amount.trim(), match.groups.unit.trim()];
  const word = /^\s*([\p{L}\p{N}_]+)\s*(.*)$/u.exec(text);
  if (word && Object.hasOwn(NUMBER_WORDS, word[1].toLowerCase())) {
    return [String(NUMBER_WORDS[word[1].toLowerCase()]), word[2].trim()];
  }
  return ["", text];
}

export function joinAmountUnit(amount, unit) {
  return [amount.trim(), unit.trim()].filter(Boolean).join(" ");
}

/** "6 personnes" / "6 pers." / "6 crêpes" / "1 crêpe": what a recipe's "pour" counts (same rule as the desktop). */
export function servingsText(n, unite = "", short = false) {
  const unit = (unite || "").trim().split(/\s+/).filter(Boolean);
  if (!unit.length) return short ? `${n} pers.` : `${n} personne${n > 1 ? "s" : ""}`;
  let head = unit[0];
  const last = head.slice(-1).toLowerCase();
  if (n > 1 && !"sxz".includes(last)) head += "s";
  else if (n <= 1 && head.length > 2 && "sx".includes(last) && !head.toLowerCase().endsWith("ss")) head = head.slice(0, -1);
  return [n, head, ...unit.slice(1)].join(" ");
}
