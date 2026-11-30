// "Installer l'application": how to put Mamarmiton on the home screen (iPhone, Android) or the desktop (computer).
// The page is already a PWA (manifest + service worker); this only tells people it can be installed, and how.
// Where the browser offers its own install prompt (Chrome, Edge, Samsung Internet), one button opens it.

export const PLATFORMS = [["ios", "iPhone / iPad"], ["android", "Android"], ["desktop", "Ordinateur"]];
const DISMISS_KEY = "mamarmiton.install.dismissed";
const DISMISS_DAYS = 30;

/** {os, browser} from what the browser says about itself. iPadOS pretends to be a Mac, but a Mac has no touch screen. */
export function detectPlatform({ userAgent = "", maxTouchPoints = 0 } = {}) {
  const ua = String(userAgent);
  let os = "desktop";
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)) os = "ios";
  else if (/Android/.test(ua)) os = "android";
  let browser = "other";
  if (/SamsungBrowser/.test(ua)) browser = "samsung";
  else if (/Edg(e|A|iOS)?\//.test(ua)) browser = "edge";
  else if (/Firefox|FxiOS/.test(ua)) browser = "firefox";
  else if (/CriOS|Chrome|Chromium|OPR\//.test(ua)) browser = "chrome";
  else if (/Safari/.test(ua)) browser = "safari";
  return { os, browser };
}

/** The steps to follow, in plain words, for that system and browser. */
export function installSteps(os, browser) {
  if (os === "ios") {
    const share = browser === "safari"
      ? "Touchez le bouton Partager (un carré avec une flèche vers le haut), en bas de l'écran sur iPhone, en haut sur iPad."
      : "Touchez le bouton Partager (un carré avec une flèche vers le haut), dans la barre d'adresse ou dans le menu.";
    const steps = [share,
      "Faites défiler la liste et touchez « Sur l'écran d'accueil ».",
      "Touchez « Ajouter » en haut à droite : l'icône Mamarmiton apparaît sur votre écran d'accueil."];
    if (browser !== "safari") steps.push("Vous ne trouvez pas ? Ouvrez cette page dans Safari et recommencez.");
    return steps;
  }
  if (os === "android") {
    if (browser === "samsung") {
      return ["Touchez le menu (les trois traits) en bas de l'écran.",
        "Touchez « Ajouter la page à », puis « Écran d'accueil ».",
        "Confirmez avec « Ajouter » : l'icône Mamarmiton apparaît sur votre écran d'accueil."];
    }
    if (browser === "firefox") {
      return ["Touchez le menu (les trois points) à côté de la barre d'adresse.",
        "Touchez « Ajouter à l'écran d'accueil » (ou « Installer »).",
        "Confirmez avec « Ajouter » : l'icône Mamarmiton apparaît sur votre écran d'accueil."];
    }
    return ["Touchez le menu (les trois points) en haut à droite.",
      "Touchez « Installer l'application » (ou « Ajouter à l'écran d'accueil »).",
      "Confirmez avec « Installer » : l'icône Mamarmiton apparaît sur votre écran d'accueil."];
  }
  if (browser === "safari") {
    return ["Dans la barre de menus en haut de l'écran, cliquez sur « Fichier ».",
      "Cliquez sur « Ajouter au Dock », puis sur « Ajouter ».",
      "Mamarmiton s'ouvre désormais depuis le Dock, comme une application."];
  }
  if (browser === "firefox") {
    return ["Firefox ne sait pas installer un site comme une application.",
      "Ouvrez cette page dans Google Chrome ou Microsoft Edge, puis suivez les étapes « Ordinateur ».",
      "Ou gardez simplement Mamarmiton dans vos favoris : appuyez sur Ctrl + D (⌘ + D sur Mac)."];
  }
  if (browser === "edge") {
    return ["Cliquez sur le menu (les trois points « … ») en haut à droite.",
      "Choisissez « Applications », puis « Installer Mamarmiton ».",
      "Confirmez avec « Installer » : Mamarmiton s'ouvre dans sa propre fenêtre et apparaît dans le menu Démarrer."];
  }
  return ["Cliquez sur l'icône d'installation à droite de la barre d'adresse (un écran avec une flèche).",
    "Si elle n'y est pas : menu (les trois points) en haut à droite, « Caster, enregistrer et partager », puis « Installer la page en tant qu'application ».",
    "Confirmez avec « Installer » : Mamarmiton s'ouvre dans sa propre fenêtre, comme une application."];
}

/** True when the page already runs as the installed app (home-screen icon, desktop window). */
export function isInstalled(win = globalThis) {
  try {
    if (win.navigator && win.navigator.standalone) return true;  // iOS
    return ["standalone", "fullscreen", "minimal-ui", "window-controls-overlay"]
      .some((mode) => win.matchMedia && win.matchMedia(`(display-mode: ${mode})`).matches);
  } catch { return false; }
}

/** Whether "Plus tard" was pressed less than DISMISS_DAYS ago. A missing or broken value counts as never. */
export function recentlyDismissed(stored, now = Date.now()) {
  const at = Number(stored);
  return Number.isFinite(at) && at > 0 && at <= now && now - at < DISMISS_DAYS * 86_400_000;
}

export function shouldOfferInstall(win = globalThis) {
  if (isInstalled(win)) return false;
  try { return !recentlyDismissed(win.localStorage.getItem(DISMISS_KEY)); } catch { return true; }
}

export function dismissInstall() {
  try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* ignore */ }
}

// ----------------------------------------------------- the browser's own prompt
let deferred = null;
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();  // shown from our button instead of a surprise mini-bar
    deferred = e;
    window.dispatchEvent(new Event("mamarmiton:installable"));
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    window.dispatchEvent(new Event("mamarmiton:installed"));
  });
}

export const canPromptInstall = () => !!deferred;

/** Opens the browser's install window. Resolves true if the person accepted. */
export async function promptInstall() {
  if (!deferred) return false;
  const e = deferred;
  deferred = null;  // a prompt can be used only once
  try {
    await e.prompt();
    const { outcome } = await e.userChoice;
    return outcome === "accepted";
  } catch { return false; }
}
