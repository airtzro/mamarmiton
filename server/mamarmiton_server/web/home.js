import { append, h, icon, clear } from "./dom.js";
import { allRecipes, displayName, state } from "./state.js";
import { COOKING_TYPES, DISH_TYPES, MOST_COOKED, QUICK_MINUTES, SORTS, fold, formatMinutes, search, sortRecipes, tagCounts, totalTime } from "./search.js";
import { lastCookedText, showCooks } from "./cooks.js";
import { chip, emptyState, isPhone, openSheet } from "./ui.js";
import { hit } from "./usage.js";
import { installCard } from "./install-ui.js";
import { ALL, MINE, bookOptions, inBook, validBook } from "./books.js";
import { recentlyViewed } from "./devicememory.js";
import { cover, favoriteButton } from "./recipeparts.js";

const CATEGORIES = [
  ["", "Toutes"], ["Entrée", "Entrée"], ["Plat", "Plat"], ["Accompagnement", "Accompagnement"], ["Dessert", "Dessert"],
  ["Boulangerie", "Boulangerie"], ["favoris", "Mes favoris"],
];
const ROW_SIZE = 6;  // cards in "Récemment ajoutées" and "Récemment consultées"
const FEATURE_FROM = 6;  // a book needs this many recipes before the highlights appear

function greeting() {
  const hour = new Date().getHours();
  return hour < 5 || hour >= 18 ? "Bonsoir" : "Bonjour";
}

const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

// ------------------------------------------------------------------ chips
/**
 * A row of filter chips that keeps its buttons between redraws, so a chip fades to its new state
 * (and keeps keyboard focus) instead of being replaced. `set(items)` takes {key, text, pressed, count?, onClick}.
 */
function chipRow(label, className = "") {
  const el = h("div", { class: `chip-row ${className}`.trim(), role: "group", "aria-label": label });
  const known = new Map();

  function paint(button, { pressed, count, onClick }) {
    button.setAttribute("aria-pressed", String(pressed));
    button.onclick = onClick;
    const check = button.querySelector(":scope > .icon");
    if (pressed && !check) button.prepend(icon("check", 18));
    if (!pressed && check) check.remove();
    const badge = button.querySelector(".chip-count");
    if (badge && count !== undefined) badge.textContent = String(count);
  }

  function set(items) {
    el.hidden = !items.length;
    const buttons = items.map((item) => {
      let button = known.get(item.key);
      if (!button) {
        button = chip({ text: item.text, pressed: false, count: item.count, onClick: null });
        known.set(item.key, button);
      }
      paint(button, item);
      return button;
    });
    for (const [key, button] of known) if (!buttons.includes(button)) known.delete(key);
    el.replaceChildren(...buttons);
  }
  return { el, set };
}

// ------------------------------------------------------------------ cards
/** "Faite 12 fois · il y a 3 semaines": one quiet line, empty when never cooked or hidden in Mon compte. */
function cookLine(recipe) {
  if (!showCooks() || !recipe.cooked) return "";
  const count = recipe.cooked === 1 ? "Faite 1 fois" : `Faite ${recipe.cooked} fois`;
  const last = lastCookedText(recipe.cooked_last).replace(/^Dernière fois : /, "");  // "Faite 3 fois" already says what it is
  return last ? `${count} · ${last}` : count;
}

/** The one meta line under the title: time · category. */
function metaLine(recipe) {
  const time = totalTime(recipe);
  return [time ? formatMinutes(time) : "", recipe.type_plat].filter(Boolean).join(" · ");
}

/**
 * A recipe card: photo, title (the link that covers the whole card), one meta line, a quiet line of cooking
 * history, the star over the photo corner. `variant` is "" (grid), "compact" (scrolling rows) or "feature" (À la une).
 */
