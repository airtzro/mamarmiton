// "Mise à jour du serveur" panel of the Système view: what runs, what GitHub has, and the install button.
// The work is done on the NAS by ops/update-watch.sh; this panel only asks and then follows its progress.
import { h } from "../dom.js";
import { toast } from "../ui.js";
import { adminApi, action, facts, panel, pill, withPassword } from "./kit.js";
import { ago, dateTime, plural } from "./format.js";

const POLL_MS = 3000;
const STATE_PILLS = {
  installing: ["en cours", "muted"],
  done: ["installée", "ok"],
  rolled_back: ["annulée, ancienne version remise", "bad"],
  failed: ["échec", "bad"],
};

const short = (sha) => (sha || "").slice(0, 7);

/** Is the watcher still busy with something the admin asked for? */
export function updateBusy(s) {
  return s.state === "installing" || Boolean(s.pending);
}

function commitLine(c) {
  return h("li", { class: "list-row" },
    h("span", { class: "mono", text: short(c.sha) }),
    h("span", { class: "grow", text: c.subject }),
    h("span", { class: "hint", title: dateTime(c.date), text: ago(c.date) }));
}

/** Returns the panel; it refreshes itself while an update runs, until `isStale()` says the view is gone. */
export function updatePanel(initial, isStale) {
  const box = h("div", { class: "stack-tight" });
  let timer = null;
  let unreachable = false;

  const poll = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (isStale()) return;
      try {
        const s = await adminApi.update();
        unreachable = false;
        draw(s);
      } catch {
        // the API restarts during an install: keep waiting
        unreachable = true;
        poll();
      }
    }, POLL_MS);
  };

  function draw(s) {
    if (isStale()) return;
    const busyNow = updateBusy(s);
    const rows = [];

    if (!s.watcher_alive) {
      rows.push(h("p", { class: "form-error", text: s.watcher_seen_at
        ? `Le programme de mise à jour du NAS ne répond plus (vu ${ago(s.watcher_seen_at)}).`
        : "Le programme de mise à jour n'est pas installé sur le NAS : ajoutez la ligne de ops/crontab.example (voir ops/README.md)." }));
    }

    rows.push(facts([
      ["Version installée", s.current
        ? h("span", {}, h("span", { class: "mono", text: short(s.current.sha) }), ` · ${s.current.subject} `,
          h("span", { class: "hint", title: dateTime(s.current.date), text: `(${ago(s.current.date)})` }))
        : h("span", { class: "muted", text: "inconnue" })],
      ["Branche", s.branch || "—"],
      ["Dernière vérification", s.checked_at ? h("span", { title: dateTime(s.checked_at) }, ago(s.checked_at)) : "jamais"],
      s.check_error ? ["Problème", h("span", { class: "form-error", text: s.check_error })] : null,
      s.state !== "idle" && STATE_PILLS[s.state]
        ? ["Dernière mise à jour", h("span", {}, pill(...STATE_PILLS[s.state]),
          s.finished_at ? h("span", { class: "hint", title: dateTime(s.finished_at), text: ` ${ago(s.finished_at)}` }) : null)]
        : null,
    ]));

    if (s.state === "installing" || (s.pending && s.pending.action === "install")) {
      rows.push(h("p", { class: "loading", text: unreachable
        ? "Le serveur redémarre…"
        : s.state === "installing" ? (s.step || "Mise à jour en cours…") : "Mise à jour demandée : le NAS commence dans quelques secondes…" }));
      if (s.steps && s.steps.length) {
        rows.push(h("ol", { class: "hint" }, s.steps.map((st) => h("li", { text: st.text }))));
      }
    } else if (s.pending) {
      rows.push(h("p", { class: "loading", text: "Vérification sur GitHub…" }));
    } else if (s.state === "failed" || s.state === "rolled_back") {
      rows.push(h("p", { class: "form-error", role: "alert", text: s.message || "La mise à jour a échoué." }));
      if (s.output && s.output.length) {
        rows.push(h("details", { class: "report-log" }, h("summary", { text: "Détails techniques" }),
          h("pre", { text: s.output.join("\n") })));
      }
    }

    if (!busyNow && s.behind > 0) {
      rows.push(h("p", {}, pill(`${s.behind} ${plural(s.behind, "nouveauté")}`, "ok"), " sur GitHub :"));
      rows.push(h("ul", { class: "plain-list" }, s.commits.map(commitLine)));
      if (s.behind > s.commits.length) rows.push(h("p", { class: "hint", text: `… et ${s.behind - s.commits.length} de plus.` }));
    } else if (!busyNow && s.checked_at && !s.check_error && s.behind === 0) {
      rows.push(h("p", { class: "all-good", text: "Le serveur est à jour." }));
    }
    if (s.ahead > 0) {
      rows.push(h("p", { class: "hint", text: `Le NAS a ${s.ahead} ${plural(s.ahead, "commit")} absent${s.ahead > 1 ? "s" : ""} de GitHub : mise à jour automatique impossible.` }));
    }

    const buttons = [];
    if (!busyNow && s.watcher_alive) {
      buttons.push(action("Vérifier maintenant", async () => { draw(await adminApi.updateCheck()); poll(); }));
      if (s.behind > 0 && !s.ahead && s.latest) {
        buttons.push(action(`Installer ${short(s.latest.sha)}`, async () => {
          const r = await withPassword({
            title: "Mettre à jour le serveur",
            message: h("div", { class: "stack-tight" },
              h("p", { text: `Le serveur va installer ${s.behind} ${plural(s.behind, "nouveauté")}. Une sauvegarde est faite avant.` }),
              h("p", { class: "hint", text: "Le site sera indisponible une à quelques minutes pendant le redémarrage. Si la nouvelle version ne démarre pas, l'ancienne est remise automatiquement." })),
            confirmText: "Installer",
            task: (pw) => adminApi.updateInstall(pw, s.latest.sha),
          });
          if (r) { toast("Mise à jour lancée.", "ok"); draw(r); poll(); }
        }, { tone: "primary" }));
      }
    }
    if (buttons.length) rows.push(h("div", { class: "row wrap" }, ...buttons));
    rows.push(h("p", { class: "hint", text: "Le NAS regarde GitHub tout seul toutes les 6 heures, mais n'installe que quand vous cliquez." }));

    box.replaceChildren(...rows);
    if (busyNow) poll();
  }

  draw(initial);
  return panel("Mise à jour du serveur", box);
}
