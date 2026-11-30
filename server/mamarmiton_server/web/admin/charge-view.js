// "Charge": is the server keeping up with its clients? Refreshes itself while the view is open.
import { h } from "../dom.js";
import { sparkline } from "./charts.js";
import { bytes, dateTime } from "./format.js";
import { adminApi, facts, failed, loading, pageHead, panel, pill } from "./kit.js";
import { POLL_MS, STATUS_HELP, STATUS_TONE, levelOf, minuteLabel, ms, percent, seriesOf, sparkLabel, thresholdRows } from "./loadlogic.js";

export async function renderLoad(main, ctx) {
  loading(main);
  let data;
  try {
    data = await adminApi.metrics();
  } catch (e) {
    failed(main, e, () => renderLoad(main, ctx));
    return;
  }
  if (ctx.stale()) return;

  const live = h("p", { class: "muted", role: "status" });
  const body = h("div", { class: "stack" });
  main.replaceChildren(
    pageHead("Charge du serveur",
      "Ce que les appareils demandent au serveur, depuis son démarrage (rien n'est écrit sur le disque, aucune adresse n'est gardée)."),
    live, body);

  let timer = null;
  const paint = (d, error = "") => {
    body.replaceChildren(...sections(d));
    live.textContent = error || `Mis à jour à ${dateTime(new Date()).slice(-5)} · actualisation toutes les ${POLL_MS / 1000} s tant que cette page est ouverte.`;
    live.className = error ? "form-error" : "muted";
  };
  const tick = async () => {
    if (ctx.stale()) return; // left the view: the chain stops here
    if (!document.hidden) {
      try { paint(await adminApi.metrics()); } catch (e) { if (!ctx.stale()) paint(data, `Connexion perdue (${e.message}). Nouvel essai en cours…`); }
    }
    if (!ctx.stale()) timer = setTimeout(tick, POLL_MS);
  };
  paint(data);
  timer = setTimeout(tick, POLL_MS);
  // a hidden tab pauses fetching; coming back refreshes at once
  const onVisible = () => { if (ctx.stale()) document.removeEventListener("visibilitychange", onVisible); else if (!document.hidden) { clearTimeout(timer); tick(); } };
  document.addEventListener("visibilitychange", onVisible);
}

function figure(label, value, sub, level = "normal") {
  return h("div", { class: `tile card tile-${level}` }, h("span", { class: "tile-label", text: label }),
    h("span", { class: "tile-value", text: String(value) }), sub ? h("span", { class: "tile-sub", text: sub }) : null);
}

