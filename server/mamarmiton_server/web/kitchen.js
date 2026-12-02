// Kitchen mode: one big step at a time, readable from across the counter.
// First ported from the old desktop app's kitchen mode. Full screen overlay, swipe / arrows / buttons,
// ingredients panel (scaled to the chosen servings), timers, and a screen wake lock.
// "Terminer" on the last step, after a real cooking session, calls `onFinish` (the "faite N fois").
import { h, icon } from "./dom.js";
import { frac, scaleQuantity, servingsText } from "./quantities.js";
import { timerButtons, startTimer, activeTimers } from "./timer-tray.js";
import { findDurations, formatClock, formatShort, secondsLeft } from "./timers.js";
import { countsAsCooked } from "./cooks.js";
import { elapsedSeconds } from "./statslogic.js";
import { ingredientTerms, splitByIngredients } from "./ingmatch.js";

let current = null;   // {close()} of the overlay on screen

/** Text size class like kitchen.py's step_font_size (36 / 30 / 25). */
export function stepSizeClass(text) {
  const n = text.length;
  return n < 140 ? "k-large" : n < 280 ? "k-medium" : "k-small";
}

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
  let showIngredients = false;
  const opener = document.activeElement;
  const appRoot = document.getElementById("root");
  const openedAt = Date.now();
  const ingTerms = ingredientTerms(recipe.ingredients);
  // Step text with each ingredient it mentions coloured and underlined.
  const withIngredients = (str) => splitByIngredients(str, ingTerms)
    .map((p) => (p.ing ? h("span", { class: "k-ing", text: p.text }) : document.createTextNode(p.text)));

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
  const counter = h("p", { class: "k-counter serif", "aria-live": "polite" });
  const text = h("p", { class: "k-text" });
  const timersBox = h("div", { class: "k-timers" });
  const upNext = h("p", { class: "k-next" });
  const stage = h("div", { class: "k-stage" }, text, timersBox, upNext);
  const progress = h("div", { class: "k-progress", "aria-hidden": "true" }, steps.map(() => h("span", {})));
  const prev = h("button", { class: "btn btn-secondary k-nav", type: "button", onClick: () => go(-1) }, icon("back", 30), h("span", { text: "Précédent" }));
  const nextLabel = h("span", { text: "Suivant" });
  const next = h("button", { class: "btn btn-primary k-nav", type: "button", onClick: () => go(1) }, nextLabel, icon("next", 30));
  // Big timer button at the bottom: it takes most of the "Suivant" slot while the step has a timer to run,
  // and "Suivant" shrinks to "Passer le minuteur" on the right. Per step we remember how many of its
  // durations are done (`pos`) and the running timer, so coming back to a step shows the right thing.
  const stepTimers = new Map();   // step index -> {pos, timer}
  const timerMain = h("button", { class: "btn btn-primary k-nav k-timer-main", type: "button", hidden: true, onClick: startStepTimer });
  const timerIcon = h("span", { class: "k-timer-icon" });
  const timerLabel = h("span", {});
  timerMain.append(timerIcon, timerLabel);
  let bottomKey = "";
  const ingBtn = h("button", { class: "btn btn-secondary", type: "button", "aria-pressed": "false", onClick: toggleIngredients },
    icon("pot", 22), h("span", { class: "btn-label", text: "Ingrédients" }));
  const quit = h("button", { class: "btn btn-secondary", type: "button", "aria-label": "Quitter le mode cuisine", onClick: () => close() },
    icon("close", 22), h("span", { class: "btn-label", text: "Quitter" }));

  const ingList = recipe.ingredients.length
    ? h("ul", { class: "k-ing-list" }, recipe.ingredients.map((ing) => {
      const qty = scaleQuantity(ing.quantite, factor, ing.nom);
      return h("li", {}, qty ? h("strong", { text: `${qty} ` }) : null, ing.nom);
    }))
    : h("p", { class: "muted", text: "Aucun ingrédient." });
  const panel = h("aside", { class: "k-panel", id: "k-ingredients", hidden: true, "aria-label": "Ingrédients" },
    h("h2", { class: "serif", text: "Ingrédients" }),
    h("p", { class: "muted", text: `pour ${servingsText(people, recipe.pour_unite)}` }),
    ingList);
  ingBtn.setAttribute("aria-controls", "k-ingredients");

  const overlay = h("div", { class: "kitchen", role: "dialog", "aria-modal": "true", "aria-label": `Mode cuisine : ${recipe.nom}`, tabindex: "-1" },
    h("header", { class: "k-top" }, counter, h("p", { class: "k-title muted", text: recipe.nom }), ingBtn, quit),
    progress,
    h("div", { class: "k-body" }, stage, panel),
    h("nav", { class: "k-bottom", "aria-label": "Étapes" }, prev, timerMain, next));

  function render() {
    const n = steps.length;
    timersBox.replaceChildren();
    if (!n) {
      counter.textContent = "Aucune étape";
      text.textContent = "Cette recette n'a pas encore d'étapes.";
      text.className = "k-text k-medium";
      prev.disabled = next.disabled = true;
      return;
    }
    const step = steps[index];
    counter.textContent = `Étape ${index + 1} / ${n}`;
    text.replaceChildren(...withIngredients(step));
    text.className = `k-text ${stepSizeClass(step)}`;
    prev.disabled = index === 0;
    bottomKey = "";
    updateBottom();
    [...progress.children].forEach((seg, i) => { seg.className = i < index ? "is-done" : i === index ? "is-current" : ""; });
    upNext.replaceChildren(...(index < n - 1
      ? [h("span", { class: "k-next-label", text: "Ensuite" }), h("span", {}, withIngredients(steps[index + 1]))] : []));
    const buttons = timerButtons(index, step, "k-timer-buttons");
    if (buttons) timersBox.append(buttons);
    stage.scrollTop = 0;
  }

  /** What the big bottom button should show for the current step: nothing, a start button, or a countdown. */
  function bigState() {
    const durations = steps.length ? findDurations(steps[index]) : [];
    let st = stepTimers.get(index);
    if (!st) stepTimers.set(index, st = { pos: 0, timer: null });
    // finished (or cancelled from the tray): this duration is handled, offer the next one
    if (st.timer && (st.timer.done || !activeTimers().includes(st.timer))) { st.timer = null; st.pos++; }
    if (st.pos >= durations.length) return { kind: "none" };
    return st.timer ? { kind: "run", timer: st.timer } : { kind: "start", duration: durations[st.pos] };
  }

  function updateBottom() {
    const last = index === steps.length - 1;
    const s = steps.length ? bigState() : { kind: "none" };
    const key = s.kind + (s.duration ? s.duration.seconds : s.timer ? s.timer.id : "") + (last ? "L" : "");
    if (s.kind === "run") timerLabel.textContent = s.timer.done ? "Terminé !" : formatClock(secondsLeft(s.timer.end));
    if (key === bottomKey) return;
    bottomKey = key;
    const timed = s.kind !== "none";
    timerMain.hidden = !timed;
    overlay.querySelector(".k-bottom").classList.toggle("has-timer", timed);
    next.classList.toggle("k-skip", timed);
    nextLabel.textContent = timed ? (last ? "Terminer" : "Passer le minuteur") : (last ? "Terminer" : "Suivant");
    const nextIcon = next.querySelector(".icon");
    if (nextIcon) nextIcon.style.display = timed ? "none" : "";
    if (s.kind === "start") {
      timerIcon.replaceChildren(icon("play", 30));
      timerLabel.textContent = formatShort(s.duration.seconds);
      timerMain.disabled = false;
      timerMain.setAttribute("aria-label", `Lancer un minuteur de ${formatShort(s.duration.seconds)} pour l'étape ${index + 1}`);
    } else if (s.kind === "run") {
      timerIcon.replaceChildren(icon("clock", 30));
      timerMain.disabled = true;   // a countdown, not an action: cancel it from the tray
      timerMain.setAttribute("aria-label", "Minuteur en cours");
    }
  }

  function startStepTimer() {
    const s = bigState();
    if (s.kind !== "start") return;
    stepTimers.get(index).timer = startTimer(`Étape ${index + 1}`, s.duration.seconds);
    updateBottom();
  }
  const bottomTicker = setInterval(updateBottom, 250);

  function go(delta) {
    const target = index + delta;
    if (target >= steps.length) { close(countsAsCooked(Date.now() - openedAt)); return; }
    if (target < 0 || !steps.length) return;
    index = target;
    render();
  }

  function toggleIngredients() {
    showIngredients = !showIngredients;
    panel.hidden = !showIngredients;
    ingBtn.setAttribute("aria-pressed", String(showIngredients));
    ingBtn.classList.toggle("is-on", showIngredients);
  }

  // ---- keyboard and swipe
  const onKey = (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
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
    clearInterval(bottomTicker);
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
