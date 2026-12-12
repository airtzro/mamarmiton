// Small pieces shared by the account screens, the sign-in card and the sheets they open.
import { h, icon } from "./dom.js";
import { waitingText } from "./ui.js";

/** Shows `message` (icon and words) in a form's error line; "" clears it. */
export function setFormError(el, message) {
  el.replaceChildren(...(message ? [icon("alert", 20), h("span", { text: message })] : []));
}

/** An empty error line for the whole form, read out as soon as it fills. */
export const formError = () => h("p", { class: "form-error", role: "alert" });

/**
 * A choice of one among a few words, as chips: tapping one applies it at once. `onPick(value)` runs on
 * every tap; the check shows which is chosen, so the state never rests on colour alone.
 */
export function chipChoice({ options, value, label, onPick }) {
  const buttons = options.map(([id, text]) => h("button", {
    class: "chip", type: "button", "aria-pressed": String(id === value),
    onClick: () => {
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(options[i][0] === id)));
      onPick(id);
    } }, icon("check", 18), text));
  return h("div", { class: "chip-row choice", role: "group", "aria-label": label }, buttons);
}

/**
 * The button of a sign-in or sign-up form: its label, and the words shown (shimmering) while the
 * request runs. Both labels share one grid cell, so `busy()` keeps the button's width.
 */
export function submitButton(label, pending) {
  return h("button", { class: "btn btn-primary btn-big btn-block login-submit", type: "submit" },
    h("span", { class: "login-idle", text: label }),
    h("span", { class: "login-pending shimmer", "aria-hidden": "true", text: pending }));
}

/** What a sheet shows while its list is on the way: the words, and grey bars where the rows will be. */
export function loadingRows(n = 3) {
  return h("div", { class: "stack", "aria-busy": "true" }, waitingText("Chargement…"),
    Array.from({ length: n }, () => h("span", { class: "skel skel-line wait", "aria-hidden": "true" })));
}
