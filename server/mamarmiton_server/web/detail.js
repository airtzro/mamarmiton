import { api } from "./api.js";
import { hit } from "./usage.js";
import { h, icon, clear } from "./dom.js";
import { applyEntry, canEdit, creditLine, deleteRecipe, displayName, dropRecipe, getRecipe, hideRecipe, makeVariant, photos, recordCook, state, sync, undoCook } from "./state.js";
import { frac, scaleQuantity, servingsText } from "./quantities.js";
import { formatMinutes } from "./search.js";
import { actionMenu, busy, openSheet, stepper, toast, undoable } from "./ui.js";
import { coverImage, favoriteButton } from "./recipeparts.js";
import { dishArt } from "./art.js";
import { openShareDialog } from "./share.js";
import { sharedPeople, sharedWithAll, sharedWithText } from "./sharedwith.js";
import { openKitchen } from "./kitchen.js";
import { timerButtons } from "./timer-tray.js";
import { addRecipeToShopping, servingsInList } from "./courses.js";
import { cookLine, finishMessage, lastCookedText, showCooks } from "./cooks.js";
import { rememberServings, rememberViewed, savedServings } from "./devicememory.js";

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const scrollBehavior = () => (reducedMotion.matches ? "auto" : "smooth");

// redraws the recipe page if it is still the one on screen (app.js); the cook may have moved on
const refreshDetail = () => window.dispatchEvent(new Event("mamarmiton:detail"));
const refreshHome = () => window.dispatchEvent(new Event("mamarmiton:data"));

/** "Terminer" in kitchen mode: one more time cooked, said in the goodbye toast, with a way back. */
async function finishedCooking(recipe, seconds) {
  hit("kitchen_finish");
  const { cookId, count } = await recordCook(recipe.id, seconds);
  refreshDetail();
  toast(finishMessage(count, showCooks()), "ok", cookId ? { text: "Annuler", onClick: async () => {
    await undoCook(recipe.id, cookId);
    refreshDetail();
    toast("D'accord, cette fois ne compte pas.", "info");
  } } : null);
}

function openLightbox(recipe, start) {
  let index = start;
  const img = h("img", { class: "lightbox-img", alt: "" });
  const counter = h("p", { class: "lightbox-count", "aria-live": "polite" });
  const show = async (i) => {
    index = (i + recipe.images.length) % recipe.images.length;
    counter.textContent = `${recipe.nom} · photo ${index + 1} sur ${recipe.images.length}`;
    try { img.src = await photos.get(recipe.id, recipe.images[index].id); } catch { toast("Photo introuvable.", "error"); }
  };
  const dlg = openSheet({
    title: "Photos", label: `Photos de ${recipe.nom}`, wide: true,
    build: () => {
      const nav = recipe.images.length > 1;
      const prev = h("button", { class: "btn btn-icon btn-secondary", type: "button", "aria-label": "Photo précédente", onClick: () => show(index - 1) }, icon("back"));
      const next = h("button", { class: "btn btn-icon btn-secondary", type: "button", "aria-label": "Photo suivante", onClick: () => show(index + 1) }, icon("next"));
      return h("div", { class: "lightbox" }, img, counter, nav ? h("div", { class: "row center" }, prev, next) : null);
    },
  });
  dlg.el.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") show(index - 1);
    if (e.key === "ArrowRight") show(index + 1);
  });
  show(index);
}

async function addPhotos(recipe, files, button) {
  await busy(button, async () => {
    let done = 0;
    for (const file of files) {
      try { await api.uploadImage(recipe.id, file); done++; } catch (e) { toast(e.message, "error"); }
    }
    if (done) { hit("photo_add"); await sync().catch(() => {}); toast(done > 1 ? "Photos ajoutées." : "Photo ajoutée.", "ok"); }
  });
}

