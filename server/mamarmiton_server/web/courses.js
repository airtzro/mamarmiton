// The shopping list ("Courses"): the logic is in shopping.js; this file keeps the list (one per
// account) on the server and a copy in localStorage, so it is the same on every device and still
// works offline, and draws the view.
//
// Sync: every change is saved on the device at once and sent shortly after (PUT /shopping with the
// version it started from). If another device saved in between, the server answers 409 with its
// list; both are merged (mergeShopping) and sent again. With no pending change, the device just
// fetches the server's list on each refresh. The copy on the device is removed at sign-out.
import { api } from "./api.js";
import { servingsText } from "./quantities.js";
import { h, icon, clear } from "./dom.js";
import { getRecipe, state } from "./state.js";
import { confirmDialog, openDialog, toast } from "./ui.js";
import { hit, logAisleMove, unlogAisleMove } from "./usage.js";
import {
  AISLES, addExtra, addRecipe, aisleOf, buildList, foldName, groupByAisle, isEmptyState, mergeShopping, newState,
  prune, removeRecipe, replaceState, servingsOf, setAisle, setChecked, stateFromDict, stateToDict, toText, clearState,
  itemLabel,
} from "./shopping.js";

const keyOf = (username) => `mamarmiton:courses:${username}`;
const PUSH_DELAY_MS = 800;   // a burst of taps (ticking several lines) becomes one send
let cache = null;   // {user, list, version, base, dirty}: version / base = the server list last seen

function username() { return state.me && state.me.username; }

function load(user = username()) {
  if (cache && cache.user === user) return cache;
  let list = newState(), version = 0, base = null, dirty = false;
  try {
    const raw = localStorage.getItem(keyOf(user));
    if (raw) {
      const data = JSON.parse(raw);
      list = stateFromDict(data);
      const sync = data && typeof data.sync === "object" && data.sync ? data.sync : null;
      if (sync && Number.isInteger(sync.version)) ({ version, base = null, dirty = false } = sync);
      else dirty = !isEmptyState(list);   // a list from before the server kept it: send it once
    }
  } catch { /* storage unavailable or damaged: start empty, the server's copy arrives with the sync */ }
  cache = { user, list, version, base, dirty };
  return cache;
}

function writeLocal(c) {
  try {
    localStorage.setItem(keyOf(c.user), JSON.stringify({ ...stateToDict(c.list),
      sync: { version: c.version, base: c.base, dirty: c.dirty } }));
  } catch { /* private mode: the list lives until the page closes (and on the server) */ }
}

export function loadShopping(user = username()) { return load(user).list; }

/** Save a change made on this device, and send it to the server shortly. */
export function saveShopping() {
  if (!cache) return;
  cache.dirty = true;
  writeLocal(cache);
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => { void syncShopping(); }, PUSH_DELAY_MS);
}
let pushTimer = 0;

/** Forget the list of this user on this device (sign-out). The server keeps it. */
export function clearShopping(user) {
  if (cache && cache.user === user) { cache = null; clearTimeout(pushTimer); }
  try { localStorage.removeItem(keyOf(user)); } catch { /* ignore */ }
}

const payload = (list) => { const { version, ...rest } = stateToDict(list); void version; return rest; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let running = null, again = false;
/** Bring the device and the server in line. Never throws (offline: the change waits on the device).
 * Fires "mamarmiton:shopping" when the list changed because of another device. */
export function syncShopping() {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do {
        again = false;
        if (await syncOnce()) window.dispatchEvent(new Event("mamarmiton:shopping"));
      } while (again);
    } catch { /* offline or signed out: the next refresh tries again */ }
  })().finally(() => { running = null; });
  return running;
}

