// The shared UI pieces every screen builds with: sheets, menus, toasts, fields, chips, stepper,
// empty states, waiting states and the theme. No screen styles its own dialogs or buttons.
import { h, icon, append } from "./dom.js";

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const phone = window.matchMedia("(max-width: 599px)");
/** Phones get bottom sheets where larger screens get menus that grow out of their button. */
export const isPhone = () => phone.matches;
const EASE = "cubic-bezier(.2, .8, .2, 1)";

let uid = 0;
const nextId = (prefix) => `${prefix}-${++uid}`;

/** Runs `then` after `frames` play on `el`; at once under reduced motion or without Web Animations (older iPads). */
function animate(el, frames, options, then = null) {
  if (reducedMotion.matches || !el.animate) { if (then) then(); return; }
  const anim = el.animate(frames, { easing: EASE, ...options });
  if (then) anim.onfinish = then;
}

// ------------------------------------------------------------------ toasts
let current = null;  // the toast showing: one at a time
const TOAST_IN = [{ transform: "translateY(16px)", opacity: 0 }, { transform: "none", opacity: 1 }];

function dismissToast() {
  if (!current) return;
  const { el, timer, onGone } = current;
  current = null;
  clearTimeout(timer);
  animate(el, TOAST_IN, { duration: 180, direction: "reverse" }, () => el.remove());
  if (onGone) onGone();
}

/**
 * A message at the bottom of the screen, above the tab bar. `action` ({text, onClick}) adds a button such
 * as "Annuler". Errors stay until closed; the others go after 6 s. `onGone` runs however it leaves.
 */
export function toast(message, kind = "info", action = null, onGone = null) {
  dismissToast();
  const el = h("div", { class: `toast toast-${kind}` });
  el.append(h("span", { class: "toast-text", text: message }));
  if (action) {
    el.append(h("button", { class: "btn", type: "button", text: action.text,
      onClick: () => { action.onClick(); dismissToast(); } }));
  }
  if (kind === "error") el.append(h("button", { class: "btn", type: "button", text: "Fermer", onClick: dismissToast }));
  document.getElementById("toasts").append(el);
  animate(el, TOAST_IN, { duration: 180 });
  current = { el, onGone, timer: kind === "error" ? 0 : setTimeout(dismissToast, 6000) };
}

/**
 * Forgiving destructive actions: show `message` with "Annuler". `commit` runs once the toast is gone
 * without a tap on "Annuler" (also when the page is closed); `undo` runs on the tap instead.
 */
export function undoable(message, { commit = null, undo = null }) {
  let settled = false;
  const settle = (undone) => {
    if (settled) return;
    settled = true;
    window.removeEventListener("pagehide", onHide);
    if (undone) { if (undo) undo(); } else if (commit) commit();
  };
  const onHide = () => settle(false);
  window.addEventListener("pagehide", onHide);
  toast(message, "info", { text: "Annuler", onClick: () => settle(true) }, () => settle(false));
}

/** The small "Hors ligne" badge, with the number of edits waiting to be sent. */
export function setOffline(offline, pending = 0) {
  const el = document.getElementById("offline-badge");
  const waiting = pending ? ` · ${pending} modification${pending > 1 ? "s" : ""} en attente` : "";
  el.textContent = offline ? `Hors ligne${waiting}` : (pending ? `${pending} modification${pending > 1 ? "s" : ""} en attente d'envoi` : "");
  el.hidden = !el.textContent;
}

export function setBanner(text) {
  const el = document.getElementById("banner");
  el.textContent = text || "";
  el.hidden = !text;
}

// ------------------------------------------------------------------ sheets
let openCount = 0;

// up from the bottom on phones and tablets; a short rise on desktop, where the sheet is a centred panel
function slide(el, opening, then = null) {
  const from = window.innerWidth < 1024 ? "translateY(100%)" : "translateY(16px) scale(.98)";
  animate(el, [{ transform: from, opacity: 0 }, { transform: "none", opacity: 1 }],
    { duration: opening ? 180 : 160, direction: opening ? "normal" : "reverse", fill: "both" }, then);
}

/**
 * A sheet: from the bottom on phones and tablets, a centred panel on desktop. `build(close)` returns the
 * body; `actions(close)` the buttons of the sticky row at the bottom. Swipe down, Esc, the backdrop and
 * the close button all close it; focus goes back to what had it. Returns {close, el}.
 */