function recipeCard(recipe, redraw, variant = "") {
  const compact = variant === "compact";
  const cooked = compact ? "" : cookLine(recipe);
  return h("article", { class: `card home-card${variant ? ` home-card-${variant}` : ""}` },
    h("div", { class: "home-card-photo" }, cover(recipe), h("div", { class: "home-card-fav" }, favoriteButton(recipe, redraw))),
    h("div", { class: "home-card-body" },
      variant === "feature" ? h("p", { class: "t-label home-card-kicker", text: "À la une" }) : null,
      h(variant === "feature" ? "h3" : "h4", { class: "home-card-title" },
        h("a", { class: "home-card-link", href: `#/r/${recipe.id}`, text: recipe.nom })),
      h("p", { class: "t-meta home-card-meta", text: metaLine(recipe) }),
      cooked ? h("p", { class: "t-meta home-card-quiet", text: cooked }) : null,
      recipe.access !== "owner" && !compact
        ? h("p", { class: "t-meta home-card-quiet", text: `partagée par ${displayName(recipe.owner)}` }) : null));
}

const cardRow = (title, recipes, redraw) => h("section", { class: "home-section" },
  h("h2", { class: "home-heading", text: title }),
  h("div", { class: "home-row" }, recipes.map((r) => recipeCard(r, redraw, "compact"))));

/** The most cooked recipe, or null while nothing has been cooked. */
function mostCooked(recipes) {
  const top = sortRecipes(recipes, MOST_COOKED)[0];
  return top && top.cooked > 0 ? top : null;
}

function viewedRecipes(all) {
  if (!state.me) return [];
  const byId = new Map(all.map((r) => [r.id, r]));
  return recentlyViewed(localStorage, state.me.username).map((id) => byId.get(id)).filter(Boolean).slice(0, ROW_SIZE);
}

/** The titles of v5: the book chosen, or what the filters show. */
function titleFor(f, book, name) {
  if (f.text.trim() || f.category || f.tags.length || f.quick || f.cooking) {
    if (f.category === "favoris") return "Mes favoris";
    if (f.category === "Boulangerie") return f.category;
    return DISH_TYPES.includes(f.category) ? `${f.category}s` : "Résultats";
  }
  if (f.book === ALL) return [h("span", { class: "greet", text: `${greeting()}${name ? ` ${name}` : ""},` }), "qu'est-ce qu'on cuisine ?"];
  return f.book === MINE ? "Mon carnet" : `Le carnet de ${book.short}`;
}

