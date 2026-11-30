// Hand-made SVG charts for the admin dashboard: no library, no inline style (the CSP forbids it).
// Colors come from the .tone-N classes in admin.css, which use the theme variables, so light and
// dark follow the theme toggle. Every chart has a native tooltip per slot (<title>), a text summary
// for screen readers, and its numbers in a table under "Voir les chiffres".
import { h } from "../dom.js";
import { areaPath, compact, labelIndices, linePath, niceTicks, sparkPoints, stack } from "./chartmath.js";

const NS = "http://www.w3.org/2000/svg";

function svg(tag, attrs = {}, ...kids) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, String(v));
  for (const kid of kids) if (kid) el.append(kid);
  return el;
}
const text = (value, attrs) => { const t = svg("text", attrs); t.textContent = value; return t; };
const tip = (value) => { const t = svg("title"); t.textContent = value; return t; };

const HEIGHT = 250;
const M = { l: 50, r: 10, t: 10, b: 46 };

const legend = (series) => (series.length > 1
  ? h("ul", { class: "chart-legend" }, series.map((s) => h("li", {}, h("span", { class: `chart-swatch tone-${s.tone}`, "aria-hidden": "true" }), s.name)))
  : null);

function dataTable(spec, fmt) {
  const withExtra = spec.slots.some((s) => s.extra);
  return h("details", { class: "chart-data" },
    h("summary", { text: "Voir les chiffres" }),
    h("div", { class: "table-wrap" }, h("table", { class: "data-table" },
      h("caption", { class: "sr-only", text: spec.title }),
      h("thead", {}, h("tr", {}, h("th", { scope: "col", text: spec.xLabel === "mois" ? "Mois" : "Période" }),
        spec.series.map((s) => h("th", { scope: "col", class: "num", text: s.name })),
        withExtra ? h("th", { scope: "col", text: "Détail" }) : null)),
      h("tbody", {}, spec.slots.map((slot) => h("tr", {}, h("th", { scope: "row", text: slot.title }),
        slot.values.map((v) => h("td", { class: "num", text: fmt(v) })),
        withExtra ? h("td", { text: slot.extra || "" }) : null))))));
}

/**
 * spec: { id, title, kind: "bars" | "line", stacked?, slots: [{ label, title, values, extra? }],
 *         series: [{ name, tone }], yLabel, xLabel, note? }
 */