/** The photos you swipe through, with a dot per photo; the category's drawing in a shorter banner when there is none. */
function heroPhotos(recipe) {
  if (!recipe.images.length) return h("div", { class: "recipe-hero recipe-banner", "aria-hidden": "true" }, dishArt(recipe.type_plat, "contain"));
  const count = recipe.images.length;
  const slides = recipe.images.map((img, i) => h("button", { class: "recipe-slide", type: "button",
    "aria-label": `Agrandir la photo ${i + 1} sur ${count}`, onClick: () => openLightbox(recipe, i) },
  coverImage(recipe, img.id, i === 0 ? recipe.nom : "")));
  const strip = h("div", { class: "recipe-strip", role: "group", "aria-label": `Photos de ${recipe.nom}` }, slides);
  const hero = h("div", { class: "recipe-hero" }, strip);
  if (count > 1) {
    const dots = slides.map((slide, i) => h("button", { class: "recipe-dot", type: "button", "aria-label": `Photo ${i + 1} sur ${count}`,
      onClick: () => slide.scrollIntoView({ behavior: scrollBehavior(), inline: "start", block: "nearest" }) }));
    const show = (i) => dots.forEach((d, j) => (j === i ? d.setAttribute("aria-current", "true") : d.removeAttribute("aria-current")));
    const seen = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) show(slides.indexOf(e.target));
    }, { root: strip, threshold: 0.6 });
    slides.forEach((s) => seen.observe(s));
    show(0);
    hero.append(h("div", { class: "recipe-dots" }, dots));
  }
  return hero;
}

/** The slim header under the top bar once the photo has scrolled away: the title and two jump links. */
function miniHeader(recipe, hero, ingredients, steps) {
  const jump = (label, target) => h("button", { class: "btn btn-ghost", type: "button", text: label,
    onClick: () => target.scrollIntoView({ behavior: scrollBehavior(), block: "start" }) });
  const mini = h("div", { class: "recipe-mini", hidden: true },
    h("p", { class: "recipe-mini-title", text: recipe.nom }), jump("Ingrédients", ingredients), jump("Préparation", steps));
  // the top bar is 64 px at most, so the photo counts as gone once it is behind it
  new IntersectionObserver(([e]) => { mini.hidden = e.isIntersecting || e.boundingClientRect.top >= 0; },
    { rootMargin: "-64px 0px 0px 0px" }).observe(hero);
  return mini;
}

/** Dropping image files on the page adds them as photos, with a visible target while dragging (desktop). */
function watchDrops(page, { editable, onImages }) {
  let depth = 0;   // dragenter / dragleave also fire for every child, so count them
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const stop = () => { depth = 0; page.classList.remove("is-dropping"); };
  page.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    if (editable) page.classList.add("is-dropping");
  });
  page.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  page.addEventListener("dragleave", (e) => { if (hasFiles(e) && --depth <= 0) stop(); });
  page.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();   // else the browser would open the image in place of the app
    stop();
    const images = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
    if (!editable) toast("Vous ne pouvez pas modifier cette recette.", "info");
    else if (!images.length) toast("Seules les images peuvent être ajoutées.", "info");
    else onImages(images);
  });
}

function skeleton() {
  return h("div", { class: "recipe", "aria-busy": "true" },
    h("div", { class: "skel recipe-skel-photo" }),
    h("div", { class: "recipe-wrap stack" },
      h("h1", { class: "sr-only", text: "Chargement de la recette…" }),
      h("span", { class: "skel recipe-skel-title" }),
      [1, 2, 3, 4, 5].map(() => h("span", { class: "skel skel-line" }))));
}