export function openSheet({ title, build, actions = null, wide = false, label, onClose }) {
  const opener = document.activeElement;
  const dlg = h("dialog", { class: `sheet${wide ? " sheet-wide" : ""}`, "aria-label": label || title });
  let closing = false;
  let finished = false;
  // runs on the "close" event, so a sheet closed from elsewhere (signing out closes them all) is cleaned up too
  const finish = () => {
    if (finished) return;
    finished = true;
    openCount--;
    dlg.remove();
    if (onClose) onClose();
    if (opener && opener.isConnected) opener.focus({ preventScroll: true });
  };
  const close = () => {
    if (closing) return;
    closing = true;
    slide(dlg, false, () => dlg.close());
  };
  dlg.addEventListener("close", finish);
  const grip = h("div", { class: "sheet-grip", "aria-hidden": "true" });
  const head = h("div", { class: "sheet-head" },
    h("h2", { text: title }),
    h("button", { class: "btn btn-icon btn-ghost", type: "button", "aria-label": "Fermer", onClick: close }, icon("close", 24)));
  dlg.append(grip, head, h("div", { class: "sheet-body" }, build(close)));
  if (actions) dlg.append(append(h("div", { class: "sheet-actions" }), [actions(close)]));
  dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });  // Esc
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });  // the backdrop
  swipeToClose(dlg, [grip, head], close);
  document.body.append(dlg);
  openCount++;
  dlg.showModal();
  slide(dlg, true);
  return { close, el: dlg };
}

// dragging the grip or the title down far enough closes the sheet; a short drag springs back
function swipeToClose(dlg, handles, close) {
  let startY = null;
  const move = (e) => {
    if (startY === null) return;
    dlg.style.translate = `0 ${Math.max(0, e.clientY - startY)}px`;
  };
  const end = (e) => {
    if (startY === null) return;
    const moved = e.clientY - startY;
    startY = null;
    dlg.style.translate = "";
    if (moved > 80) close();
  };
  for (const el of handles) {
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button") || window.innerWidth >= 1024) return;
      startY = e.clientY;
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  }
}

export const hasOpenSheet = () => openCount > 0;

/** Asks once, in plain words. Resolves true when confirmed. */
export function confirmSheet({ title, message, confirmText = "Confirmer", danger = false, cancelText = "Annuler" }) {
  return new Promise((resolve) => {
    let answer = false;
    openSheet({
      title,
      onClose: () => resolve(answer),
      build: () => h("p", { text: message }),
      actions: (close) => [
        h("button", { class: "btn btn-secondary", type: "button", onClick: close, text: cancelText }),
        h("button", { class: `btn ${danger ? "btn-danger-solid" : "btn-primary"}`, type: "button",
          onClick: () => { answer = true; close(); }, text: confirmText }),
      ],
    });
  });
}

// ------------------------------------------------------------------- menus
/**
 * The menu panel grows out of its button (or shrinks back into it): one Web Animation, no inline style.
 * Returns the Animation, or null where the browser has no Web Animations.
 */
export function morph(button, panel, opening) {
  if (!panel.animate) return null;
  if (reducedMotion.matches) {
    return panel.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, direction: opening ? "normal" : "reverse", fill: "both" });
  }
  const b = button.getBoundingClientRect();
  const p = panel.getBoundingClientRect();
  const clamp = (v) => Math.max(0, Math.min(v, p.width / 2));
  // the pill: the button's box, drawn at the top of the panel, which starts lifted onto the button
  const pill = `inset(0px ${clamp(p.right - b.right)}px ${Math.max(0, p.height - b.height)}px ${clamp(b.left - p.left)}px round ${b.height / 2}px)`;
  return panel.animate([
    { clipPath: pill, transform: `translateY(${b.top - p.top}px)` },
    { clipPath: "inset(0px round 16px)", transform: "none" },
  ], { duration: opening ? 220 : 160, easing: EASE, direction: opening ? "normal" : "reverse", fill: "both" });
}

function menuItem(item, choose) {
  return h("button", {
    class: `menu-item${item.danger ? " is-danger" : ""}`, type: "button",
    "aria-pressed": item.checked === undefined ? null : String(item.checked),
    onClick: (e) => choose(item, e),
  }, item.icon ? icon(item.icon, 22) : null, h("span", { class: "grow", text: item.text }),
  item.count !== undefined ? h("span", { class: "menu-count", text: String(item.count) }) : null,
  item.checked ? icon("check", 20) : null);
}

