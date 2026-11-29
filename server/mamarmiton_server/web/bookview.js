// "Mon livre de recettes" (#/livre, Plus plan): a whole book, laid out to print or save as a PDF.
// Like a single recipe, the PDF comes from the browser's own print dialog; this page only builds
// the book: a cover, the contents, then one recipe per page, grouped by dish type.
// The screen shows the same pages as paper sheets, so what you see is what gets printed.

import { h, icon, clear, append } from "./dom.js";
import { allRecipes, creditLine, displayName, photos, state } from "./state.js";
import { formatMinutes } from "./search.js";
import { servingsText } from "./quantities.js";
import { hit } from "./usage.js";
import { MINE, bookOptions } from "./books.js";
import { bookChapters, canPrintBook, defaultTitle, pdfTitle, printedOn, recipeCount } from "./printbook.js";

const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

/** The page shown to someone whose plan does not include the book. */
function locked(main) {
  hit("book_locked");
  clear(main).append(h("div", { class: "container narrow" },
    h("a", { class: "btn btn-ghost", href: "#/" }, icon("back", 20), h("span", { text: "Toutes les recettes" })),
    h("section", { class: "card pad stack book-locked" },
      h("p", { class: "book-plus-badge", text: "Offre Plus" }),
      h("h1", { class: "serif", text: "Votre livre de recettes, prêt à imprimer" }),
      h("p", { text: "Avec l'offre Plus, Mamarmiton met toutes vos recettes en page dans un vrai livre : "
        + "une couverture, un sommaire, puis une recette par page, rangées par entrées, plats et desserts. "
        + "Vous l'imprimez chez vous ou vous l'enregistrez en PDF pour le faire relier." }),
      h("p", { class: "muted", text: "Pour passer à l'offre Plus, demandez à la personne qui s'occupe de Mamarmiton." }))));
  return { update() {} };
}

/** One fact under the title ("Préparation 20 min"); null when the recipe does not say. */
const fact = (label, value) => (value ? h("div", { class: "book-fact" }, h("dt", { text: label }), h("dd", { text: value })) : null);

function recipePage({ n, recipe }, chapter, withPhotos, photoJobs) {
  const facts = h("dl", { class: "book-facts" },
    fact("Préparation", recipe.temps ? formatMinutes(recipe.temps) : ""),
    fact("Cuisson", recipe.temps_cuisson ? formatMinutes(recipe.temps_cuisson) : ""),
    fact("Pour", servingsText(recipe.pour, recipe.pour_unite, true)));
  let photo = null;
  if (withPhotos && recipe.images.length) {
    const img = h("img", { class: "book-photo-img", alt: "" });
    photo = h("figure", { class: "book-photo" }, img);
    // the print dialog must not open before every photo is drawn, so each one is waited for
    photoJobs.push(photos.get(recipe.id, recipe.images[0].id)
      .then((url) => { img.src = url; return img.decode(); })
      .catch(() => photo.remove()));  // missing or offline: the page is printed without it
  }
  const credit = creditLine(recipe);
  return h("article", { class: "book-sheet book-recipe", id: `livre-${n}` },
    h("header", { class: "book-recipe-head" },
      h("p", { class: "book-kicker" }, h("span", { class: "book-num", text: `n° ${n}` }), chapter,
        recipe.type_cuisson ? ` · ${recipe.type_cuisson}` : ""),
      h("h2", { class: "book-recipe-title", text: recipe.nom }),
      facts),
    photo,
    h("div", { class: "book-recipe-body" },
      h("section", { class: "book-ingredients" },
        h("h3", { text: "Ingrédients" }),
        recipe.ingredients.length
          ? h("ul", {}, recipe.ingredients.map((ing) => h("li", {},
            ing.quantite ? h("span", { class: "book-qty", text: ing.quantite }) : null,
            h("span", { text: ing.nom }))))
          : h("p", { class: "book-empty", text: "—" })),
      h("section", { class: "book-steps" },
        h("h3", { text: "Préparation" }),
        recipe.etapes.length
          ? h("ol", {}, recipe.etapes.map((text) => h("li", { text })))
          : h("p", { class: "book-empty", text: "—" }))),
    recipe.notes.trim() ? h("aside", { class: "book-note" }, h("h3", { text: "Le petit mot du chef" }), h("p", { text: recipe.notes })) : null,
    credit || recipe.source
      ? h("footer", { class: "book-recipe-foot" },
        credit ? h("p", { class: "book-credit", text: `— ${credit}` }) : null,
        recipe.source ? h("p", { class: "book-source", text: `Source : ${recipe.source}` }) : null)
      : null);
}

function coverPage(title, dedication, count) {
  return h("section", { class: "book-sheet book-cover" },
    h("img", { class: "book-cover-logo", src: "/app/icon.svg", alt: "", width: 72, height: 72 }),
    h("h1", { class: "book-cover-title", text: title }),
    dedication ? h("p", { class: "book-cover-dedication", text: dedication }) : null,
    h("p", { class: "book-cover-meta", text: `${plural(count, "recette")} · ${printedOn()}` }));
}

function contentsPage(chapters) {
  return h("section", { class: "book-sheet book-contents" },
    h("h2", { class: "book-contents-title", text: "Sommaire" }),
    chapters.map((c) => h("div", { class: "book-contents-chapter" },
      h("h3", { text: c.title }),
      h("ol", {}, c.recipes.map(({ n, recipe }) => h("li", {},
        h("a", { href: `#livre-${n}`, onClick: (e) => { e.preventDefault(); document.getElementById(`livre-${n}`)?.scrollIntoView({ behavior: "smooth" }); } },
          h("span", { class: "book-contents-name", text: recipe.nom }),
          h("span", { class: "book-contents-dots", "aria-hidden": "true" }),
          h("span", { class: "book-contents-num", text: `n° ${n}` }))))))));
}