/** Renders one recipe. Returns {update()} to redraw after a sync (servings are kept). */
export function renderDetail(main, id, { onEdit, onGone, onChange }) {
  let recipe = getRecipe(id);
  let opened = false;
  let loading = false;         // waiting for a recipe the device does not have yet
  let leaving = false;         // deleted or removed here: the page is going away, do not redraw it
  let chosen = null;           // servings chosen on this page (else the one saved on this device, else the recipe's own)
  const checked = new Set();   // ticked ingredients and finished steps (not saved)
  const done = new Set();
  // who can see this recipe (owner only): asked once per opening and again when the share dialog closes
  let shares = null;
  let sharedLine = null;
  const fillShared = () => {
    if (!sharedLine || !recipe) return;
    const people = sharedPeople(shares, recipe.id);
    sharedLine.hidden = !people.length;
    sharedLine.querySelector("span").textContent = sharedWithText(people);
    sharedLine.title = people.length > 3 ? sharedWithAll(people) : "";
  };
  const loadShares = () => api.shares()
    .then((s) => { shares = s; if (sharedLine?.isConnected) fillShared(); })
    .catch(() => {});  // offline: no line, the rest of the page works
  const share = () => openShareDialog({ recipe, onClose: loadShares });
  if (recipe?.access === "owner") loadShares();

  // a recipe the device does not have yet: shapes while it is fetched, then the page, or "plus disponible"
  function load() {
    const shapes = skeleton();
    loading = true;
    clear(main).append(shapes);
    sync().catch(() => {}).then(() => { loading = false; if (shapes.isConnected) draw(); });
  }

  /** Delete or hide: no question asked, the entry comes back with "Annuler" until the toast is gone. */
  function removeWithUndo(message, remove) {
    const entry = state.entries.get(id);
    const restore = () => { applyEntry(entry); refreshHome(); };
    leaving = true;
    dropRecipe(id);
    location.hash = "#/";
    refreshHome();
    undoable(message, {
      commit: async () => {
        try { await remove(); } catch (e) { restore(); toast(e.offline ? "Pas de connexion : réessayez une fois en ligne." : e.message, "error"); }
      },
      undo: restore,
    });
  }

  function draw() {
    if (leaving) return;
    recipe = getRecipe(id);
    if (!recipe) { onGone(); return; }
    if (!opened) {
      opened = true;
      hit("recipe_open");  // once per opening, not per redraw
      rememberViewed(localStorage, state.me.username, id);
    }
    document.title = `${recipe.nom} · Mamarmiton`;
    let servings = chosen ?? savedServings(localStorage, state.me.username, id) ?? recipe.pour;
    const editable = canEdit(recipe);
    const owner = recipe.access === "owner";

    // ---- title, meta line, credit
    const meta = [recipe.type_plat, recipe.type_cuisson,
      recipe.temps ? `préparation ${formatMinutes(recipe.temps)}` : "",
      recipe.temps_cuisson ? `cuisson ${formatMinutes(recipe.temps_cuisson)}` : "",
      showCooks() ? cookLine(recipe.cooked) : ""].filter(Boolean).join(" · ");
    const lastCooked = showCooks() && recipe.cooked ? lastCookedText(recipe.cooked_last) : "";
    // the author's credit signs the page, quietly; nobody can edit it away
    const credit = creditLine(recipe).replace(/^Recette de /, "par ") || (owner ? "" : `par ${displayName(recipe.owner)}`);
    const head = h("div", { class: "recipe-wrap recipe-head" },
      h("div", { class: "recipe-titlerow" }, h("h1", { class: "recipe-title", text: recipe.nom }), favoriteButton(recipe, onChange)),
      credit ? h("p", { class: "t-meta", text: credit }) : null,
      owner ? null : h("p", { class: "t-meta recipe-access" }, icon("eye", 18), recipe.access === "read"
        ? (recipe.can_copy ? "Vous pouvez la lire et en faire votre variante." : "Vous pouvez la lire, pas la modifier.")
        : "Vous pouvez la modifier."),
      h("p", { class: "recipe-meta", text: meta }),
      lastCooked ? h("p", { class: "t-meta", text: lastCooked }) : null,
      recipe.tags.length
        ? h("p", { class: "chip-row wrap" }, recipe.tags.map((tag) => h("button", {
          class: "chip", type: "button", title: `Voir les recettes « ${tag} »`, text: `#${tag}`,
          onClick: () => { state.filters.text = ""; state.filters.category = ""; state.filters.book = ""; state.filters.tags = [tag]; hit("tag_filter"); location.hash = "#/"; } })))
        : null,
      recipe.source ? h("p", { class: "t-meta" }, "Source : ", /^https?:\/\//i.test(recipe.source)
        ? h("a", { href: recipe.source, target: "_blank", rel: "noopener noreferrer", text: recipe.source })
        : recipe.source) : null);

    // ---- the hero action, and the actions that come second
    const cta = recipe.etapes.length
      ? h("div", { class: "recipe-cta" }, h("button", { class: "btn btn-primary btn-big", type: "button",
        onClick: () => hit("kitchen_open") || openKitchen(recipe, { servings, onFinish: (seconds) => finishedCooking(recipe, seconds) }) },
      icon("chef", 22), h("span", { text: "Commencer à cuisiner" })))
      : null;
    const shop = h("span", { class: "recipe-shop" });
    const fillShop = () => {
      const inList = servingsInList(id);
      shop.replaceChildren(inList !== null && inList === servings
        ? h("a", { class: "btn btn-secondary", href: "#/courses" }, icon("check", 20), h("span", { text: "Dans les courses" }))
        : h("button", { class: "btn btn-secondary", type: "button", onClick: () => {
          hit("shopping_add");
          addRecipeToShopping(recipe, servings);
          toast(`Ajouté aux courses pour ${servingsText(servings, recipe.pour_unite)}.`, "ok");
          fillShop();
        } }, icon("cart", 20), h("span", { text: inList === null ? "Ajouter aux courses" : `Courses : passer à ${servingsText(servings, recipe.pour_unite, true)}` })));
    };
    fillShop();

    const photoInput = h("input", { type: "file", accept: "image/*", multiple: true, class: "sr-only", tabindex: "-1", "aria-hidden": "true" });
    const more = actionMenu({ items: [
      editable ? { icon: "pencil", text: "Modifier", onClick: () => onEdit(id) } : null,
      recipe.can_copy ? { icon: "copy", text: "Créer une variante", onClick: (e, button) => variant(button) } : null,
      { icon: "print", text: "Imprimer / PDF", onClick: () => { hit("pdf_export"); window.print(); } },
      editable ? { icon: "camera", text: "Ajouter une photo", onClick: () => photoInput.click() } : null,
      owner ? { icon: "trash", text: "Supprimer", danger: true, onClick: removeRecipe }
        : { icon: "close", text: "Retirer de mes recettes", danger: true, onClick: hideShared },
    ] });
    const addFiles = (files) => addPhotos(recipe, files, more.querySelector("button"));
    photoInput.addEventListener("change", () => {
      const files = [...photoInput.files];
      photoInput.value = "";
      if (files.length) addFiles(files);
    });
    function removeRecipe() {
      removeWithUndo("Recette supprimée.", async () => {
        const { queued } = await deleteRecipe(id);
        hit("recipe_delete");
        if (queued) toast("Recette supprimée sur cet appareil. Elle le sera partout au retour de la connexion.", "info");
      });
    }
    function hideShared() {
      removeWithUndo("Recette retirée de vos recettes.", async () => { await hideRecipe(id); hit("recipe_hide"); });
    }
    async function variant(button) {
      await busy(button, async () => {
        try {
          const copy = await makeVariant(id);
          hit("variant_create");
          toast("Variante créée : modifiez-la à votre goût.", "ok");
          onEdit(copy.id);
        } catch (e) { toast(e.offline ? "Pas de connexion : réessayez une fois en ligne." : e.message, "error"); }
      });
    }
    sharedLine = owner
      ? h("button", { class: "btn btn-link shared-with", type: "button", hidden: true, onClick: share }, icon("share", 16), h("span"))
      : null;
    fillShared();
    const actions = h("div", { class: "recipe-wrap recipe-actions" }, shop,
      owner ? h("button", { class: "btn btn-secondary", type: "button", onClick: share }, icon("share", 20), h("span", { text: "Partager" })) : null,
      more, photoInput);

    // ---- ingredients: the servings stepper, then a tick box per ingredient
    const ingList = h("ul", { class: "recipe-ingredients-list" });
    const fillIngredients = () => {
      const factor = frac(servings, Math.max(1, recipe.pour));
      ingList.replaceChildren(...recipe.ingredients.map((ing, i) => {
        const box = h("input", { class: "recipe-tick", type: "checkbox", checked: checked.has(i),
          onChange: (e) => (e.target.checked ? checked.add(i) : checked.delete(i)) });
        const qty = scaleQuantity(ing.quantite, factor, ing.nom);
        return h("li", {}, h("label", { class: "recipe-ing" }, box,
          h("span", { class: "recipe-ing-text" }, qty ? h("b", { text: `${qty} ` }) : null, ing.nom)));
      }));
      revert.hidden = servings === recipe.pour;
    };
    const setServings = (n) => {
      servings = chosen = n;
      rememberServings(localStorage, state.me.username, id, n, recipe.pour);
      fillIngredients();
      fillShop();
    };
    const servingsStepper = stepper({ value: servings, label: "Portions", text: (n) => `Pour ${servingsText(n, recipe.pour_unite)}`, onChange: setServings });
    const revert = h("button", { class: "btn btn-link", type: "button", text: `Revenir à ${servingsText(recipe.pour, recipe.pour_unite)}`,
      onClick: () => { servingsStepper.set(recipe.pour); setServings(recipe.pour); } });
    fillIngredients();
    const ingredients = h("section", { class: "recipe-ingredients", "aria-labelledby": "recipe-ing-title" },
      h("h2", { id: "recipe-ing-title", text: "Ingrédients" }),
      h("div", { class: "recipe-servings" }, servingsStepper.el, revert),
      recipe.ingredients.length ? ingList : h("p", { class: "muted", text: "Aucun ingrédient pour l'instant." }));

    // ---- steps, each one tappable to tick it off, with a timer button for the times in its text
    const steps = h("section", { class: "recipe-steps", "aria-labelledby": "recipe-steps-title" },
      h("div", { class: "row between" }, h("h2", { id: "recipe-steps-title", text: "Préparation" }),
        recipe.etapes.length ? h("span", { class: "t-meta", text: `${recipe.etapes.length} étape${recipe.etapes.length > 1 ? "s" : ""}` }) : null),
      recipe.etapes.length
        ? [h("p", { class: "hint", text: "Touchez une étape pour la cocher quand elle est faite." }),
          h("ol", { class: "recipe-step-list" }, recipe.etapes.map((text, i) => {
            const badge = h("span", { class: "recipe-badge", "aria-hidden": "true" }, done.has(i) ? icon("check", 18) : String(i + 1));
            const button = h("button", { class: `recipe-step${done.has(i) ? " is-done" : ""}`, type: "button", "aria-pressed": String(done.has(i)),
              onClick: () => {
                const on = !done.has(i);
                if (on) done.add(i); else done.delete(i);
                button.classList.toggle("is-done", on);
                button.setAttribute("aria-pressed", String(on));
                badge.replaceChildren(...(on ? [icon("check", 18)] : [String(i + 1)]));
              } },
            badge, h("span", { class: "recipe-step-text", text }));
            return h("li", {}, button, timerButtons(i, text));
          }))]
        : h("p", { class: "muted", text: "Aucune étape pour l'instant." }));
    const note = recipe.notes.trim()
      ? h("section", { class: "recipe-note" }, h("h2", { text: "Le petit mot du chef" }), h("p", { class: "recipe-note-text", text: recipe.notes }))
      : null;
    const when = (iso) => {
      const d = new Date(iso);
      return isNaN(d) ? "date inconnue" : `${d.toLocaleDateString("fr-FR")} à ${d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}`;
    };
    const dates = h("p", { class: "hint", text: [recipe.cree_le && `Créée le ${when(recipe.cree_le)}`,
      recipe.modifie_le && `modifiée le ${when(recipe.modifie_le)}`].filter(Boolean).join(" · ") });

    const hero = heroPhotos(recipe);
    const page = h("div", { class: "recipe" },
      hero, miniHeader(recipe, hero, ingredients, steps), head, cta, actions,
      h("div", { class: "recipe-wrap recipe-body" }, ingredients, h("div", { class: "recipe-main" }, steps, note, h("div", {}, dates, sharedLine))),
      h("div", { class: "recipe-drop", "aria-hidden": "true" }, icon("camera", 32), h("p", { text: "Déposez la photo pour l'ajouter à la recette" })));
    watchDrops(page, { editable, onImages: addFiles });
    clear(main).append(page);
  }

  if (recipe) draw(); else load();
  return { update: () => { if (getRecipe(id) || !loading) draw(); } };
}
