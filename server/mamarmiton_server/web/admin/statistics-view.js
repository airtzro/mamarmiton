// "Statistiques": what the server holds, as graphs (counts only, never recipe content).
import { h } from "../dom.js";
import { barList, chart } from "./charts.js";
import { shapeStats } from "./chartmath.js";
import { bytes } from "./format.js";
import { adminApi, failed, loading, pageHead } from "./kit.js";

let days = 90;
const PERIODS = [[30, "30 jours"], [90, "3 mois"], [180, "6 mois"], [365, "1 an"]];

export async function renderStatistics(main, ctx) {
  loading(main);
  let raw;
  try {
    raw = await adminApi.stats(days);
  } catch (e) {
    failed(main, e, () => renderStatistics(main, ctx));
    return;
  }
  if (ctx.stale()) return;
  const model = shapeStats(raw);

  const select = h("select", { "aria-label": "Période", onChange: () => { days = Number(select.value); renderStatistics(main, ctx); } },
    PERIODS.map(([value, label]) => h("option", { value, selected: value === days, text: label })));
  const tile = (t) => h("div", { class: "tile card" }, h("span", { class: "tile-label", text: t.label }),
    h("span", { class: "tile-value", text: String(t.value) }), h("span", { class: "tile-sub", text: t.sub }));

  main.replaceChildren(
    pageHead("Statistiques", `Du ${raw.start.split("-").reverse().join("/")} au ${raw.end.split("-").reverse().join("/")}. `
      + "Uniquement des comptages : ni titre de recette, ni contenu.", select),
    h("div", { class: "tiles" }, model.tiles.map(tile)),
    h("div", { class: "chart-grid-2" },
      model.charts.map((c) => chart(c)),
      model.bars.map((b) => barList(b, b.unit === "bytes" ? { fmt: bytes } : {}))),
    h("p", { class: "hint", text: model.bin === "week"
      ? "Sur une longue période, les barres sont regroupées par semaine (du lundi au dimanche)."
      : "Survolez une barre pour lire sa valeur ; « Voir les chiffres » donne le même tableau en texte." }));
}