/** The items as buttons, danger ones last after a line; `title` heads the list; {separator: true} draws a line. */
function menuList(items, choose, title) {
  const plain = items.filter((i) => !i.danger);
  const danger = items.filter((i) => i.danger);
  return [
    title ? h("p", { class: "menu-title", text: title }) : null,
    plain.map((i) => (i.separator ? h("hr", { class: "menu-sep" }) : menuItem(i, choose))),
    danger.length && plain.length ? h("hr", { class: "menu-sep" }) : null,
    danger.map((i) => menuItem(i, choose)),
  ];
}

/**
 * A button that opens a list of labelled actions: it grows into a menu on tablets and desktops, and is a
 * bottom sheet on phones. `items` (or a function giving them when it opens) are {icon, text, onClick,
 * danger, checked, count} or {separator: true}; null entries are skipped. `button` replaces the default "Plus" button.
 * Returns the wrapper element.
 */
export function actionMenu({ label = "Plus", ariaLabel = "Plus d'actions", title = "", items, button = null, align = "end" }) {
  const id = nextId("menu");
  const trigger = button || h("button", { class: "btn btn-secondary", type: "button" },
    icon("more", 22), h("span", { text: label }));
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", id);
  if (ariaLabel && !button) trigger.setAttribute("aria-label", ariaLabel);
  const panel = h("div", { class: `menu${align === "start" ? " align-start" : ""}`, id, hidden: true });
  const box = h("div", { class: "menu-box" }, trigger, panel);
  const list = () => (typeof items === "function" ? items() : items).filter(Boolean);
  let open = false;
  let anim = null;
  let itemAnims = [];

  const choose = (item, e) => { toggle(false); item.onClick(e, trigger); };

  function toggle(yes) {
    if (yes === open) return;
    open = yes;
    trigger.setAttribute("aria-expanded", String(yes));
    itemAnims.forEach((a) => a.cancel());
    itemAnims = [];
    if (anim && anim.playState === "running") { anim.reverse(); return; }  // pressed again mid-way: go back from where it is
    if (yes) {
      panel.replaceChildren();
      append(panel, menuList(list(), choose, title));
      panel.hidden = false;
      panel.querySelector("button")?.focus();  // at the start of the morph, so the keyboard never waits
      if (!reducedMotion.matches && panel.animate) {
        itemAnims = [...panel.querySelectorAll(".menu-item")].map((el, i) => el.animate(
          [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
          { duration: 100, delay: 130 + Math.min(i, 5) * 20, easing: EASE, fill: "backwards" }));
      }
    }
    const settle = () => { anim = null; if (!open) panel.hidden = true; };
    anim = morph(trigger, panel, yes);
    if (anim) anim.onfinish = () => { anim.cancel(); settle(); };
    else settle();
  }

  trigger.addEventListener("click", () => {
    if (!isPhone()) { toggle(!open); return; }
    trigger.setAttribute("aria-expanded", "true");  // stays pressed while its sheet is open
    openSheet({
      title: title || label,
      build: (close) => h("div", {}, menuList(list(), (item, e) => { close(); item.onClick(e, trigger); })),
      onClose: () => trigger.setAttribute("aria-expanded", "false"),
    });
  });
  box.addEventListener("keydown", (e) => {
    if (!open) return;
    if (e.key === "Escape") { e.stopPropagation(); toggle(false); trigger.focus(); }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = [...panel.querySelectorAll("button")];
      const i = all.indexOf(document.activeElement);
      all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length].focus();
    }
  });
  const outside = (e) => {
    if (!box.isConnected) { document.removeEventListener("click", outside, true); return; }
    if (open && !box.contains(e.target)) toggle(false);
  };
  document.addEventListener("click", outside, true);
  return box;
}

// ------------------------------------------------------------------ fields
/** A labelled field: the label always shows above, help text and error under it. */
export function field({ label, input, help = "" }) {
  input.id = input.id || nextId("field");
  const helpEl = help ? h("p", { class: "field-help", id: nextId("help"), text: help }) : null;
  const errorEl = h("p", { class: "field-error", id: nextId("error") });
  input.setAttribute("aria-describedby", [helpEl && helpEl.id, errorEl.id].filter(Boolean).join(" "));
  return h("div", { class: "field" }, h("label", { for: input.id, text: label }), input, helpEl, errorEl);
}

/** Shows `message` under a field made by field() ("" clears it). */
export function setFieldError(fieldEl, message) {
  const errorEl = fieldEl.querySelector(".field-error");
  errorEl.replaceChildren(...(message ? [icon("alert", 20), h("span", { text: message })] : []));
  fieldEl.querySelector("input, select, textarea")?.setAttribute("aria-invalid", message ? "true" : "false");
}

