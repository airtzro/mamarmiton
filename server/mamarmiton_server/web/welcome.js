// The welcome tour: three short screens in one sheet, shown once per account on a device, after sign-up.
import { h, icon } from "./dom.js";
import { openSheet } from "./ui.js";

const STEPS = [
  { icon: "book", title: "Quatre onglets, en bas de l'écran",
    text: "Ils vous suivent partout dans l'application.",
    list: [["book", "Carnet", "toutes les recettes"], ["cart", "Courses", "la liste pour le magasin"],
      ["user", "Compte", "les réglages et l'aide"], ["plus", "Ajouter une recette", "pour en écrire ou en importer une"]] },
  { icon: "users", title: "Le carnet de la famille",
    text: "En haut de l'écran, « Mon carnet » ouvre la liste des carnets : le vôtre, et ceux que les autres ont "
      + "partagés avec vous. C'est aussi là que vous partagez le vôtre." },
  { icon: "camera", title: "Ajouter une recette",
    text: "Écrivez-la vous-même, ou importez-la : prenez en photo une page de livre ou de cahier, "
      + "choisissez un fichier, ou donnez l'adresse d'un site. Mamarmiton la lit pour vous." },
];

const key = (username) => `mamarmiton.welcomed.${username}`;

function alreadyWelcomed(username) {
  try { return localStorage.getItem(key(username)) === "1"; } catch { return true; }  // no storage: never nag
}

function markWelcomed(username) {
  try { localStorage.setItem(key(username), "1"); } catch { /* private mode: it may show once more */ }
}

function stepBody({ icon: name, title, text, list }) {
  return h("div", { class: "welcome-step stack" },
    h("span", { class: "welcome-badge" }, icon(name, 32)),
    h("h3", { text: title }),
    h("p", { text }),
    list ? h("ul", { class: "welcome-tabs" }, list.map(([glyph, label, what]) => h("li", {},
      icon(glyph, 22), h("span", {}, h("strong", { text: label }), ` : ${what}`)))) : null);
}

/** Shows the tour to `username` unless this device already did. "Passer" and "Commencer" both end it. */
export function showWelcome(username) {
  if (alreadyWelcomed(username)) return;
  markWelcomed(username);
  let index = 0;
  openSheet({
    title: "Bienvenue",
    build: (close) => {
      const panel = h("div", { "aria-live": "polite" });
      const dots = STEPS.map(() => h("span", { class: "welcome-dot" }));
      const progress = h("div", { class: "welcome-dots", role: "img" }, dots);
      const next = h("button", { class: "btn btn-primary", type: "button" });
      const skip = h("button", { class: "btn btn-ghost", type: "button", text: "Passer", onClick: close });
      const last = () => index === STEPS.length - 1;
      function paint() {
        panel.replaceChildren(stepBody(STEPS[index]));
        dots.forEach((dot, i) => dot.classList.toggle("is-on", i === index));
        progress.setAttribute("aria-label", `Étape ${index + 1} sur ${STEPS.length}`);
        next.textContent = last() ? "Commencer" : "Suivant";
        skip.hidden = last();
      }
      next.addEventListener("click", () => { if (last()) close(); else { index++; paint(); } });
      paint();
      return h("div", { class: "stack-lg" }, panel, progress, h("div", { class: "row end wrap" }, skip, next));
    },
  });
}
