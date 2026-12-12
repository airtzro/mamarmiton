import { api } from "./api.js";
import { hit } from "./usage.js";
import { h, icon, clear } from "./dom.js";
import { allRecipes, applyEntry, canEdit, getRecipe, newId, photos, saveRecipe, setFavorite, state, sync } from "./state.js";
import { COMMON_UNITS, joinAmountUnit, servingsText, splitAmountUnit } from "./quantities.js";
import { COOKING_TYPES, DISH_TYPES, MAX_TAGS, MAX_TAG_LEN, fold, normalizeTags, tagCounts } from "./search.js";
import { ingredientNames } from "./shopping.js";
import { busy, confirmSheet, field, openSheet, setFieldError, stepper, toast } from "./ui.js";

const MAX_SUGGESTED_INGREDIENTS = 400;

const stripStepNumber = (line) =>
  line.replace(/^\s*(?:[ée]tape\s*)?\d{1,2}\s*[).:\-–]\s*|^\s*[-•*]\s*/i, "").trim();

/** "1 h 30", "1h30", "45" -> minutes (same idea as models.parse_minutes). */
export function parseMinutes(value) {
  const text = String(value ?? "").normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase().replace(",", ".").trim();
  if (!text) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*h(?:eures?|rs?)?\s*(?:et\s*)?(\d+)?\s*(?:min(?:utes?)?|mn)?$/.exec(text);
  if (m) return Math.round(Number(m[1]) * 60) + Number(m[2] || 0);
  const n = /\d+(?:\.\d+)?/.exec(text);
  return n ? Math.round(Number(n[0])) : 0;
}

function select(options, value) {
  return h("select", {}, options.map((o) => h("option", { value: o, text: o, selected: o === value })));
}

let rowUid = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");

// ------------------------------------------------------------ the two versions of a recipe
function summaryOf(recipe) {
  const ings = (recipe.ingredients || []).map((i) => (i["quantité"] ? `${i["quantité"]} ${i.nom}` : i.nom));
  return h("div", { class: "stack small" },
    h("p", { class: "t-heading", text: recipe.nom || "Recette sans nom" }),
    h("p", { class: "muted", text: `${recipe.type_plat || ""} · ${recipe.type_cuisson || ""} · préparation ${recipe.temps || 0} min · cuisson ${recipe.temps_cuisson || 0} min · ${servingsText(recipe.pour || 0, recipe.pour_unite, true)}` }),
    h("h4", { text: "Ingrédients" }), ings.length ? h("ul", {}, ings.map((t) => h("li", { text: t }))) : h("p", { class: "muted", text: "Aucun." }),
    h("h4", { text: "Étapes" }), (recipe.etapes || []).length ? h("ol", {}, recipe.etapes.map((t) => h("li", { text: t }))) : h("p", { class: "muted", text: "Aucune." }),
    recipe.notes ? [h("h4", { text: "Notes" }), h("p", { text: recipe.notes })] : null);
}

/** Show both versions of a recipe; resolves "mine" | "theirs" | "cancel". */
function askConflict(mine, current) {
  return new Promise((resolve) => {
    let answer = "cancel";
    openSheet({
      title: "Cette recette a changé", wide: true, onClose: () => resolve(answer),
      build: () => h("div", { class: "stack" },
        h("p", { text: "Quelqu'un d'autre a enregistré cette recette pendant que vous la modifiiez. Quelle version voulez-vous garder ?" }),
        h("div", { class: "editor-compare" },
          h("section", { class: "card pad stack" }, h("h3", { text: "Ma version" }), summaryOf(mine)),
          h("section", { class: "card pad stack" }, h("h3", { text: "Version enregistrée" }), summaryOf(current.recipe)))),
      actions: (close) => {
        const pick = (value) => () => { answer = value; close(); };
        return [
          h("button", { class: "btn btn-secondary", type: "button", onClick: pick("cancel"), text: "Je décide plus tard" }),
          h("button", { class: "btn btn-secondary", type: "button", onClick: pick("theirs"), text: "Garder la version enregistrée" }),
          h("button", { class: "btn btn-primary", type: "button", onClick: pick("mine"), text: "Garder ma version" }),
        ];
      },
    });
  });
}