function sections(d) {
  const r = d.recent;
  const t = d.thresholds;
  const win = `${d.recent_minutes} dernières minutes`;
  const enough = r.requests >= d.min_sample;
  const note = enough ? null : `moins de ${d.min_sample} requêtes : trop peu pour juger`;

  const banner = h("section", { class: `card pad status-banner status-${d.status}`, "aria-label": "État du serveur" },
    h("div", { class: "row wrap" }, h("span", { class: "status-word serif", text: d.label }), pill(d.label, STATUS_TONE[d.status])),
    h("p", { text: STATUS_HELP[d.status] }),
    d.reasons.length ? h("ul", {}, d.reasons.map((x) => h("li", { text: `${x.level === "overloaded" ? "Surchargé" : "Chargé"} : ${x.text}` }))) : null);

  const tiles = h("div", { class: "tiles" },
    figure("Requêtes / min", String(r.per_minute).replace(".", ","), `${r.requests} sur les ${win}`),
    figure("En cours en moyenne", String(r.avg_inflight).replace(".", ","), `maintenant ${d.inflight}, pic ${r.peak_inflight} (${win})`, levelOf(r.avg_inflight, t.avg_inflight)),
    figure("Latence p50 / p95", `${ms(r.p50_ms)} / ${ms(r.p95_ms)}`, note || `le plus lent : ${ms(r.slowest_ms)}`, enough ? levelOf(r.p95_ms, t.p95_ms) : "normal"),
    figure("Erreurs serveur (5xx)", percent(r.error_5xx_rate, 1), `${r.errors_5xx} sur ${r.requests}`, enough ? levelOf(r.error_5xx_rate, t.error_5xx_rate) : "normal"),
    figure("Erreurs client (4xx)", percent(r.error_4xx_rate, 1), `${r.errors_4xx} sur ${r.requests}`),
    figure("« Trop d'essais » (429)", r.rate_limited, win, levelOf(r.rate_limited, t.rate_limited)),
    figure("Personnes actives", r.active_users, `${r.active_ips} adresse${r.active_ips > 1 ? "s" : ""} différente${r.active_ips > 1 ? "s" : ""}`));

  const S = d.series;
  const spark = (name, key, tone, format) => h("div", { class: "spark-row" },
    h("span", { class: "spark-name", text: name }),
    sparkline(seriesOf(S, key), { label: sparkLabel(name, S, key, format), tone }),
    h("span", { class: "hint", text: `${minuteLabel(S[0])} → ${minuteLabel(S[S.length - 1])}` }));
  const sparks = panel("La dernière heure, minute par minute",
    spark("Requêtes par minute", "requests", 1),
    spark("Latence p95", "p95_ms", 2, ms),
    spark("Requêtes en cours (moyenne)", "avg_inflight", 3),
    spark("Erreurs serveur (5xx)", "errors_5xx", 4),
    spark("Personnes actives", "users", 5),
    h("p", { class: "hint", text: "Passez la souris sur une courbe pour lire le résumé. La latence est un ordre de grandeur (par tranches : 5, 10, 25, 50… ms)." }));

  const host = d.host;
  const load = host.load;
  const mem = host.memory;
  const loadMeter = load
    ? h("div", { class: "stack-tight" },
      h("meter", { min: 0, max: Math.max(2, host.load_per_cpu), value: host.load_per_cpu, low: t.load_per_cpu.loaded, high: t.load_per_cpu.overloaded,
        optimum: 0, "aria-label": "Charge par cœur" }),
      h("span", { class: "hint", text: `${load["1m"]} / ${load["5m"]} / ${load["15m"]} (1, 5, 15 min) pour ${host.cpus} cœur${host.cpus > 1 ? "s" : ""} : ${String(host.load_per_cpu).replace(".", ",")} par cœur` }))
    : "inconnu";
  const hostPanel = panel("La machine",
    facts([
      ["Charge processeur", loadMeter],
      ["Mémoire du système", mem ? h("div", { class: "stack-tight" },
        h("meter", { min: 0, max: mem.total, value: mem.total - mem.available, low: mem.total * 0.85, high: mem.total * 0.95, optimum: 0, "aria-label": "Mémoire utilisée" }),
        h("span", { class: "hint", text: `${bytes(mem.available)} disponibles sur ${bytes(mem.total)}` })) : "inconnue"],
      ["Mémoire du serveur Mamarmiton", host.process_rss ? bytes(host.process_rss) : "inconnue"],
      ["Disque des données", host.disk ? `${bytes(host.disk.free)} libres sur ${bytes(host.disk.total)} (${percent(host.disk.free_ratio)})` : "inconnu"],
      ["Base de données", bytes(host.db_bytes)],
      ["Compteurs depuis", `${dateTime(d.since)} (la dernière heure seulement est gardée)`],
    ]));

  const rows = thresholdRows(t);
  const rules = panel("Comment l'état est décidé",
    h("p", { text: "L'état est le pire de tous les signaux ci-dessous. Les taux et la latence ne comptent qu'à partir de "
      + `${d.min_sample} requêtes sur les ${win} : trois requêtes lentes ne font pas une surcharge.` }),
    h("div", { class: "table-wrap" }, h("table", { class: "data-table" },
      h("caption", { class: "sr-only", text: "Seuils de l'état Chargé et Surchargé" }),
      h("thead", {}, h("tr", {}, h("th", { scope: "col", text: "Signal" }), h("th", { scope: "col", text: "Chargé si" }), h("th", { scope: "col", text: "Surchargé si" }))),
      h("tbody", {}, rows.map((x) => h("tr", {}, h("th", { scope: "row", text: x.label }), h("td", { text: x.loaded }), h("td", { text: x.overloaded })))))),
    h("p", { class: "hint", text: "Le serveur traite au plus 40 requêtes à la fois : au-delà, les suivantes attendent. "
      + "Le pic d'un instant ne compte pas : ouvrir une page demande une vingtaine de fichiers d'un coup, pendant quelques millisecondes. "
      + "Les compteurs repartent de zéro au redémarrage." }));

  return [banner, tiles, h("div", { class: "grid-2" }, sparks, hostPanel), rules];
}
