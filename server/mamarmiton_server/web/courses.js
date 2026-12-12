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
import { actionMenu, emptyState, field, openSheet, stepper, toast, undoable } from "./ui.js";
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
  const recipesBox = h("section", { class: "card pad stack courses-recipes" });
  const itemsBox = h("div", { class: "stack courses-items" });
  const extrasBox = h("section", { class: "card pad stack courses-extras" });
  const counter = h("p", { class: "muted", "aria-live": "polite" });

  const input = h("input", { type: "text", autocomplete: "off", placeholder: "ex. Papier absorbant" });
  const addField = field({ label: "Ajouter un article", input });
  const form = h("form", { class: "courses-add", onSubmit: (e) => {
    e.preventDefault();
    if (addExtra(list, input.value)) { input.value = ""; saveShopping(); draw(); }
    input.focus();
  } }, addField, h("button", { class: "btn btn-secondary", type: "submit" }, icon("plus", 20), h("span", { text: "Ajouter" })));

  const currentText = () => toText(buildList(selection(list), list.aisles), list.checked, list.extras);
  async function copyList() {
    hit("shopping_copy_or_print");
    const ok = await copyText(currentText());
    toast(ok ? "Liste copiée." : "Impossible de copier la liste.", ok ? "ok" : "error");
  }
  async function shareList() {
    hit("shopping_copy_or_print");
    const text = currentText();
    if (typeof navigator.share === "function") {
      try { await navigator.share({ title: "Liste de courses", text }); return; } catch (e) { if (e && e.name === "AbortError") return; }
    }
    toast((await copyText(text)) ? "Liste copiée." : "Impossible de partager la liste.", "info");
  }

  /** Apply `change` at once and keep a copy of the list, which "Annuler" puts back (and syncs again). */
  function undoableChange(message, change) {
    const before = stateFromDict(JSON.parse(JSON.stringify(stateToDict(list))));
    change();
    saveShopping();
    draw();
    undoable(message, { undo: () => { replaceState(list, before); saveShopping(); draw(); } });
  }

  const more = actionMenu({ label: "Plus", title: "La liste de courses", items: [
    { icon: "copy", text: "Copier", onClick: copyList },
    { icon: "share", text: "Partager", onClick: shareList },
    { icon: "trash", text: "Vider", danger: true,
      onClick: () => undoableChange("Liste de courses vidée.", () => clearState(list)) },
  ] });

  function recipeRow(entry) {
    const recipe = getRecipe(entry.id);
    const name = recipe ? recipe.nom : "Recette indisponible";
    const servings = stepper({ value: entry.servings, min: 1, max: 99, label: `Quantité pour ${name}`,
      text: (n) => servingsText(n, recipe?.pour_unite, true),
      onChange: (n) => { addRecipe(list, entry.id, n); saveShopping(); drawItems(); } });
    return h("li", { class: "courses-recipe" },
      h("a", { class: "grow", href: `#/r/${entry.id}`, text: name }),
      servings.el,
      h("button", { class: "btn btn-ghost", type: "button", "aria-label": `Retirer ${name} de la liste`,
        onClick: () => undoableChange(`« ${name} » retirée de la liste.`, () => removeRecipe(list, entry.id)) },
      icon("close", 20), "Retirer"));
  }

  // a ticked line fades and goes to the bottom of its group; an unticked one comes back above the ticked ones
  function placeRow(row, done) {
    const group = row.parentElement;
    const firstDone = [...group.children].find((r) => r !== row && r.classList.contains("is-done"));
    if (done || !firstDone) group.append(row); else firstDone.before(row);
  }

  function checkRow(label, done, onToggle, extra = null, note = "") {
    const box = h("input", { type: "checkbox", checked: done, onChange: (e) => {
      row.classList.toggle("is-done", e.target.checked);
      placeRow(row, e.target.checked);
      onToggle(e.target.checked);
      updateCounter();
    } });
    const row = h("li", { class: `shop-row${done ? " is-done" : ""}` },
      h("label", {}, box, h("span", { class: "shop-text" }, h("span", { class: "shop-label", text: label }), note ? h("span", { class: "shop-note", text: note }) : null)),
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
    openSheet({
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
    return zone && (itemsBox.contains(zone) || tray.contains(zone)) ? zone.dataset.aisle : null;
  }

  function highlight(aisle) {
    for (const zone of [...itemsBox.querySelectorAll("[data-aisle]"), ...tray.children]) {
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

  // ------------------------------------------------ drawing
  const openCount = (items) => items.filter((i) => !list.checked.has(i.key)).length + list.extras.filter((e) => !e.done).length;
  const isEmpty = () => !list.recipes.length && !list.extras.length;
  const doneLast = (rows, isDone) => [...rows.filter((r) => !isDone(r)), ...rows.filter(isDone)];

  function updateCounter() {
    const items = buildList(selection(list), list.aisles);
    const open = openCount(items);
    counter.textContent = isEmpty() ? "" : `${open} article${open > 1 ? "s" : ""} à acheter`;
  }

  function drawItems() {
    endDrag();
    const items = buildList(selection(list), list.aisles);
    clear(itemsBox);
    for (const [aisle, group] of groupByAisle(items)) {
      const rows = doneLast(group, (item) => list.checked.has(item.key)).map((item) => {
        const row = checkRow(itemLabel(item), list.checked.has(item.key), (on) => { setChecked(list, item.key, on); saveShopping(); }, null,
          item.recipes.join(", "));
        row.append(grip(item, row));
        return row;
      });
      itemsBox.append(h("section", { class: "card pad stack aisle-section", "data-aisle": aisle },
        h("h2", { text: aisle }), h("ul", { class: "shopping" }, rows)));
    }
    if (list.recipes.length && !items.length) itemsBox.append(h("p", { class: "muted", text: "Les recettes choisies n'ont aucun ingrédient." }));
    updateCounter();
  }

  function drawExtras() {
    const indexed = list.extras.map((extra, i) => ({ extra, i }));
    const rows = doneLast(indexed, ({ extra }) => extra.done).map(({ extra, i }) =>
      checkRow(extra.text, extra.done, (on) => { extra.done = on; saveShopping(); },
        h("button", { class: "btn btn-icon btn-ghost", type: "button", "aria-label": `Retirer ${extra.text}`,
          onClick: () => { list.extras.splice(i, 1); saveShopping(); draw(); } }, icon("close", 20))));
    clear(extrasBox).append(h("h2", { text: "Autres articles" }), form, rows.length ? h("ul", { class: "shopping" }, rows) : null);
  }

  function drawRecipes() {
    recipesBox.hidden = !list.recipes.length;
    clear(recipesBox).append(h("h2", { text: "Recettes" }), h("ul", { class: "courses-recipe-list" }, list.recipes.map(recipeRow)));
  }

  function draw() {
    if (state.entries.size) {   // recipes deleted since: forget them (nothing to compare with before the first sync)
      const items0 = buildList(selection(list));
      prune(list, new Set(state.entries.keys()), new Set(items0.map((i) => i.key)));
    }
    drawItems();
    drawExtras();
    drawRecipes();
    emptyBox.hidden = !isEmpty();
    more.querySelector("button").disabled = isEmpty();
  }

  const emptyBox = h("div", { class: "card" }, emptyState({ icon: "cart", title: "Votre liste de courses est vide",
    text: "Ouvrez une recette et touchez « Ajouter aux courses » : les quantités sont additionnées et rangées par rayon.",
    action: h("a", { class: "btn btn-primary", href: "#/" }, "Voir les recettes") }));
  document.title = "Courses · Mamarmiton";
  clear(main).append(h("div", { class: "container narrow courses" },
    h("div", { class: "row between wrap" }, h("h1", { text: "Courses" }), more),
    counter, emptyBox, itemsBox, extrasBox, recipesBox, tray));
  draw();
  return { update: draw };
}