// ------------------------------------------------------------ rows that can be reordered
/**
 * A list of rows (ingredients, steps) that can be moved by the grip (mouse, finger or pen) or, for the
 * keyboard and screen readers, with "Monter" and "Descendre". `name` words the buttons ("ingrédient"),
 * `announce(text)` tells the screen reader where a row went, `fallback()` is what takes the focus
 * when the last row is removed. `add({content, first, data, label, onNumber})` puts a row in.
 */
function reorderable({ name, announce, fallback }) {
  const box = h("ul", { class: "editor-rows" });
  const byRow = new Map();   // <li> -> entry
  const entries = () => [...box.children].map((li) => byRow.get(li));
  let dragged = null;

  function refresh() {
    entries().forEach((entry, i, all) => {
      entry.up.disabled = i === 0;
      entry.down.disabled = i === all.length - 1;
      for (const [button, text] of [[entry.up, "Monter"], [entry.down, "Descendre"], [entry.gone, "Retirer"]]) {
        button.setAttribute("aria-label", `${text} (${name} ${i + 1})`);
      }
      if (entry.onNumber) entry.onNumber(i + 1);
    });
  }

  function said(entry) {
    const all = entries();
    const label = entry.label();
    announce(`${name[0].toUpperCase()}${name.slice(1)} ${label ? `« ${label} »` : ""} : position ${all.indexOf(entry) + 1} sur ${all.length}.`);
  }

  function move(entry, delta) {
    const sibling = delta < 0 ? entry.row.previousElementSibling : entry.row.nextElementSibling;
    if (!sibling) return;
    if (delta < 0) sibling.before(entry.row); else sibling.after(entry.row);
    refresh();
    said(entry);
    // a moved row can now be first or last: keep the focus on a button that still works
    const [wanted, other] = delta < 0 ? [entry.up, entry.down] : [entry.down, entry.up];
    (wanted.disabled ? other : wanted).focus();
  }

  function remove(entry) {
    const index = entries().indexOf(entry);
    entry.row.remove();
    byRow.delete(entry.row);
    refresh();
    const rest = entries();
    (rest[Math.min(index, rest.length - 1)]?.first ?? fallback()).focus();
  }

  // dragging: the row follows the pointer by changing places with the row under it
  box.addEventListener("pointermove", (e) => {
    if (!dragged) return;
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest(".editor-row");
    if (!over || over === dragged.row || !box.contains(over)) return;
    const box_ = over.getBoundingClientRect();
    const middle = box_.top + box_.height / 2;
    const after = over.compareDocumentPosition(dragged.row) & Node.DOCUMENT_POSITION_PRECEDING;
    if (after && e.clientY > middle) over.after(dragged.row);
    else if (!after && e.clientY < middle) over.before(dragged.row);
  });
  const drop = () => {
    if (!dragged) return;
    dragged.row.classList.remove("is-dragging");
    const entry = dragged;
    dragged = null;
    refresh();
    said(entry);
  };
  box.addEventListener("pointerup", drop);
  box.addEventListener("pointercancel", drop);

  function add({ content, first, data, label = () => "", onNumber = null }) {
    const button = (iconName, text, onClick) =>
      h("button", { class: "btn btn-ghost", type: "button", onClick }, icon(iconName, 20), text);
    const entry = { first, data, label, onNumber, up: button("up", "Monter", () => move(entry, -1)),
      down: button("down", "Descendre", () => move(entry, 1)), gone: button("close", "Retirer", () => remove(entry)) };
    const handle = h("span", { class: "editor-handle", "aria-hidden": "true", onPointerdown: (e) => {
      if (e.button !== 0) return;
      dragged = entry;
      entry.row.classList.add("is-dragging");
      box.setPointerCapture(e.pointerId);   // on the list: the grip moves with its row, and would lose the capture
    } }, icon("grip", 22));
    entry.row = h("li", { class: "editor-row" }, handle, h("div", { class: "editor-row-main" }, content),
      h("div", { class: "editor-row-actions" }, entry.up, entry.down, entry.gone));
    byRow.set(entry.row, entry);
    box.append(entry.row);
    refresh();
    return entry;
  }

  return { el: box, entries, add };
}