async function syncOnce() {
  const c = cache && cache.user === username() ? cache : (username() ? load() : null);
  if (!c) return false;
  if (!c.dirty) {
    const remote = await api.getShopping();
    if (cache !== c || c.dirty || remote.version === c.version) return false;   // signed out, edited meanwhile, or nothing new
    replaceState(c.list, stateFromDict(remote.list));
    Object.assign(c, { version: remote.version, base: remote.list });
    writeLocal(c);
    return true;
  }
  let changed = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const sent = payload(c.list);
    try {
      const saved = await api.putShopping(sent, c.version);
      if (cache !== c) return false;
      Object.assign(c, { version: saved.version, base: saved.list, dirty: !same(payload(c.list), sent) });
      writeLocal(c);
      return changed;
    } catch (e) {
      if (e.status !== 409 || !e.detail || !e.detail.current || cache !== c) throw e;
      const remote = e.detail.current;   // another device saved first: keep both sets of changes
      replaceState(c.list, stateFromDict(mergeShopping(c.base, payload(c.list), remote.list)));
      Object.assign(c, { version: remote.version, base: remote.list });
      writeLocal(c);
      changed = true;
    }
  }
  return changed;
}

export const servingsInList = (id) => servingsOf(loadShopping(), id);

export function addRecipeToShopping(recipe, servings) {
  addRecipe(loadShopping(), recipe.id, servings);
  saveShopping();
}

function selection(list) {
  return list.recipes.map((e) => ({ recipe: getRecipe(e.id), servings: e.servings })).filter((s) => s.recipe);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to the old way */ }
  try {
    const area = h("textarea", { class: "sr-only", "aria-hidden": "true", tabindex: "-1" });
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch { return false; }
}

