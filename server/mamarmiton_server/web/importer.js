// "Ajouter une recette" and "Importer une recette": a photo of a cookbook page, a file (PDF, Word…), a pasted
// text or the address of a recipe website is read by the server (OCR + local model on the NAS, no cloud)
// and opens in the editor as a new recipe to check.
import { api } from "./api.js";
import { hit } from "./usage.js";
import { h, icon, clear } from "./dom.js";
import { field, openSheet, waitingText } from "./ui.js";
import {
  NO_OCR_MESSAGE, acceptAttribute, addFiles, aiCredits, aiCreditsText, draftFromImport, formatSize, kindOf, normalizeStatus, readyProblem, urlProblem,
} from "./importlogic.js";

const GIVE_UP_MS = 200_000;  // the NAS can take two minutes: never cut it short before that
const GIVE_UP_URL_MS = 70_000;  // a website answers in seconds (the server stops at 45 s)
const SLOW_MS = 20_000;  // after this long, the waiting text says it may take a while
const SLOW_TEXT = { file: "Cela peut prendre une à deux minutes.", url: "Le site met du temps à répondre." };

let status = null;   // normalized GET /import/status, null = this server cannot import
let known = false;   // false: not asked yet, or the last try had no connection
let asking = null;

export const importStatus = () => status;

/** Ask the server (once) whether it can import. Resolves the status, null when it cannot. */
export function loadImportStatus() {
  if (known) return Promise.resolve(status);
  if (!asking) {
    asking = api.importStatus().then((raw) => { status = normalizeStatus(raw); known = true; }, (e) => {
      status = null;
      known = e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429;  // an old server: 404, for good
    }).then(() => status).finally(() => { asking = null; });
  }
  return asking;
}

/** After an import: fetch the credits left again, quietly (the next dialog shows them). */
function refreshCredits() {
  if (!status || !status.aiCredits) return;
  api.importStatus().then((raw) => { if (status) status = { ...status, aiCredits: aiCredits(raw || {}) }; }, () => {});
}

/** After a sign-out: the next account may be on another server version. */
export function forgetImportStatus() { status = null; known = false; }

function fileInput({ accept, capture = false, multiple = false, onFiles }) {
  const input = h("input", { type: "file", accept, class: "sr-only", tabindex: "-1", "aria-hidden": "true", multiple });
  if (capture) input.setAttribute("capture", "environment");
  input.addEventListener("change", () => { const list = [...input.files]; input.value = ""; if (list.length) onFiles(list); });
  return input;
}

const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");

// ------------------------------------------------------------ "Ajouter une recette"
function addChoice(iconName, title, help, onClick, disabled = false) {
  return h("button", { class: "add-choice", type: "button", onClick, disabled },
    h("span", { class: "add-choice-icon" }, icon(iconName, 28)),
    h("span", { class: "add-choice-text" }, h("strong", { text: title }), h("span", { text: help })));
}

/**
 * The sheet of the "Ajouter une recette" tab: write a recipe, or import one from a file, a photo or a site.
 * `canImport()` says whether this device and server can import; the choices then say why they cannot.
 */
export function openAddSheet({ canImport, onWrite, onImport }) {
  const can = canImport();
  const st = status;
  // the chosen action runs once the sheet is gone: its opener takes the focus back, which must not steal it from the next screen
  let next = null;
  openSheet({
    title: "Ajouter une recette",
    onClose: () => { if (next) setTimeout(next, 0); },
    build: (close) => {
      const choose = (action) => () => { next = action; close(); };
      const offHelp = st ? "Il faut une connexion pour importer." : "Indisponible : hors ligne, ou ce serveur ne sait pas encore lire les recettes.";
      const fileHelp = st && st.ocr ? "Photo d'un livre ou d'une fiche, PDF, Word, ou un texte copié." : "Un texte copié, un document Word ou LibreOffice.";
      const noSites = can && !st.url;
      return h("div", { class: "add-choices" },
        addChoice("pencil", "Écrire une recette", "Saisissez le titre, les ingrédients et les étapes.", choose(onWrite)),
        addChoice("camera", "Importer un fichier ou une photo", can ? fileHelp : offHelp, choose(() => onImport("file")), !can),
        addChoice("globe", "Importer depuis un site", noSites ? "Ce serveur ne sait pas encore lire les sites." : can ? "Marmiton, 750g, Cuisine AZ…" : offHelp,
          choose(() => onImport("url")), !can || noSites));
    },
  });
}

// ----------------------------------------------------------- "Importer une recette"
// A source is what the person gives: {el, problem(), focus(), read(signal) -> {result, files}, cleanup()}.