/** Renders the book page. Returns {update()} to redraw after a sync (the options are kept). */
export function renderBook(main) {
  if (!canPrintBook(state.me)) return locked(main);
  hit("book_open");

  const options = bookOptions(allRecipes(), displayName).filter((o) => o.n > 0);
  const nameOf = (book) => (book === MINE ? state.me.display_name || state.me.username : book ? displayName(book) : "");
  let book = options.some((o) => o.id === MINE) ? MINE : options[0]?.id ?? MINE;
  let titleTouched = false;

  const titleInput = h("input", { type: "text", maxlength: 80, value: defaultTitle(nameOf(book)) });
  titleInput.addEventListener("input", () => { titleTouched = true; paintCover(); });
  const dedication = h("textarea", { rows: 2, maxlength: 300, placeholder: "Par exemple : Pour Léa, avec toutes les recettes de la famille." });
  dedication.addEventListener("input", () => paintCover());
  const bookSelect = h("select", {}, options.map((o) => h("option", { value: o.id, text: `${o.label} (${o.n})`, selected: o.id === book })));
  bookSelect.addEventListener("change", () => {
    book = bookSelect.value;
    if (!titleTouched) titleInput.value = defaultTitle(nameOf(book));
    draw();
  });
  const photosBox = h("input", { type: "checkbox", id: "book-photos", checked: true });
  photosBox.addEventListener("change", () => draw());

  const status = h("p", { class: "hint book-status", role: "status" });
  const printBtn = h("button", { class: "btn btn-primary btn-big", type: "button" }, icon("print", 22), h("span", { text: "Imprimer / PDF" }));
  printBtn.addEventListener("click", () => { hit("book_export"); window.print(); });
  const sheets = h("div", { class: "book", "aria-label": "Aperçu du livre" });

  const field = (label, input) => {
    const id = `book-${Math.random().toString(36).slice(2, 8)}`;
    input.id = id;
    return h("div", { class: "field" }, h("label", { for: id, text: label }), input);
  };
  const toolbar = h("section", { class: "card pad stack book-toolbar" },
    h("div", { class: "row between wrap" },
      h("a", { class: "btn btn-ghost", href: "#/" }, icon("back", 20), h("span", { text: "Toutes les recettes" })),
      h("p", { class: "book-plus-badge", text: "Offre Plus" })),
    h("h1", { class: "serif", text: "Mon livre de recettes" }),
    h("p", { class: "muted", text: "Toutes vos recettes mises en page comme un livre : une couverture, un sommaire, "
      + "puis une recette par page. Choisissez ce qu'il contient, regardez l'aperçu, puis imprimez-le." }),
    h("div", { class: "book-fields" },
      field("Titre sur la couverture", titleInput),
      options.length > 1 ? field("Recettes à mettre dans le livre", bookSelect) : null,
      field("Un petit mot sur la couverture (facultatif)", dedication)),
    h("label", { class: "row check", for: "book-photos" }, photosBox, h("span", { text: "Mettre la première photo de chaque recette" })),
    h("div", { class: "row wrap book-print-row" }, printBtn, status),
    h("p", { class: "hint", text: "Pour un PDF, choisissez « Enregistrer en PDF » comme imprimante. "
      + "Décochez « En-têtes et pieds de page » pour ne pas imprimer l'adresse du site." }));

  let cover = null;
  let count = 0;
  // the title and the note only change the cover: typing does not rebuild every page
  function paintCover() {
    const title = titleInput.value.trim() || defaultTitle(nameOf(book));
    document.title = pdfTitle(title);  // the browser names the PDF after the page title
    if (!cover) return;
    const next = coverPage(title, dedication.value.trim(), count);
    cover.replaceWith(next);
    cover = next;
  }

  let drawing = 0;  // a newer draw makes the photos of an older one irrelevant
  function draw() {
    const run = ++drawing;
    const chapters = bookChapters(allRecipes(), book);
    count = recipeCount(chapters);
    cover = null;
    paintCover();
    if (!count) {
      printBtn.disabled = true;
      status.textContent = "";
      clear(sheets).append(h("p", { class: "card pad muted", text: "Il n'y a pas encore de recette dans ce carnet." }));
      return;
    }
    const photoJobs = [];
    cover = h("div");
    append(clear(sheets), [
      cover,
      contentsPage(chapters),
      chapters.map((c) => c.recipes.map((entry) => recipePage(entry, c.title, photosBox.checked, photoJobs)))]);
    paintCover();
    if (!photoJobs.length) { printBtn.disabled = false; status.textContent = plural(count, "recette"); return; }
    printBtn.disabled = true;
    let loaded = 0;
    status.textContent = `Préparation des photos… 0 sur ${photoJobs.length}`;
    for (const job of photoJobs) {
      job.finally(() => {
        if (run !== drawing) return;
        loaded++;
        status.textContent = `Préparation des photos… ${loaded} sur ${photoJobs.length}`;
      });
    }
    Promise.allSettled(photoJobs).then(() => {
      if (run !== drawing) return;
      printBtn.disabled = false;
      status.textContent = `${plural(count, "recette")}, prêt à imprimer.`;
    });
  }

  clear(main).append(h("div", { class: "container book-view" }, toolbar, sheets));
  draw();
  return { update: draw };
}