export function renderCourses(main) {
  hit("shopping_open");
  const list = loadShopping();
  const listBox = h("div", { class: "stack courses-list" });
  const input = h("input", { type: "text", id: "extra-item", class: "grow", autocomplete: "off", placeholder: "Ajouter un article (papier absorbant…)", "aria-label": "Nouvel article" });
  const form = h("form", { class: "row courses-add", onSubmit: (e) => {
    e.preventDefault();
    if (addExtra(list, input.value)) { input.value = ""; saveShopping(); draw(); }
    input.focus();
  } }, input, h("button", { class: "btn btn-primary", type: "submit" }, icon("plus", 20), h("span", { text: "Ajouter" })));

  const currentText = () => {
    const items = buildList(selection(list), list.aisles);
    return toText(items, list.checked, list.extras);
  };
  const copyBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: async () => {
    hit("shopping_copy_or_print");
    const ok = await copyText(currentText());
    toast(ok ? "Liste copiée." : "Impossible de copier la liste.", ok ? "ok" : "error");
  } }, icon("copy", 20), h("span", { class: "btn-label", text: "Copier" }));
  const shareBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: async () => {
    hit("shopping_copy_or_print");
    const text = currentText();
    if (typeof navigator.share === "function") {
      try { await navigator.share({ title: "Liste de courses", text }); return; } catch (e) { if (e && e.name === "AbortError") return; }
    }
    toast((await copyText(text)) ? "Liste copiée." : "Impossible de partager la liste.", "info");
  } }, icon("share", 20), h("span", { class: "btn-label", text: "Partager" }));
  const clearBtn = h("button", { class: "btn btn-danger", type: "button", onClick: async () => {
    const ok = await confirmDialog({ title: "Vider la liste de courses ?", danger: true, confirmText: "Vider",
      message: "Les recettes, les articles ajoutés et les cases cochées seront effacés." });
    if (!ok) return;
    clearState(list); saveShopping(); draw();
  } }, icon("trash", 20), h("span", { class: "btn-label", text: "Vider" }));

  function recipeRow(entry) {
    const recipe = getRecipe(entry.id);
    const set = (n) => { addRecipe(list, entry.id, n); saveShopping(); draw(); };
    return h("li", { class: "list-row courses-recipe" },
      h("a", { class: "grow", href: `#/r/${entry.id}`, text: recipe ? recipe.nom : "Recette indisponible" }),
      h("div", { class: "stepper small", role: "group", "aria-label": `Quantité pour ${recipe ? recipe.nom : "cette recette"}` },
        h("button", { class: "btn btn-icon btn-secondary", type: "button", "aria-label": "Moins", disabled: entry.servings <= 1, onClick: () => set(entry.servings - 1) }, icon("minus")),
        h("output", { class: "stepper-value", text: servingsText(entry.servings, recipe?.pour_unite, true) }),
        h("button", { class: "btn btn-icon btn-secondary", type: "button", "aria-label": "Plus", disabled: entry.servings >= 99, onClick: () => set(entry.servings + 1) }, icon("plus"))),
      h("button", { class: "btn btn-icon btn-ghost", type: "button", "aria-label": `Retirer ${recipe ? recipe.nom : "la recette"} de la liste`,
        onClick: () => { removeRecipe(list, entry.id); saveShopping(); draw(); } }, icon("close")));
  }

  function checkRow(label, done, onToggle, extra = null, note = "") {
    const box = h("input", { type: "checkbox", checked: done, onChange: (e) => { row.classList.toggle("is-done", e.target.checked); onToggle(e.target.checked); } });
    const row = h("li", { class: `shop-row${done ? " is-done" : ""}` },
      h("label", {}, box, h("span", { class: "shop-text" }, h("span", { class: "shop-label", text: label }), note ? h("span", { class: "shop-note muted", text: note }) : null)),
      extra);
    return row;
  }

  // ------------------------------------------------ moving an item to another aisle
  // Drag the grip (mouse, finger or pen: pointer events, since HTML drag and drop does not work on
  // phones) onto an aisle section or onto the tray of all aisles; a tap or Enter opens a picker.
  function moveTo(item, aisle) {
    if (aisle === item.aisle) return;
    const key = foldName(item.source);
    const before = Object.hasOwn(list.aisles, key) ? list.aisles[key] : null;
    const automatic = aisleOf(item.source);
    setAisle(list.aisles, item.source, aisle);
    saveShopping();
    hit("shopping_aisle_change");
    logAisleMove(key, automatic, aisle);
    draw();
    toast(`« ${item.name} » est maintenant dans ${aisle}.`, "ok", { text: "Annuler", onClick: () => {
      if (before === null) delete list.aisles[key]; else list.aisles[key] = before;
      unlogAisleMove(key, aisle);   // a slip is not a correction (unless it was already sent)
      saveShopping(); draw();
    } });
  }

  function pickAisle(item) {
    openDialog({
      title: `Rayon de « ${item.name} »`,
      build: (close) => h("div", { class: "stack" },
        h("div", { class: "aisle-picker" }, AISLES.map((aisle) => h("button", {
          class: `btn btn-secondary${aisle === item.aisle ? " is-on" : ""}`, type: "button",
          "aria-pressed": String(aisle === item.aisle), text: aisle,
          onClick: () => { close(); moveTo(item, aisle); } }))),
        h("p", { class: "muted", text: "Astuce : vous pouvez aussi faire glisser l'article avec la poignée ⠿. Ce choix est retenu pour vos prochaines listes." })),
    });
  }

  const tray = h("div", { class: "aisle-tray", hidden: true, "aria-hidden": "true" },
    AISLES.map((aisle) => h("div", { class: "aisle-chip", "data-aisle": aisle, text: aisle })));
  let drag = null;   // {item, row, ghost, id, x, y, dx, dy, moved, target}
  let swallowClick = false;

  function dropTargetAt(x, y) {
    const el = document.elementFromPoint(x, y);
    const zone = el && el.closest("[data-aisle]");
    return zone && (listBox.contains(zone) || tray.contains(zone)) ? zone.dataset.aisle : null;
  }

  function highlight(aisle) {
    for (const zone of [...listBox.querySelectorAll("[data-aisle]"), ...tray.children]) {
      zone.classList.toggle("is-drop-target", zone.dataset.aisle === aisle && aisle !== drag?.item.aisle);
    }
  }

  function endDrag() {
    if (!drag) return;
    drag.ghost?.remove();
    drag.row.classList.remove("is-dragging");
    tray.hidden = true;
    document.body.classList.remove("is-sorting");
    highlight(null);
    drag = null;
  }

  function grip(item, row) {
    const button = h("button", { class: "btn btn-icon btn-ghost shop-grip", type: "button",
      "aria-label": `Changer le rayon de ${item.name} (${item.aisle})`, title: "Faire glisser vers un autre rayon",
      onClick: () => { if (swallowClick) { swallowClick = false; return; } pickAisle(item); },
      onPointerdown: (e) => {
        if (e.button !== 0 || drag) return;
        const box = row.getBoundingClientRect();
        drag = { item, row, ghost: null, id: e.pointerId, x: e.clientX, y: e.clientY,
          dx: e.clientX - box.left, dy: e.clientY - box.top, moved: false, target: null };
        try { button.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone: no capture, the drag still works */ }
      },
      onPointermove: (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        if (!drag.moved) {
          if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;   // still a tap
          drag.moved = true;
          const box = row.getBoundingClientRect();
          drag.ghost = row.cloneNode(true);
          drag.ghost.className = "shop-row shop-ghost";
          drag.ghost.style.width = `${box.width}px`;
          document.body.append(drag.ghost);
          row.classList.add("is-dragging");
          document.body.classList.add("is-sorting");
          tray.hidden = false;
        }
        drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px)`;
        drag.target = dropTargetAt(e.clientX, e.clientY);
        highlight(drag.target);
      },
      onPointerup: (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const { item: moved, target, moved: dragged } = drag;
        endDrag();
        if (!dragged) return;   // the click that follows opens the picker
        swallowClick = true;
        setTimeout(() => { swallowClick = false; }, 0);
        if (target) moveTo(moved, target);
      },
      onPointercancel: endDrag,
      onKeydown: (e) => { if (e.key === "Escape" && drag) { e.preventDefault(); endDrag(); } },
    }, icon("grip", 22));
    return button;
  }

  function draw() {
    endDrag();
    if (state.entries.size) {   // recipes deleted since: forget them (nothing to compare with before the first sync)
      const items0 = buildList(selection(list));
      prune(list, new Set(state.entries.keys()), new Set(items0.map((i) => i.key)));
    }
    const items = buildList(selection(list), list.aisles);
    const open = items.filter((i) => !list.checked.has(i.key)).length + list.extras.filter((e) => !e.done).length;
    const empty = !list.recipes.length && !list.extras.length;
    clear(listBox);
    if (empty) {
      listBox.append(h("div", { class: "empty card pad" },
        h("p", { class: "serif", text: "Votre liste de courses est vide." }),
        h("p", { class: "muted", text: "Ouvrez une recette et touchez « Ajouter aux courses » : les quantités sont additionnées et rangées par rayon." }),
        h("a", { class: "btn btn-primary", href: "#/" }, "Voir les recettes")));
    } else {
      if (list.recipes.length) {
        listBox.append(h("section", { class: "card pad" }, h("h2", { class: "serif", text: "Recettes" }),
          h("ul", { class: "plain-list" }, list.recipes.map(recipeRow))));
      }
      for (const [aisle, group] of groupByAisle(items)) {
        listBox.append(h("section", { class: "card pad aisle-section", "data-aisle": aisle }, h("h2", { class: "serif", text: aisle }),
          h("ul", { class: "shopping" }, group.map((item) => {
            const row = checkRow(itemLabel(item), list.checked.has(item.key), (on) => { setChecked(list, item.key, on); saveShopping(); }, null,
              item.recipes.join(", "));
            row.append(grip(item, row));
            return row;
          }))));
      }
      if (list.extras.length) {
        listBox.append(h("section", { class: "card pad" }, h("h2", { class: "serif", text: "Autres articles" }),
          h("ul", { class: "shopping" }, list.extras.map((extra, i) =>
            checkRow(extra.text, extra.done, (on) => { extra.done = on; saveShopping(); },
              h("button", { class: "btn btn-icon btn-ghost", type: "button", "aria-label": `Retirer ${extra.text}`,
                onClick: () => { list.extras.splice(i, 1); saveShopping(); draw(); } }, icon("close", 20)))))));
      }
      if (!items.length && !list.extras.length) listBox.append(h("p", { class: "muted", text: "Les recettes choisies n'ont aucun ingrédient." }));
    }
    counter.textContent = empty ? "" : `${open} article${open > 1 ? "s" : ""} à acheter`;
    for (const b of [copyBtn, shareBtn, clearBtn]) b.disabled = empty;
  }

  const counter = h("p", { class: "muted", "aria-live": "polite" });
  document.title = "Courses · Mamarmiton";
  clear(main).append(h("div", { class: "container courses" },
    h("div", { class: "detail-bar" },
      h("a", { class: "btn btn-ghost", href: "#/" }, icon("back", 20), h("span", { text: "Toutes les recettes" })),
      h("div", { class: "actions" }, copyBtn, shareBtn, clearBtn)),
    h("h1", { class: "serif", text: "Courses" }), counter, form, listBox, tray));
  draw();
  return { update: draw };
}