/** A filter chip: selected shows the accent wash and a check, never colour alone. */
export function chip({ text, pressed = false, count, onClick }) {
  return h("button", { class: "chip", type: "button", "aria-pressed": String(pressed), onClick },
    pressed ? icon("check", 18) : null, text, count !== undefined ? h("span", { class: "chip-count", text: String(count) }) : null);
}

/**
 * − value +, with big round buttons; holding a button repeats. `text(n)` writes the value ("8 personnes").
 * Returns {el, set(n)}.
 */
export function stepper({ value, min = 1, max = 99, label, text = String, onChange }) {
  let n = value;
  const out = h("span", { class: "stepper-value", "aria-live": "polite" });
  const paint = () => { out.textContent = text(n); less.disabled = n <= min; more.disabled = n >= max; };
  const step = (d) => {
    const next = Math.min(max, Math.max(min, n + d));
    if (next === n) return;
    n = next;
    paint();
    onChange(n);
  };
  const button = (d, name, aria) => {
    const b = h("button", { class: "btn btn-secondary", type: "button", "aria-label": aria }, icon(name, 22));
    let timer = null;
    let repeated = false;
    const stop = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
    b.addEventListener("pointerdown", () => {
      repeated = false;
      timer = setTimeout(() => { repeated = true; timer = setInterval(() => step(d), 120); }, 450);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) b.addEventListener(ev, stop);
    b.addEventListener("click", () => { if (!repeated) step(d); repeated = false; });
    return b;
  };
  const less = button(-1, "minus", `${label} : un de moins`);
  const more = button(1, "plus", `${label} : un de plus`);
  paint();
  return { el: h("div", { class: "stepper", role: "group", "aria-label": label }, less, out, more), set: (v) => { n = v; paint(); } };
}

/** A screen with nothing to show: a line drawing, one sentence, one button. */
export function emptyState({ icon: name, title, text, action = null }) {
  return h("div", { class: "empty-state" },
    icon(name, 64), h("h2", { text: title }), text ? h("p", { text }) : null, action);
}

// ----------------------------------------------------------------- waiting
/** Waiting words, with a band of light sweeping across them (after 300 ms, so quick answers never flash). */
export function waitingText(text, tag = "p") {
  return h(tag, { class: "wait", role: "status" }, h("span", { class: "shimmer", text }));
}

/** Grey card shapes while the book loads: a photo block and two text bars each. */
export function skeletonCards(n = 6) {
  return Array.from({ length: n }, () => h("div", { class: "card skel-card wait", "aria-hidden": "true" },
    h("span", { class: "skel skel-photo" }), h("span", { class: "skel skel-line" }), h("span", { class: "skel skel-line short" })));
}

/** Disable `button` while `task` runs, so a double tap cannot send twice; it shows a spinner meanwhile. */
export async function busy(button, task) {
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try { return await task(); } finally { button.disabled = false; button.removeAttribute("aria-busy"); }
}

/** A "show the password" checkbox that switches every given password field between hidden and readable. */
export function showPasswordToggle(...inputs) {
  const id = nextId("show-pw");
  const box = h("input", { type: "checkbox", id,
    onChange: (e) => { for (const input of inputs) input.type = e.target.checked ? "text" : "password"; } });
  return h("label", { class: "check", for: id }, box,
    h("span", { text: inputs.length > 1 ? "Afficher les mots de passe" : "Afficher le mot de passe" }));
}

// ------------------------------------------------------------------- theme
// "auto" follows the device; "light" and "dark" are a choice kept on this device
export const THEMES = [["auto", "Automatique"], ["light", "Clair"], ["dark", "Sombre"]];
const THEME_KEY = "mamarmiton.theme";
const deviceDark = window.matchMedia("(prefers-color-scheme: dark)");

export function isDark() {
  const set = document.documentElement.dataset.theme;
  return set ? set === "dark" : deviceDark.matches;
}

export function themeChoice() {
  return document.documentElement.dataset.theme || "auto";
}

function applyThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", isDark() ? "#120D0B" : "#2B201C");
}

export function setTheme(choice) {
  if (choice === "light" || choice === "dark") document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
  try {
    if (choice === "light" || choice === "dark") localStorage.setItem(THEME_KEY, choice);
    else localStorage.removeItem(THEME_KEY);
  } catch { /* private mode */ }
  applyThemeColor();
}

export function initTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
  } catch { /* ignore */ }
  applyThemeColor();
  deviceDark.addEventListener("change", applyThemeColor);
}

export { append };
