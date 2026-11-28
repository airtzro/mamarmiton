// The "Installer l'application" card on the recipe list, and the dialog with the steps for each device.
import { h, icon, clear } from "./dom.js";
import { openDialog, toast } from "./ui.js";
import { hit } from "./usage.js";
import { PLATFORMS, canPromptInstall, detectPlatform, dismissInstall, installSteps, isInstalled, promptInstall, shouldOfferInstall } from "./install.js";

const here = () => detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints || 0 });

async function nativeInstall(done) {
  if (await promptInstall()) { toast("Mamarmiton est installé.", "ok"); done(); }
}

// counted once, whichever way it was installed (our button, the browser's menu)
if (typeof window !== "undefined") window.addEventListener("mamarmiton:installed", () => hit("install_done"));

/** The steps for this device first; the other two a tap away (to help someone over the phone). */
export function openInstallDialog() {
  const mine = here();
  openDialog({
    title: "Installer l'application",
    build: (close) => {
      let shown = mine.os;
      const steps = h("ol", { class: "install-steps" });
      const native = h("div");
      const tabs = PLATFORMS.map(([id, label]) => h("button", {
        class: `chip-btn${id === shown ? " is-on" : ""}`, type: "button", "aria-pressed": String(id === shown), text: label,
        onClick: () => { shown = id; paint(); } }));
      function paint() {
        for (const [i, b] of tabs.entries()) {
          const on = PLATFORMS[i][0] === shown;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-pressed", String(on));
        }
        // on another device than this one, the browser is unknown: give the usual one there
        const browser = shown === mine.os ? mine.browser : shown === "ios" ? "safari" : "chrome";
        clear(steps).append(...installSteps(shown, browser).map((text) => h("li", { text })));
        clear(native);
        if (shown === mine.os && canPromptInstall()) {
          native.append(h("button", { class: "btn btn-primary btn-big", type: "button", onClick: () => nativeInstall(close) },
            icon("download", 20), "Installer maintenant"),
          h("p", { class: "muted", text: "Ou, si vous préférez, à la main :" }));
        }
      }
      paint();
      return h("div", { class: "stack" },
        h("p", { text: "Mamarmiton s'ouvre alors d'une simple touche, comme une vraie application, et marche même sans connexion." }),
        h("div", { class: "row wrap", role: "group", "aria-label": "Votre appareil" }, tabs),
        native, steps,
        h("div", { class: "row end" }, h("button", { class: "btn btn-secondary", type: "button", onClick: close, text: "Fermer" })));
    },
  });
  hit("install_help");
}

/** A small card above the recipe list, until the app is installed or "Plus tard" is pressed (it comes back after a month). */
export function installCard() {
  const card = h("aside", { class: "card install-card", "aria-label": "Installer l'application" },
    h("img", { src: "/app/icon.svg", alt: "", width: 44, height: 44 }),
    h("div", { class: "grow" },
      h("p", { class: "install-title", text: here().os === "desktop"
        ? "Installez Mamarmiton sur votre ordinateur" : "Mettez Mamarmiton sur votre écran d'accueil" }),
      h("p", { class: "muted", text: "Il s'ouvre d'une touche, comme une application." })),
    h("div", { class: "row wrap install-actions" },
      h("button", { class: "btn btn-primary", type: "button", text: "Comment faire ?",
        onClick: openInstallDialog }),
      h("button", { class: "btn btn-ghost", type: "button", text: "Plus tard", onClick: () => { dismissInstall(); hide(); } })));
  function hide() { card.hidden = true; }
  card.hidden = !shouldOfferInstall(window);
  shownCard = card;
  return card;
}

// one listener for the whole page (the list is drawn again and again): hide whichever card is shown
let shownCard = null;
window.addEventListener("mamarmiton:installed", () => { if (shownCard) shownCard.hidden = true; });

export { isInstalled };