/** Photos, PDF, documents and a pasted text; files can be dropped on it (desktop browsers). */
function fileSource(st, showErrors) {
  let files = [];
  const urls = new Map();   // File -> object URL of its thumbnail
  const revoke = (file) => { const url = urls.get(file); if (url) URL.revokeObjectURL(url); urls.delete(file); };
  const thumbUrl = (file) => { if (!urls.has(file)) urls.set(file, URL.createObjectURL(file)); return urls.get(file); };

  const add = (list) => {
    const result = addFiles(files, list, st);
    files = result.files;
    showErrors(result.errors);
    draw();
  };
  const camera = fileInput({ accept: "image/*", capture: true, onFiles: add });
  const picker = fileInput({ accept: acceptAttribute(st), multiple: true, onFiles: add });

  const text = h("textarea", { rows: 7, maxlength: 100000, placeholder: "Collez ici la recette : son nom, les ingrédients, les étapes…" });
  const textBox = field({ label: "Le texte de la recette", input: text });
  textBox.hidden = true;
  const showText = () => { textBox.hidden = false; pasteBtn.hidden = true; text.focus(); };

  const shootLabel = h("span", { text: "Prendre une photo" });
  const chooseBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: () => picker.click() }, icon("file", 20), "Choisir un fichier");
  const shootBtn = st.ocr ? h("button", { class: "btn btn-secondary", type: "button", onClick: () => camera.click() }, icon("camera", 20), shootLabel) : null;
  const pasteBtn = h("button", { class: "btn btn-secondary", type: "button", onClick: showText }, icon("paste", 20), "Coller un texte");

  const list = h("ul", { class: "import-files", "aria-label": "Fichiers choisis" });
  const zone = h("div", { class: "import-zone" },
    icon("upload", 32),
    h("p", { class: "import-zone-text", text: "Glissez des photos ou des fichiers ici, ou choisissez-les :" }),
    h("div", { class: "row wrap center" }, chooseBtn, shootBtn, pasteBtn));
  const el = h("div", { class: "stack" },
    h("p", { text: "Une recette prise en photo, un fichier ou un texte : Mamarmiton la recopie pour vous, puis vous la vérifiez." }),
    st.ocr ? null : h("p", { class: "import-note", text: NO_OCR_MESSAGE }),
    zone, list, textBox, camera, picker);

  function draw() {
    clear(list);
    let page = 0;
    files.forEach((file) => {
      const isImage = kindOf(file) === "image";
      const title = isImage ? `Page ${++page}` : file.name;
      const thumb = isImage
        ? h("img", { class: "import-thumb", alt: "", src: thumbUrl(file) })
        : h("span", { class: "import-thumb is-doc", "aria-hidden": "true" }, icon("file", 26));
      list.append(h("li", { class: "import-file" }, thumb,
        h("span", { class: "import-file-text" }, h("strong", { text: title }),
          h("span", { class: "muted", text: isImage ? formatSize(file.size) : `${kindOf(file) === "pdf" ? "PDF" : "Document"} · ${formatSize(file.size)}` })),
        h("button", { class: "btn btn-icon btn-ghost", type: "button", "aria-label": `Retirer ${title}`,
          onClick: () => { files = files.filter((f) => f !== file); revoke(file); showErrors([]); draw(); } }, icon("trash", 20))));
    });
    list.hidden = !files.length;
    shootLabel.textContent = files.some((f) => kindOf(f) === "image") ? "Ajouter une page" : "Prendre une photo";
  }

  let depth = 0;   // dragenter / dragleave also fire for the children
  const over = (on) => zone.classList.toggle("is-over", on);
  el.addEventListener("dragenter", (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; over(true); } });
  el.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
  el.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) over(false); });
  el.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    over(false);
    add([...e.dataTransfer.files]);
  });
  draw();

  return {
    el,
    problem: () => readyProblem(files, text.value),
    focus: () => (textBox.hidden ? chooseBtn : text).focus(),
    read: async (signal) => {
      const sent = [...files];
      return { result: await api.importRecipe(sent, text.value, signal), files: sent };
    },
    cleanup: () => { for (const file of [...urls.keys()]) revoke(file); },
  };
}

/** The address of a recipe page on a website. */
function urlSource(readNow) {
  const address = h("input", { type: "url", inputmode: "url", autocapitalize: "none", autocomplete: "off", spellcheck: "false",
    placeholder: "https://www.marmiton.org/recettes/…" });
  address.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); readNow(); } });
  return {
    el: h("div", { class: "stack" },
      h("p", { text: "Mamarmiton recopie la recette de la page d'un site, puis vous la vérifiez." }),
      field({ label: "Adresse d'une page de recette (Marmiton, 750g, Cuisine AZ…)", input: address,
        help: "Ouvrez la recette sur le site, copiez l'adresse en haut de l'écran, puis collez-la ici." })),
    problem: () => urlProblem(address.value),
    focus: () => address.focus(),
    read: async (signal) => ({ result: await api.importUrl(address.value.trim(), signal), files: [] }),
    cleanup() {},
  };
}

