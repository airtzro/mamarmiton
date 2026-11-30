// "Mes statistiques" (#/stats): my recipes, how often I cooked each one, and the time spent cooking.
// Big numbers, plain words. The figures come from GET /me/stats; "aujourd'hui" and "cette semaine"
// are cut here in the device's timezone (see statslogic.js).

import { h, icon, clear } from "./dom.js";
import { api } from "./api.js";
import { accuracyNote, bucketCooks, formatDuration, shortDate, timesText } from "./statslogic.js";

const figure = (label, value, note = "") => h("div", { class: "stat-figure" },
  h("p", { class: "stat-label", text: label }),
  h("p", { class: "stat-value", text: value }),
  note ? h("p", { class: "muted stat-note", text: note }) : null);

const cooksText = (n) => (n === 0 ? "aucune recette terminée" : n === 1 ? "1 recette terminée" : `${n} recettes terminées`);

function draw(box, data) {
  const buckets = bucketCooks(data.recent);
  const note = accuracyNote(data);
  const list = data.recipes.length
    ? h("ol", { class: "stat-list" }, data.recipes.map((r) => h("li", { class: "stat-row" },
      h("a", { class: "stat-title", href: `#/r/${r.id}`, text: r.title }),
      h("span", { class: "stat-count", text: timesText(r.count) }),
      h("span", { class: "muted stat-last", text: r.last ? `la dernière fois le ${shortDate(r.last)}` : "" }))))
    : h("p", { class: "muted", text: "Pas encore de recette terminée. Quand vous appuyez sur « Terminer » à la dernière étape "
      + "du mode cuisine, elle apparaît ici." });
  clear(box).append(
    h("section", { class: "card pad stack", "aria-labelledby": "stat-book" },
      h("h2", { id: "stat-book", class: "serif", text: "Mon livre" }),
      figure("Recettes dans mon livre", String(data.recipes_count))),
    h("section", { class: "card pad stack", "aria-labelledby": "stat-time" },
      h("h2", { id: "stat-time", class: "serif", text: "Temps passé en cuisine" }),
      h("div", { class: "stat-grid" },
        figure("Aujourd'hui", formatDuration(buckets.today.seconds), cooksText(buckets.today.cooks)),
        figure("Cette semaine", formatDuration(buckets.week.seconds), cooksText(buckets.week.cooks)),
        figure("Depuis le début", formatDuration(data.total_seconds), cooksText(data.cooks_count))),
      note ? h("p", { class: "muted", text: note }) : null),
    h("section", { class: "card pad stack", "aria-labelledby": "stat-recipes" },
      h("h2", { id: "stat-recipes", class: "serif", text: "Mes recettes les plus faites" }),
      list));
}

export function renderStats(main) {
  const box = h("div", { class: "stack" }, h("p", { class: "muted", role: "status", text: "Chargement…" }));
  clear(main).append(h("div", { class: "container narrow stack" },
    h("a", { class: "btn btn-ghost", href: "#/" }, icon("back", 20), h("span", { text: "Toutes les recettes" })),
    h("h1", { class: "serif", text: "Mes statistiques" }),
    box));
  let alive = true;
  const load = async () => {
    try {
      const data = await api.myStats();
      if (alive) draw(box, data);
    } catch (e) {
      if (!alive) return;
      clear(box).append(h("p", { class: "form-error", role: "alert", text: (e.offline || e.status === 0)
        ? "Les statistiques ont besoin de la connexion. Réessayez quand vous êtes en ligne."
        : "Impossible d'afficher les statistiques pour le moment." }));
    }
  };
  void load();
  return { update: load, destroy() { alive = false; } };
}
