// Pieces of a recipe shown on several screens: its cover (first photo, or the drawing of its category)
// and its favourite star.
import { h, icon } from "./dom.js";
import { photos, setFavorite } from "./state.js";
import { dishArt } from "./art.js";
import { toast } from "./ui.js";
import { hit } from "./usage.js";

// photos are fetched only when they scroll into view
const lazy = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { lazy.unobserve(e.target); e.target.load(); }
  }, { rootMargin: "300px" })
  : null;

/** One photo of `recipe`, loaded when it comes near the screen. */
export function coverImage(recipe, imageId, alt = "") {
  const img = h("img", { alt, decoding: "async" });
  img.load = () => photos.get(recipe.id, imageId).then((url) => { img.src = url; }, () => {});
  if (lazy) lazy.observe(img); else img.load();
  return img;
}

/** A 4:3 box with the first photo, drawn over the category's illustration (seen while it loads, or when there is none). */
export function cover(recipe, alt = recipe.nom) {
  const box = h("div", { class: "cover" }, dishArt(recipe.type_plat));
  if (recipe.images.length) box.append(coverImage(recipe, recipe.images[0].id, alt));
  return box;
}

/** The favourite star: fills and pops once when added, then `onDone()` redraws the screen. */
export function favoriteButton(recipe, onDone) {
  const paint = (on) => {
    button.setAttribute("aria-pressed", String(on));
    button.setAttribute("aria-label", on ? `Retirer ${recipe.nom} des favoris` : `Ajouter ${recipe.nom} aux favoris`);
    button.replaceChildren(icon(on ? "star-filled" : "star", 24));
  };
  const button = h("button", { class: "fav-btn", type: "button" });
  button.addEventListener("click", async () => {
    const on = !recipe.favori;
    try {
      await setFavorite(recipe.id, on);
    } catch (e) { toast(e.message, "error"); return; }
    hit("favorite_toggle");
    paint(on);
    const pop = on && !window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? button.firstChild.animate([{ transform: "scale(1)" }, { transform: "scale(1.2)" }, { transform: "scale(1)" }], { duration: 240, easing: "ease-out" })
      : null;
    if (pop) pop.onfinish = onDone; else onDone();
  });
  paint(recipe.favori);
  return button;
}