const elapsedText = (s) => (s < 60 ? `Depuis ${s} seconde${s > 1 ? "s" : ""}` : `Depuis ${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")}`);

/**
 * The import dialog. `mode` is "file" (photos, documents, pasted text) or "url" (a website).
 * `onDone(draft)` gets {recipe, warnings, dishPhoto} (see importlogic.draftFromImport).
 */
export function openImportDialog({ mode, onDone }) {
  const st = status;
  if (!st) return;
  const fromSite = mode === "url";
  let controller = null;
  let waiting = false;
  let closed = false;
  let ticker = null;
  let draft = null;
  let stopReason = "";

  const errors = h("div", { class: "form-error import-errors", role: "alert" });
  const showErrors = (list) => clear(errors).append(...list.map((text) => h("p", { text })));
  const source = fromSite ? urlSource(() => read()) : fileSource(st, showErrors);

  const form = h("div", { class: "stack" },
    st.aiCredits ? h("p", { class: "hint", text: aiCreditsText(st.aiCredits) }) : null,
    source.el, errors);

  // waiting: shimmer words (announced) over the outline of the editor's fields (decoration)
  const elapsed = h("p", { class: "muted import-elapsed" });
  const slowNote = waitingText(SLOW_TEXT[mode]);
  const line = (width) => h("span", { class: `skel skel-line${width ? ` ${width}` : ""}` });
  const wait = h("div", { class: "import-wait", hidden: true, "aria-busy": "true" },
    waitingText("Lecture de la recette…"), slowNote, elapsed,
    h("div", { class: "import-skel", "aria-hidden": "true" },
      h("span", { class: "skel skel-field" }), h("span", { class: "skel skel-field" }),
      line(), line("short"), line(), line("short")));

  const cancelBtn = h("button", { class: "btn btn-secondary btn-big", type: "button", text: "Annuler",
    onClick: () => (waiting ? stop("cancel") : dialog.close()) });
  const readBtn = h("button", { class: "btn btn-primary btn-big", type: "button", onClick: () => read() }, icon("scan", 22), "Lire la recette");

  // abort() without a reason: fetch then rejects with an AbortError, which api.request passes through
  const stop = (why) => { stopReason = why; if (controller) controller.abort(); };

  function setWaiting(on) {
    waiting = on;
    form.hidden = on;
    readBtn.hidden = on;
    wait.hidden = !on;
    slowNote.hidden = true;
    (on ? cancelBtn : readBtn).focus();
  }

  async function read() {
    const problem = source.problem();
    if (problem) { showErrors([problem]); source.focus(); return; }
    showErrors([]);
    controller = new AbortController();
    stopReason = "";
    const giveUp = setTimeout(() => stop("timeout"), fromSite ? GIVE_UP_URL_MS : GIVE_UP_MS);
    const slow = setTimeout(() => { slowNote.hidden = false; }, SLOW_MS);
    const started = Date.now();
    const tick = () => { elapsed.textContent = elapsedText(Math.round((Date.now() - started) / 1000)); };
    tick();
    ticker = setInterval(tick, 1000);
    setWaiting(true);
    try {
      const { result, files } = await source.read(controller.signal);
      if (closed) return;
      if (fromSite) hit("url_import");
      else refreshCredits();
      draft = draftFromImport(result, files);
      waiting = false;
      dialog.close();
    } catch (e) {
      if (closed) return;
      if (e.name !== "AbortError") showErrors([e.message]);
      else if (stopReason === "timeout") showErrors([fromSite ? "Le site met trop de temps à répondre. Réessayez dans un moment." : "La lecture prend trop de temps. Réessayez avec moins de pages, ou un peu plus tard."]);
      setWaiting(false);
    } finally {
      clearTimeout(giveUp);
      clearTimeout(slow);
      clearInterval(ticker);
      controller = null;
    }
  }

  // a file dropped beside the drop zone must not make the browser leave the app
  const keepPage = (e) => { if (hasFiles(e)) e.preventDefault(); };
  const body = h("div", { class: "import" }, form, wait);
  body.addEventListener("dragover", keepPage);
  body.addEventListener("drop", keepPage);

  const dialog = openSheet({
    title: fromSite ? "Importer depuis un site" : "Importer un fichier ou une photo",
    build: () => body,
    actions: () => [cancelBtn, readBtn],
    onClose: () => {
      closed = true;
      clearInterval(ticker);
      if (controller) controller.abort();
      source.cleanup();
      // the editor opens once this sheet has given the focus back to its opener, so it keeps its own focus
      if (draft) setTimeout(() => onDone(draft), 0);
    },
  });
  // a tap beside the window must not throw away two minutes of reading
  dialog.el.addEventListener("click", (e) => { if (waiting && e.target === dialog.el) e.stopImmediatePropagation(); }, true);
  source.focus();
}