export function chart(spec, { fmt = compact } = {}) {
  const wrap = h("div", { class: "chart-plot" });
  const totals = spec.slots.map((s) => s.values.reduce((a, b) => a + b, 0));
  const peak = Math.max(0, ...(spec.stacked ? totals : spec.slots.flatMap((s) => s.values)));
  const summary = peak === 0
    ? "Aucune donnée sur la période."
    : `${spec.slots.length} points, valeur la plus haute : ${fmt(peak)} ${spec.yLabel}.`;

  function draw(width) {
    const W = Math.max(280, Math.round(width));
    const plotW = W - M.l - M.r;
    const plotH = HEIGHT - M.t - M.b;
    const { ticks, max } = niceTicks(peak, 4);
    const y = (v) => M.t + plotH - (v / max) * plotH;
    const n = spec.slots.length;
    const band = plotW / Math.max(1, n);
    const x = (i) => M.l + band * i + band / 2;
    const root = svg("svg", { viewBox: `0 0 ${W} ${HEIGHT}`, width: W, height: HEIGHT, role: "img",
      "aria-label": `${spec.title}. ${summary}`, class: "chart-svg", focusable: "false" });

    for (const t of ticks) {
      root.append(svg("line", { class: "chart-grid", x1: M.l, x2: W - M.r, y1: y(t), y2: y(t) }),
        text(fmt(t), { class: "chart-axis", x: M.l - 6, y: y(t) + 4, "text-anchor": "end" }));
    }
    root.append(text(spec.yLabel, { class: "chart-axis chart-axis-title", transform: `translate(12 ${M.t + plotH / 2}) rotate(-90)`, "text-anchor": "middle" }));

    const maxLabels = Math.max(2, Math.floor(plotW / 58));
    for (const i of labelIndices(n, maxLabels)) {
      root.append(text(spec.slots[i].label, { class: "chart-axis", x: x(i), y: M.t + plotH + 16, "text-anchor": "middle" }));
    }
    root.append(text(spec.xLabel, { class: "chart-axis chart-axis-title", x: M.l + plotW / 2, y: HEIGHT - 6, "text-anchor": "middle" }));

    if (spec.kind === "line") {
      spec.series.forEach((s, k) => {
        const pts = spec.slots.map((slot, i) => [x(i), y(slot.values[k])]);
        root.append(svg("path", { class: `chart-area tone-${s.tone}`, d: areaPath(pts, y(0)) }),
          svg("path", { class: `chart-line tone-${s.tone}`, d: linePath(pts), fill: "none" }));
        if (n <= 45) for (const [px, py] of pts) root.append(svg("circle", { class: `chart-dot tone-${s.tone}`, cx: px, cy: py, r: 3 }));
      });
    } else {
      const rows = spec.stacked ? stack(spec.slots.map((s) => s.values)) : null;
      const bw = Math.max(1, Math.min(band * 0.72, 40));
      const per = spec.stacked ? bw : Math.max(1, bw / spec.series.length);
      spec.slots.forEach((slot, i) => {
        spec.series.forEach((s, k) => {
          const v = slot.values[k];
          if (!v) return;
          if (rows) {
            const { y0, y1 } = rows[i].parts[k];
            root.append(svg("rect", { class: `chart-bar tone-${s.tone}`, x: x(i) - bw / 2, y: y(y1), width: bw, height: Math.max(0, y(y0) - y(y1)) }));
          } else {
            root.append(svg("rect", { class: `chart-bar tone-${s.tone}`, x: x(i) - bw / 2 + k * per, y: y(v), width: per, height: Math.max(0, y(0) - y(v)) }));
          }
        });
      });
    }

    // one invisible, hoverable column per slot carries the tooltip
    spec.slots.forEach((slot, i) => {
      const lines = [slot.title, ...spec.series.map((s, k) => `${s.name} : ${fmt(slot.values[k])}`)];
      if (spec.stacked && spec.series.length > 1) lines.push(`Total : ${fmt(totals[i])}`);
      if (slot.extra) lines.push(slot.extra);
      root.append(svg("rect", { class: "chart-hit", x: M.l + band * i, y: M.t, width: band, height: plotH, fill: "transparent" }, tip(lines.join("\n"))));
    });
    if (peak === 0) root.append(text("Rien à afficher sur cette période", { class: "chart-empty", x: M.l + plotW / 2, y: M.t + plotH / 2, "text-anchor": "middle" }));
    wrap.replaceChildren(root);
  }

  let drawn = 0;
  const redraw = (width) => { if (width > 0 && Math.abs(width - drawn) > 6) { drawn = width; draw(width); } };
  if (typeof ResizeObserver === "function") new ResizeObserver((entries) => redraw(entries[0].contentRect.width)).observe(wrap);
  // first paint before the observer reports (and when it does not exist)
  queueMicrotask(() => redraw(wrap.clientWidth || 640));

  return h("figure", { class: "chart", id: `chart-${spec.id}` },
    h("figcaption", {}, h("h3", { class: "serif", text: spec.title }), legend(spec.series)),
    wrap,
    spec.note ? h("p", { class: "hint", text: spec.note }) : null,
    dataTable(spec, fmt));
}

/** Horizontal bars as a real table (the table is also the text version). rows: [{ label, value, detail?, tone }] */
export function barList(spec, { fmt = compact } = {}) {
  const max = Math.max(1, ...spec.rows.map((r) => r.value));
  const body = spec.rows.length
    ? spec.rows.map((r) => h("tr", {},
      h("th", { scope: "row", text: r.label }),
      h("td", { class: "hbar-cell" }, svg("svg", { class: "hbar", viewBox: "0 0 100 10", preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" },
        svg("rect", { class: "hbar-track", x: 0, y: 0, width: 100, height: 10 }),
        svg("rect", { class: `chart-bar tone-${r.tone || 1}`, x: 0, y: 0, width: r.value ? Math.max(1, (r.value / max) * 100) : 0, height: 10 }, tip(`${r.label} : ${fmt(r.value)}`)))),
      h("td", { class: "num strong", text: fmt(r.value) }),
      h("td", { class: "hint", text: r.detail || "" })))
    : [h("tr", {}, h("td", { colspan: 4, class: "muted", text: "Rien à afficher." }))];
  return h("figure", { class: "chart chart-list" },
    h("figcaption", {}, h("h3", { class: "serif", text: spec.title })),
    h("div", { class: "table-wrap" }, h("table", { class: "data-table hbar-table" },
      h("caption", { class: "sr-only", text: spec.title }), h("tbody", {}, body))));
}

/** A tiny line of the last values. `label` is the text for screen readers and the tooltip. */
export function sparkline(values, { label, tone = 1, width = 220, height = 44, floor = 1 } = {}) {
  const pts = sparkPoints(values, width, height, { floor });
  const el = svg("svg", { class: "spark", viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": label, focusable: "false" },
    tip(label), svg("path", { class: `chart-area tone-${tone}`, d: areaPath(pts, height - 2) }),
    svg("path", { class: `chart-line tone-${tone}`, d: linePath(pts), fill: "none" }));
  return el;
}