/**
 * Create (id = null) or edit a recipe. `done(id)` navigates away.
 * `draft` (new recipes only) prefills the form: {recipe, warnings, dishPhoto} from importlogic.draftFromImport.
 */
export function renderEditor(main, id, { done, cancel, draft = null }) {
  const existing = id ? getRecipe(id) : null;
  if (id && (!existing || !canEdit(existing))) { cancel(); return { update() {} }; }
  if (id) draft = null;
  // once saved or cancelled, navigating away must not ask "abandon changes?"
  let left = false;
  const doneRaw = done, cancelRaw = cancel;
  done = (rid) => { left = true; doneRaw(rid); };
  cancel = () => { left = true; cancelRaw(); };
  const entry = id ? state.entries.get(id) : null;
  const base = entry ? structuredClone(entry.recipe) : draft && draft.recipe.source ? { source: draft.recipe.source } : {};
  const init = existing || (draft ? draft.recipe : null);  // what the fields start with
  const recipeId = id || newId();
  document.title = `${id ? "Modifier" : "Nouvelle recette"} · Mamarmiton`;

  const error = h("p", { class: "form-error", role: "alert" });
  const announcer = h("p", { class: "sr-only", role: "status" });
  const announce = (text) => { announcer.textContent = text; };

  // ---- title and category
  const nom = h("input", { type: "text", maxlength: 200, value: init?.nom ?? "", placeholder: "ex. Gâteau au chocolat de mamie", autocomplete: "off", enterkeyhint: "next" });
  const nomField = field({ label: "Nom de la recette", input: nom, help: "Seul le nom est obligatoire. Le reste peut être complété plus tard." });
  nom.addEventListener("input", () => setFieldError(nomField, ""));
  const dish = select(DISH_TYPES, init?.type_plat ?? "Plat");
  const cooking = select(COOKING_TYPES, init?.type_cuisson ?? "Sans cuisson");
  const fav = h("input", { type: "checkbox", checked: existing?.favori ?? false });

  // ---- times and servings
  const prep = h("input", { type: "text", inputmode: "numeric", value: init?.temps ? String(init.temps) : "", placeholder: "ex. 20" });
  const cook = h("input", { type: "text", inputmode: "numeric", value: init?.temps_cuisson ? String(init.temps_cuisson) : "", placeholder: "ex. 45" });
  let servings = Math.min(99, Math.max(1, Math.trunc(Number(init?.pour)) || 4));
  const servingsStepper = stepper({ value: servings, min: 1, max: 99, label: "Nombre de portions", onChange: (n) => { servings = n; } });
  const unite = h("input", { type: "text", maxlength: 40, value: init?.pour_unite ?? "", placeholder: "personnes" });

  // ---- notes
  const notes = h("textarea", { rows: 4, maxlength: 20000, placeholder: "Un conseil, une variante, un souvenir…" });
  notes.value = init?.notes ?? "";
  const source = h("input", { type: "text", maxlength: 500, value: init?.source ?? base.source ?? "", placeholder: "ex. Mamie Jeanne, ou https://…", autocomplete: "off" });

  // ---- tags: type + Enter or comma adds a chip
  let tags = normalizeTags(init?.tags);
  const tagInput = h("input", { type: "text", maxlength: MAX_TAG_LEN * 3, placeholder: "ex. Noël", autocomplete: "off", enterkeyhint: "done" });
  const tagChips = h("div", { class: "chip-row" });
  const tagSuggest = h("div", { class: "chip-row", role: "group", "aria-label": "Étiquettes déjà utilisées" });
  const knownTags = tagCounts(allRecipes());
  function addTags(...names) {
    const before = tags.length;
    tags = normalizeTags([...tags, ...names]);
    if (tags.length > before) hit("tag_add");
    drawTags();
  }
  function drawTags() {
    clear(tagChips).append(...tags.map((t) => h("button", { class: "editor-tag is-on", type: "button",
      "aria-label": `Retirer l'étiquette ${t}`, onClick: () => { tags = tags.filter((x) => fold(x) !== fold(t)); drawTags(); } },
    `#${t}`, icon("close", 16))));
    const typed = fold(tagInput.value);
    const have = new Set(tags.map(fold));
    const options = knownTags.filter(({ tag }) => !have.has(fold(tag)) && fold(tag).includes(typed)).slice(0, 12);
    clear(tagSuggest).append(...options.map(({ tag }) => h("button", { class: "editor-tag", type: "button",
      onClick: () => { tagInput.value = ""; addTags(tag); } }, icon("plus", 16), tag)));
    tagInput.disabled = tags.length >= MAX_TAGS;
  }
  tagInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();  // Enter adds the tag, it must not submit the form
    const text = tagInput.value;
    tagInput.value = "";
    addTags(...text.split(","));
  });
  tagInput.addEventListener("input", () => {
    if (tagInput.value.includes(",")) {
      const done = tagInput.value.slice(0, tagInput.value.lastIndexOf(","));
      tagInput.value = tagInput.value.slice(tagInput.value.lastIndexOf(",") + 1).trimStart();
      addTags(...done.split(","));
    } else drawTags();
  });
  drawTags();

  // ---- ingredient rows (names suggested from the book's own, so the shopping list merges them)
  const units = h("datalist", { id: "units" }, COMMON_UNITS.map((u) => h("option", { value: u })));
  const names = h("datalist", { id: "ingredient-names" },
    ingredientNames(allRecipes()).slice(0, MAX_SUGGESTED_INGREDIENTS).map((n) => h("option", { value: n })));
  const ingredientList = reorderable({ name: "ingrédient", announce, fallback: () => addIngredientBtn });
  function addIngredient(ingredient, focus = false) {
    const [amountText, unitText] = ingredient ? splitAmountUnit(ingredient.quantite) : ["", ""];
    const name = h("input", { type: "text", list: "ingredient-names", placeholder: "ex. Farine", value: ingredient?.nom ?? "", autocomplete: "off", enterkeyhint: "next" });
    const amount = h("input", { type: "text", inputmode: "decimal", placeholder: "ex. 500", value: amountText, enterkeyhint: "next" });
    const unit = h("input", { type: "text", list: "units", placeholder: "unité", value: unitText, autocomplete: "off", enterkeyhint: "next" });
    const go = (next) => (e) => { if (e.key === "Enter") { e.preventDefault(); next(); } };
    name.addEventListener("keydown", go(() => amount.focus()));
    amount.addEventListener("keydown", go(() => unit.focus()));
    unit.addEventListener("keydown", go(() => addIngredient(null, true)));
    ingredientList.add({
      first: name, data: { name, amount, unit }, label: () => name.value.trim(),
      content: h("div", { class: "editor-ingredient" },
        field({ label: "Ingrédient", input: name }), field({ label: "Quantité", input: amount }), field({ label: "Unité", input: unit })),
    });
    if (focus) name.focus();
  }
  const addIngredientBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: () => addIngredient(null, true) }, icon("plus", 18), "Ajouter un ingrédient");
  for (const ing of init?.ingredients ?? []) addIngredient(ing);
  if (!ingredientList.entries().length) addIngredient(null);

  // ---- step rows
  const stepList = reorderable({ name: "étape", announce, fallback: () => addStepBtn });
  function addStep(text = "", focus = false) {
    const area = h("textarea", { rows: 2 });
    area.value = text;
    const stepField = field({ label: "Étape", input: area });
    const label = stepField.querySelector("label");
    stepList.add({ first: area, data: area, label: () => area.value.trim().slice(0, 40), content: stepField,
      onNumber: (n) => { label.textContent = `Étape ${n}`; } });
    if (focus) area.focus();
  }
  const addStepBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: () => addStep("", true) }, icon("plus", 18), "Ajouter une étape");
  for (const step of init?.etapes ?? []) addStep(step);
  if (!stepList.entries().length) addStep();

  // ---- photos: the picker, or image files dropped anywhere on the editor (desktop)
  const removedImages = new Set();
  const pending = [];  // {file, url}
  const photoGrid = h("div", { class: "photo-grid" });
  function drawPhotos() {
    clear(photoGrid);
    for (const img of existing?.images ?? []) {
      const gone = removedImages.has(img.id);
      const picture = h("img", { alt: "", class: "cover-img" });
      photos.get(recipeId, img.id).then((url) => { picture.src = url; }, () => {});
      photoGrid.append(h("div", { class: `photo${gone ? " is-removed" : ""}` }, picture,
        h("button", { class: "btn btn-small btn-secondary", type: "button",
          onClick: () => { if (gone) removedImages.delete(img.id); else removedImages.add(img.id); drawPhotos(); },
          text: gone ? "Garder" : "Retirer" })));
    }
    pending.forEach((p, i) => {
      photoGrid.append(h("div", { class: "photo" }, h("img", { alt: "", class: "cover-img", src: p.url }),
        h("button", { class: "btn btn-small btn-secondary", type: "button",
          onClick: () => { URL.revokeObjectURL(p.url); pending.splice(i, 1); drawPhotos(); }, text: "Retirer" })));
    });
  }
  function addPhotos(files) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (images.length < files.length) toast("Seules les photos peuvent être ajoutées ici.", "info");
    for (const file of images) pending.push({ file, url: URL.createObjectURL(file) });
    drawPhotos();
  }
  const pick = (capture) => {
    const input = h("input", { type: "file", accept: "image/*", class: "sr-only", tabindex: "-1", "aria-hidden": "true", multiple: !capture });
    if (capture) input.setAttribute("capture", "environment");
    input.addEventListener("change", () => { const files = [...input.files]; input.value = ""; addPhotos(files); });
    return input;
  };
  const cameraInput = pick(true), libraryInput = pick(false);
  // the photo of the dish found in an imported page: sent with the recipe when it is saved
  if (draft && draft.dishPhoto) pending.push({ file: draft.dishPhoto, url: URL.createObjectURL(draft.dishPhoto) });
  drawPhotos();

  const dropTarget = h("div", { class: "editor-drop", hidden: true, "aria-hidden": "true" }, icon("image", 40), h("strong", { text: "Déposez vos photos ici" }));
  let dragDepth = 0;  // dragenter / dragleave also fire for the children
  const showDrop = (on) => { dropTarget.hidden = !on; };

  // ---- collect / save
  function collect() {
    const ingredients = [];
    for (const { data: r } of ingredientList.entries()) {
      const name = r.name.value.trim();
      const qty = joinAmountUnit(r.amount.value, r.unit.value);
      if (!name && !qty) continue;
      ingredients.push({ nom: name || qty, "quantité": name ? qty : "" });  // as the desktop editor does
    }
    return {
      ...base,
      id: recipeId,
      nom: nom.value.trim(),
      temps: parseMinutes(prep.value),
      temps_cuisson: parseMinutes(cook.value),
      pour: servings,
      pour_unite: unite.value.trim().replace(/\s+/g, " "),
      type_plat: dish.value,
      type_cuisson: cooking.value,
      ingredients,
      etapes: stepList.entries().flatMap((e) => e.data.value.split("\n")).map(stripStepNumber).filter(Boolean),
      notes: notes.value,
      source: source.value.trim().replace(/\s+/g, " "),
      tags: normalizeTags([...tags, ...tagInput.value.split(",")]),
      cree_le: base.cree_le || new Date().toISOString().slice(0, 19),
      modifie_le: new Date().toISOString().slice(0, 19),
    };
  }
  const snapshot = () => JSON.stringify([{ ...collect(), modifie_le: "", cree_le: "" }, fav.checked, pending.length, [...removedImages]]);
  const initial = draft ? "" : snapshot();  // an imported recipe is never thrown away without asking

  const saveLabel = h("span", { text: "Enregistrer" });
  const saveBtn = h("button", { class: "btn btn-primary btn-big", type: "submit" }, icon("check", 20), saveLabel);
  async function save(event) {
    event.preventDefault();
    error.textContent = "";
    const recipe = collect();
    if (!recipe.nom) { setFieldError(nomField, "Donnez un nom à la recette."); nom.focus(); return; }
    await busy(saveBtn, async () => {
      try {
        let result;
        let baseVersion = entry ? entry.version : null;
        for (;;) {
          try {
            const saved = await saveRecipe(recipeId, recipe, baseVersion);
            hit(existing ? "recipe_edit" : "recipe_create");
            if (saved.queued) {
              if (pending.length || removedImages.size) toast("Les photos n'ont pas pu être modifiées hors ligne : ajoutez-les une fois la connexion revenue.", "error");
              if (fav.checked !== (existing?.favori ?? false)) await setFavorite(recipeId, fav.checked);
              toast("Recette enregistrée sur cet appareil. Elle sera envoyée au retour de la connexion.", "ok");
              pending.forEach((p) => URL.revokeObjectURL(p.url));
              pending.length = 0;
              done(recipeId);
              return;
            }
            result = saved.entry;
            break;
          } catch (e) {
            if (e.status !== 409 || !e.detail || typeof e.detail !== "object" || !e.detail.current) throw e;
            hit("sync_conflict_shown");
            const choice = await askConflict(recipe, e.detail.current);
            if (choice === "cancel") return;
            if (choice === "theirs") {
              applyEntry(e.detail.current);
              toast("Version enregistrée conservée. Vos changements ont été abandonnés.", "ok");
              done(recipeId);
              return;
            }
            baseVersion = e.detail.current.version;  // keep mine: save on top of the newer version
          }
        }
        applyEntry(result);
        if (fav.checked !== (existing?.favori ?? false)) {
          try {
            await setFavorite(recipeId, fav.checked);
          } catch (e) { toast(e.message, "error"); }
        }
        let failed = 0, n = 0;
        for (const imageId of removedImages) {
          try { await api.deleteImage(recipeId, imageId); photos.forget(recipeId, imageId); } catch { failed++; }
        }
        for (const p of pending) {
          saveLabel.textContent = `Envoi de la photo ${++n} sur ${pending.length}…`;
          try { await api.uploadImage(recipeId, p.file); } catch (e) { failed++; toast(e.message, "error"); }
        }
        pending.forEach((p) => URL.revokeObjectURL(p.url));
        pending.length = 0;
        await sync().catch(() => {});
        toast(failed ? "Recette enregistrée, mais une photo n'a pas pu être modifiée." : "Recette enregistrée.", failed ? "error" : "ok");
        done(recipeId);
      } catch (e) {
        error.textContent = e.message;
      } finally {
        saveLabel.textContent = "Enregistrer";
      }
    });
  }

  const dirty = () => !left && snapshot() !== initial;
  async function confirmLeave() {
    if (!dirty()) return true;
    return confirmSheet({ title: draft ? "Abandonner la recette importée ?" : "Abandonner les changements ?",
      message: draft ? "La recette lue ne sera pas enregistrée." : "Ce que vous avez écrit ne sera pas enregistré.",
      confirmText: "Abandonner", cancelText: "Continuer à modifier", danger: true });
  }
  async function leave() {
    if (!(await confirmLeave())) return;
    pending.forEach((p) => URL.revokeObjectURL(p.url));
    cancel();
  }

  const notice = draft ? h("div", { class: "import-notice", role: "status", tabindex: "-1" },
    icon("scan", 24),
    h("div", { class: "import-notice-text" },
      h("p", { class: "import-notice-title", text: "Recette lue automatiquement : vérifiez les quantités et les étapes avant d'enregistrer." }),
      draft.warnings.length ? h("ul", {}, draft.warnings.map((w) => h("li", { text: w }))) : null,
      draft.dishPhoto ? h("p", { text: "La photo du plat a été ajoutée dans « Photos »." }) : null)) : null;

  const section = (title, ...children) => h("section", { class: "card pad stack" }, h("h2", { text: title }), children);
  const form = h("form", { class: "editor stack", novalidate: true, onSubmit: save },
    h("h1", { text: id ? "Modifier la recette" : draft ? "Recette importée" : "Nouvelle recette" }),
    notice,
    section("Photos",
      photoGrid,
      h("div", { class: "row wrap" },
        h("button", { class: "btn btn-secondary", type: "button", onClick: () => cameraInput.click() }, icon("camera", 20), "Prendre une photo"),
        h("button", { class: "btn btn-secondary", type: "button", onClick: () => libraryInput.click() }, icon("image", 20), "Choisir une photo"),
        cameraInput, libraryInput),
      h("p", { class: "hint editor-drop-hint", text: "Sur ordinateur, vous pouvez aussi glisser des photos n'importe où sur cette page." })),
    section("Titre et catégorie",
      nomField,
      h("div", { class: "grid-2" }, field({ label: "Type de plat", input: dish }), field({ label: "Mode de cuisson", input: cooking })),
      h("label", { class: "check" }, fav, h("span", { text: "Recette favorite" }))),
    section("Temps et portions",
      h("div", { class: "grid-2" },
        field({ label: "Préparation (minutes)", input: prep, help: "Ex. 20, ou 1h30" }),
        field({ label: "Cuisson (minutes)", input: cook })),
      h("div", { class: "grid-2" },
        h("div", { class: "field" }, h("span", { class: "field-label", text: "Pour" }), servingsStepper.el),
        field({ label: "Unité", input: unite, help: "Laissez « personnes », ou écrivez crêpes, parts, verres…" }))),
    section("Ingrédients",
      h("p", { class: "hint", text: "Un ingrédient par ligne : son nom, la quantité (ex. 500 ou 1/2) et l'unité." }),
      units, names, ingredientList.el, h("div", {}, addIngredientBtn)),
    section("Préparation",
      h("p", { class: "hint", text: "Une étape par ligne, sans numéro." }),
      stepList.el, h("div", {}, addStepBtn)),
    section("Le petit mot du chef",
      field({ label: "Notes", input: notes }),
      field({ label: "Source (facultatif)", input: source, help: "D'où vient la recette ? Un livre, un site, une personne…" })),
    section("Étiquettes",
      field({ label: "Ajouter une étiquette", input: tagInput,
        help: "Pour retrouver la recette : Noël, rapide, sans gluten… Tapez un mot puis Entrée (ou une virgule)." }),
      tagChips, tagSuggest),
    h("div", { class: "editor-save" }, error,
      h("div", { class: "editor-save-buttons" },
        h("button", { class: "btn btn-secondary btn-big", type: "button", onClick: leave, text: "Annuler" }), saveBtn)),
    announcer, dropTarget);

  form.addEventListener("dragenter", (e) => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; showDrop(true); } });
  form.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
  form.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) showDrop(false); });
  form.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    showDrop(false);
    addPhotos([...e.dataTransfer.files]);
  });

  clear(main).append(h("div", { class: "container narrow" }, form));
  if (notice) notice.focus(); else nom.focus();  // on a phone the keyboard would hide the notice
  return { update() {}, dirty, confirmLeave, discard() { left = true; }, submit: () => form.requestSubmit() };
}