/** The recipe list. Returns {update} to redraw after a sync without losing the search text. */
export function renderHome(main, { onNew, onImport, canImport }) {
  document.title = "Mamarmiton";
  const f = state.filters;
  f.quick = !!f.quick;
  f.cooking = f.cooking || "";

  const title = h("h1");
  // on a phone the field shares its line with Filtres: a short placeholder
  const searchInput = h("input", { type: "search", id: "q", value: f.text, autocomplete: "off", enterkeyhint: "search",
    placeholder: isPhone() ? "Rechercher…" : "Rechercher une recette ou un ingrédient…" });
  const clearText = h("button", { class: "btn btn-ghost btn-icon search-clear", type: "button", hidden: !f.text, "aria-label": "Effacer le texte",
    onClick: () => { searchInput.value = ""; applyText(); searchInput.focus(); } }, icon("close", 22));
  const searchBox = h("div", { class: "search" }, icon("search", 22),
    h("label", { class: "sr-only", for: "q", text: "Rechercher" }), searchInput, clearText);

  // one row of categories that scrolls, its right edge fading so the next chips show there is more
  const categories = chipRow("Catégories", "scroll home-categories");
  const filterCount = h("span", { class: "chip-count", "aria-hidden": "true" });
  const filterButton = h("button", { class: "btn btn-secondary home-filter-btn", type: "button", "aria-haspopup": "dialog",
    onClick: openFilters }, icon("filter", 22), h("span", { text: "Filtres" }), filterCount);
  const active = h("div", { class: "chip-row scroll", role: "group", "aria-label": "Filtres choisis" });
  const content = h("div", { class: "home-content" });
  const controls = h("div", { class: "stack" },
    h("div", { class: "home-search-row" }, searchBox, filterButton), categories.el, active);

  clear(main).append(h("div", { class: "container stack-lg" }, title, installCard(), controls, content));

  function clearFilters() {
    f.text = ""; f.category = ""; f.tags = []; f.quick = false; f.cooking = "";
    searchInput.value = "";
    draw();
  }

  /** The choices of the Filtres sheet, by group: time, cooking method, the family's tags, then the order. */
  function filterGroups(all) {
    const counts = tagCounts(all);
    f.tags = f.tags.filter((t) => counts.some((c) => fold(c.tag) === fold(t)));  // a deleted tag cannot stay selected
    const methods = COOKING_TYPES.filter((m) => m === f.cooking || all.some((r) => r.type_cuisson === m));
    return {
      time: [{ key: "quick", text: `Rapide (${QUICK_MINUTES} min ou moins)`, pressed: f.quick, onClick: () => { f.quick = !f.quick; draw(); } }],
      cooking: methods.map((m) => ({ key: m, text: m, pressed: f.cooking === m, onClick: () => { f.cooking = f.cooking === m ? "" : m; draw(); } })),
      tags: counts.map(({ tag, n }) => {
        const on = f.tags.some((t) => fold(t) === fold(tag));
        return { key: fold(tag), text: `#${tag}`, count: n, pressed: on, onClick: () => {
          f.tags = on ? f.tags.filter((t) => fold(t) !== fold(tag)) : [...f.tags, tag];
          if (!on) hit("tag_filter");
          draw();
        } };
      }),
      sort: SORTS.map((s) => ({ key: s, text: s, pressed: f.sort === s,
        onClick: () => { f.sort = s; if (s === MOST_COOKED) hit("sort_most_cooked"); draw(); } })),
    };
  }

  /** Under the categories, one small chip per filter on: tapping it takes that filter off. */
  function paintActive(groups) {
    const on = [...groups.time, ...groups.cooking, ...groups.tags].filter((i) => i.pressed);
    active.hidden = !on.length;
    active.replaceChildren(...on.map((item) => h("button", { class: "chip chip-remove", type: "button",
      "aria-label": `Retirer le filtre ${item.text}`, onClick: () => { item.onClick(); filterButton.focus(); } },
    h("span", { text: item.text }), icon("close", 16))));
    filterCount.textContent = String(on.length);
    filterCount.hidden = !on.length;
    filterButton.setAttribute("aria-label", on.length ? `Filtres, ${plural(on.length, "actif")}` : "Filtres");
  }

  // the Filtres sheet while it is open: its chip rows, redrawn with the list so every tap shows at once
  let sheet = null;
  function openFilters() {
    const rows = { time: chipRow("Temps"), cooking: chipRow("Mode de cuisson"), tags: chipRow("Étiquettes"), sort: chipRow("Trier par") };
    const titles = { time: "Temps", cooking: "Mode de cuisson", tags: "Étiquettes", sort: "Trier par" };
    const sections = Object.fromEntries(Object.entries(rows).map(([k, row]) =>
      [k, h("section", { class: "filter-group" }, h("h3", { class: "filter-title", text: titles[k] }), row.el)]));
    let reset, see;
    sheet = {
      paint(groups, shown) {
        for (const [k, row] of Object.entries(rows)) {
          row.set(groups[k]);
          sections[k].hidden = !groups[k].length;
        }
        see.textContent = shown ? `Voir ${plural(shown, "recette")}` : "Aucune recette ne correspond";
        reset.disabled = !(f.quick || f.cooking || f.tags.length || f.sort !== SORTS[0]);
      },
    };
    openSheet({
      title: "Filtres",
      build: () => h("div", { class: "filter-groups" }, Object.values(sections)),
      actions: (close) => [
        reset = h("button", { class: "btn btn-ghost", type: "button", text: "Effacer",
          onClick: () => { f.quick = false; f.cooking = ""; f.tags = []; f.sort = SORTS[0]; draw(); } }),
        see = h("button", { class: "btn btn-primary grow", type: "button", onClick: close }),
      ],
      onClose: () => { sheet = null; },
    });
    draw();
  }

  function emptyBook() {
    const action = canImport && canImport()
      ? h("div", { class: "row wrap home-empty-actions" },
        h("button", { class: "btn btn-primary btn-big", type: "button", onClick: onImport }, icon("scan", 22), "Importer depuis une photo"),
        h("button", { class: "btn btn-secondary", type: "button", onClick: onNew }, icon("pencil", 20), "Écrire une recette"))
      : h("button", { class: "btn btn-primary btn-big", type: "button", onClick: onNew }, icon("plus", 20), "Ajouter ma première recette");
    return emptyState({ icon: "book", title: "Votre carnet est encore vide",
      text: "Ajoutez votre première recette : tapez-la, ou prenez-la en photo.", action });
  }

  function noResult() {
    if (f.category === "favoris" && !f.text.trim() && !f.tags.length && !f.quick && !f.cooking) {
      return emptyState({ icon: "star", title: "Pas encore de favori", text: "Touchez l'étoile d'une recette pour la retrouver ici." });
    }
    return emptyState({ icon: "search", title: "Aucune recette ne correspond",
      text: "Essayez un autre mot, ou changez de catégorie ou d'étiquette.",
      action: h("button", { class: "btn btn-secondary", type: "button", onClick: clearFilters, text: "Effacer la recherche" }) });
  }

  /** "À la une", then the two rows; only for a book of FEATURE_FROM recipes or more, with nothing searched. */
  function highlights(all) {
    if (all.length < FEATURE_FROM) return [];
    const top = mostCooked(all);
    const viewed = viewedRecipes(all);
    return [
      top ? h("section", { class: "home-section" }, recipeCard(top, draw, "feature")) : null,
      cardRow("Récemment ajoutées", sortRecipes(all, "Plus récentes").slice(0, ROW_SIZE), draw),
      viewed.length ? cardRow("Récemment consultées", viewed, draw) : null,
    ];
  }

  function draw() {
    const everything = allRecipes();
    const options = bookOptions(everything, displayName);
    f.book = validBook(f.book, options);  // a share may have been revoked since
    if (f.category === "partagees") f.category = "";  // replaced by the book switcher
    const book = options.find((o) => o.id === f.book);
    const all = everything.filter((r) => inBook(r, f.book));
    const groups = filterGroups(all);  // first: it drops a deleted tag from the filters
    const filtered = !!(f.text.trim() || f.category || f.tags.length || f.quick || f.cooking);
    const shown = search(all, f, f.sort);
    const name = state.me ? (state.me.display_name || state.me.username) : "";

    title.replaceChildren(...[titleFor(f, book, name)].flat());
    document.title = f.book === ALL ? "Mamarmiton" : `${book.label} · Mamarmiton`;
    controls.hidden = !all.length;
    clearText.hidden = !f.text;
    categories.set(CATEGORIES.map(([value, text]) => ({ key: value, text, pressed: f.category === value,
      onClick: () => { f.category = value; draw(); } })));
    paintActive(groups);
    if (sheet) sheet.paint(groups, shown.length);

    clear(content);
    if (!all.length) { content.append(emptyBook()); return; }
    if (!filtered) append(content, highlights(all));
    if (!shown.length) { content.append(noResult()); return; }
    const heading = filtered ? `${plural(shown.length, "recette")} sur ${all.length}` : "Toutes les recettes";
    content.append(h("section", { class: "home-section" },
      h("h2", { class: "home-heading", "aria-live": "polite" }, heading,
        filtered ? null : h("span", { class: "home-count", text: String(shown.length), "aria-label": plural(shown.length, "recette") })),
      h("div", { class: "card-grid" }, shown.map((r) => recipeCard(r, draw)))));
  }

  let timer;
  function applyText() {
    clearTimeout(timer);
    f.text = searchInput.value;
    if (f.text.trim()) hit("search");
    draw();
  }
  searchInput.addEventListener("input", () => {
    clearText.hidden = !searchInput.value;
    clearTimeout(timer);
    timer = setTimeout(applyText, 120);
  });
  draw();
  // back on the Carnet with, say, Boulangerie chosen: scroll the row so that chip is in sight
  const chosen = categories.el.querySelector('[aria-pressed="true"]');
  if (chosen) categories.el.scrollLeft = chosen.offsetLeft - categories.el.offsetLeft - 8;
  return { update: draw };
}
