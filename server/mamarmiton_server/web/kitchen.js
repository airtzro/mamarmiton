// Kitchen mode: one big step at a time, readable from across the counter.
// First ported from the old desktop app's kitchen mode. Full screen layer in the app's theme, swipe / arrows / buttons,
// an ingredients sheet (scaled to the chosen servings), timers started from the times in the step, and a screen wake lock.
// "Terminer" on the last step, after a real cooking session, calls `onFinish` (the "faite N fois").
import { h, icon } from "./dom.js";
import { frac, scaleQuantity, servingsText } from "./quantities.js";
import { startTimer } from "./timer-tray.js";
import { findDurations, formatShort } from "./timers.js";
import { countsAsCooked } from "./cooks.js";
import { elapsedSeconds } from "./statslogic.js";
import { ingredientTerms, splitByIngredients } from "./ingmatch.js";
import { hasOpenSheet, openSheet } from "./ui.js";

let current = null;   // {close()} of the overlay on screen

export const inCookMode = () => current !== null;

export function leaveCookMode() {
  if (current) current.close();
}

export function openKitchen(recipe, { servings, start = 0, onClose, onFinish } = {}) {
  leaveCookMode();
  const steps = recipe.etapes;
  const people = servings || recipe.pour;
  const factor = frac(people, Math.max(1, recipe.pour));
  let index = Math.max(0, Math.min(start, steps.length - 1));
  const opener = document.activeElement;
  const appRoot = document.getElementById("root");
  const openedAt = Date.now();
  const ingTerms = ingredientTerms(recipe.ingredients);
  const ingredientSpans = (str) => splitByIngredients(str, ingTerms)
    .map((p) => (p.ing ? h("span", { class: "k-ing", text: p.text }) : document.createTextNode(p.text)));
  // Step text: each ingredient it mentions is coloured and underlined, each time ("35 min") is a button that starts a timer.
  function stepContent(str) {
    const parts = [];
    let last = 0;
    for (const d of findDurations(str)) {
      parts.push(...ingredientSpans(str.slice(last, d.start)));
      parts.push(h("button", { class: "k-time", type: "button", onClick: () => startTimer(`Étape ${index + 1}`, d.seconds),
        "aria-label": `Lancer un minuteur de ${formatShort(d.seconds)} pour l'étape ${index + 1}` }, icon("clock", 24), str.slice(d.start, d.end)));
      last = d.end;
    }
    parts.push(...ingredientSpans(str.slice(last)));
    return parts;
  }

  // ---- screen wake lock (re-acquired when the tab comes back, the browser drops it when hidden)
  let wakeLock = null;
  let closed = false;
  async function keepAwake() {
    try {
      if (!closed && "wakeLock" in navigator && !wakeLock) {
        const lock = await navigator.wakeLock.request("screen");
        if (closed) { lock.release().catch(() => {}); return; }  // closed while the browser was answering
        wakeLock = lock;
        lock.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
      }
    } catch { wakeLock = null; /* refused or unsupported: the screen may simply dim */ }
  }
  const onVisible = () => { if (document.visibilityState === "visible") keepAwake(); };

  // ---- DOM
  const counter = h("p", { class: "k-counter", "aria-live": "polite" });
  const bar = h("span", { class: "k-bar-fill" });
  const progress = h("div", { class: "k-bar", role: "progressbar", "aria-label": "Avancement", "aria-valuemin": "0", "aria-valuemax": String(steps.length) }, bar);
  const text = h("p", { class: "k-text" });
  const upNext = h("p", { class: "k-next" });
  const stage = h("div", { class: "k-stage" }, text, upNext);
  const prev = h("button", { class: "btn btn-secondary btn-big k-nav", type: "button", onClick: () => go(-1) }, icon("back", 24), h("span", { text: "Précédent" }));
  const nextLabel = h("span", { text: "Suivant" });
  const nextIcon = h("span", { class: "k-next-icon" });
  const next = h("button", { class: "btn btn-primary btn-big k-nav", type: "button", onClick: () => go(1) }, nextLabel, nextIcon);
  const ingBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: showIngredients },
    icon("pot", 22), h("span", { text: "Ingrédients" }));
  const quit = h("button", { class: "btn btn-secondary", type: "button", "aria-label": "Quitter le mode cuisine", onClick: () => close() },
    icon("close", 22), h("span", { text: "Quitter" }));

  const overlay = h("div", { class: "kitchen", role: "dialog", "aria-modal": "true", "aria-label": `Mode cuisine : ${recipe.nom}`, tabindex: "-1" },
    h("header", { class: "k-top" }, counter, h("p", { class: "k-title", text: recipe.nom }), ingBtn, quit),
    progress,
    stage,
    h("nav", { class: "k-bottom", "aria-label": "Étapes" }, prev, next));

  function render() {
    const n = steps.length;
    if (!n) {
      counter.textContent = "Aucune étape";
      text.textContent = "Cette recette n'a pas encore d'étapes.";
      prev.disabled = next.disabled = true;
      return;
    }
    counter.textContent = `Étape ${index + 1} sur ${n}`;
    progress.setAttribute("aria-valuenow", String(index + 1));
    bar.style.width = `${((index + 1) / n) * 100}%`;
    text.replaceChildren(...stepContent(steps[index]));
    prev.disabled = index === 0;
    const last = index === n - 1;
    nextLabel.textContent = last ? "Terminer" : "Suivant";
    nextIcon.replaceChildren(icon(last ? "check" : "next", 24));
    upNext.replaceChildren(...(last ? [] : [h("span", { class: "k-next-label", text: "Ensuite" }), h("span", {}, ingredientSpans(steps[index + 1]))]));
    stage.scrollTop = 0;
  }

  function go(delta) {
    const target = index + delta;
    if (target >= steps.length) { close(countsAsCooked(Date.now() - openedAt)); return; }
    if (target < 0 || !steps.length) return;
    index = target;
    render();
  }

  function showIngredients() {
    openSheet({
      title: "Ingrédients",
      build: () => h("div", { class: "stack" },
        h("p", { class: "t-meta", text: `Pour ${servingsText(people, recipe.pour_unite)}` }),
        recipe.ingredients.length
          ? h("ul", { class: "k-ing-list" }, recipe.ingredients.map((ing) => {
            const qty = scaleQuantity(ing.quantite, factor, ing.nom);
            return h("li", {}, qty ? h("strong", { text: `${qty} ` }) : null, ing.nom);
          }))
          : h("p", { class: "muted", text: "Aucun ingrédient." })),
    });
  }

  // ---- keyboard and swipe
  const onKey = (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || hasOpenSheet()) return;
    const tag = (e.target && e.target.tagName) || "";
    if (e.key === "ArrowRight" || e.key === "PageDown") { e.preventDefault(); go(1); }
    else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); go(-1); }
    else if (e.key === "Escape" && tag !== "SELECT") { e.preventDefault(); close(); }
  };
  let touch = null;
  overlay.addEventListener("touchstart", (e) => {
    touch = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  overlay.addEventListener("touchend", (e) => {
    if (!touch || !e.changedTouches.length) return;
    const dx = e.changedTouches[0].clientX - touch.x, dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy)) go(dx < 0 ? 1 : -1);
  }, { passive: true });

  function close(finished = false) {
    if (closed) return;
    closed = true;
    current = null;
    document.removeEventListener("keydown", onKey);
    document.removeEventListener("visibilitychange", onVisible);
    overlay.remove();
    document.body.classList.remove("kitchen-open");
    if (appRoot) appRoot.inert = false;
    try { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); } catch { /* ignore */ }
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    if (opener && opener.isConnected && typeof opener.focus === "function") opener.focus({ preventScroll: true });
    if (onClose) onClose();
    if (finished === true && onFinish) onFinish(elapsedSeconds(openedAt, Date.now()));
  }

  document.body.append(overlay);
  document.body.classList.add("kitchen-open");
  if (appRoot) appRoot.inert = true;
  document.addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", onVisible);
  current = { close: () => close() };
  render();
  overlay.focus({ preventScroll: true });
  keepAwake();
  try {  // called from the click that opened the mode, as browsers require
    const el = document.documentElement;
    if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
  } catch { /* not supported (iPhone Safari): the overlay already fills the page */ }
  return { close: () => close() };
}
