import { install as watchErrors } from "./diagnostics.js";
import { api, reloadWhenTokenChanges, setHandlers, token } from "./api.js";
import { flushUsage } from "./usage.js";
import { h, icon, clear } from "./dom.js";
import { allRecipes, displayName, hydrate, pendingCount, persist, resetState, state, sync } from "./state.js";
import * as store from "./offline.js";
import { actionMenu, hasOpenSheet, initTheme, setBanner, setOffline, skeletonCards, toast, waitingText } from "./ui.js";
import { renderLogin, renderReset } from "./login.js";
import { renderHome } from "./home.js";
import { renderDetail } from "./detail.js";
import { renderBook } from "./bookview.js";
import { renderStats } from "./stats.js";
import { inCookMode, leaveCookMode } from "./kitchen.js";
import { activeTimers } from "./timer-tray.js";
import { WAITING_TEXT, watchForUpdates } from "./freshness.js";
import { clearShopping, renderCourses, syncShopping } from "./courses.js";
import { renderEditor } from "./editor.js";
import { renderAccount } from "./account.js";
import { forgetImportStatus, importStatus, loadImportStatus, openAddSheet, openImportDialog } from "./importer.js";
import { openShareDialog } from "./share.js";
import { ALL, MINE, bookOptions, loadBook, saveBook, validBook } from "./books.js";
import { initTextSize } from "./textsize.js";
import { setPendingDraft, takePendingDraft } from "./importlogic.js";
import { askForTermsIfNeeded } from "./terms-ui.js";
import { inviteFromHash, resetFromHash } from "./invitelink.js";

const root = document.getElementById("root");
let view = null;       // {update()} of the screen showing
let main = null;
let timer = null;
let lastSync = 0;
let loggedIn = false;
let termsChecked = false;  // the server confirmed this person accepted the current conditions

initTheme();
initTextSize();

// ------------------------------------------------------------------ session
let offline = false;
// "Importer" needs a connection (the server reads the recipe) and a server recent enough to do it
const canImport = () => !offline && !!importStatus();
const paintOffline = () => setOffline(offline, pendingCount);
function checkImport() {
  const before = importStatus();
  void loadImportStatus().then((now) => {
    if (!loggedIn) return;
    if (now !== before && view && view.kind === "home") view.update();  // the empty book offers it too
  });
}
// `mode`: "file" (photos, documents, pasted text) or "url" (a website); the editor opens pre-filled for review
function openImport(mode = "file") {
  openImportDialog({
    mode,
    onDone: (draft) => {
      setPendingDraft(draft);
      if (location.hash === "#/nouvelle") route(); else location.hash = "#/nouvelle";
    },
  });
}
// "Ajouter une recette": write one, or import it
function openAdd() {
  openAddSheet({ canImport, onWrite: () => { location.hash = "#/nouvelle"; }, onImport: openImport });
}
function setOnline(ok) {
  const wasOffline = offline;
  offline = !ok;
  paintOffline();
  if (wasOffline && ok && loggedIn) { lastSync = 0; refresh(); }
}
window.addEventListener("mamarmiton:pending", paintOffline);
setHandlers({
  network: setOnline,
  unauthorized: (message) => { if (loggedIn) showLogin("Votre session a expiré. Reconnectez-vous."); void message; },
});
window.addEventListener("offline", () => setOnline(false));
window.addEventListener("online", () => { lastSync = 0; refresh(); });

// the service worker keeps the page itself and the photos available without a connection
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => { navigator.serviceWorker.register("/app/sw.js", { scope: "/" }).catch(() => {}); });
}
// after a deploy every open tab reloads onto the new version, except while that would lose something
const checkForUpdate = watchForUpdates({
  isBusy: () => (view?.kind === "editor" && !!view.dirty?.()) || activeTimers().some((t) => !t.done)
    || inCookMode() || hasOpenSheet(),
  onWaiting: (on) => setBanner(on ? WAITING_TEXT : ""),
});
function forgetPhotosOnDevice() {
  try { if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: "clear-photos" }); } catch { /* ignore */ }
}

// an invitation link (#/invitation/CODE): read once at load and taken out of the address bar. The sign-up
// form opens with it until someone signs in or up (also after signing out, for a device already signed in).
let pendingInvite = inviteFromHash(location.hash);
// a password-reset link (#/nouveau-mot-de-passe/TOKEN, made in /admin): the same, for "choose a new password"
let pendingReset = resetFromHash(location.hash);
if (pendingInvite || pendingReset) history.replaceState(null, "", location.pathname + location.search);

function showLogin(message = "", invite = pendingInvite) {
  if (pendingReset) { showReset(); return; }
  loggedIn = false;
  termsChecked = false;
  clearInterval(timer);
  token.clear();
  resetState();
  forgetImportStatus();
  setPendingDraft(null);
  paintOffline();  // the pending-edits badge belongs to the user who just left
  leaveCookMode();
  view = null;
  main = null;
  document.body.classList.remove("has-tabbar");
  document.querySelectorAll("dialog").forEach((d) => d.close());
  if (location.hash && location.hash !== "#/") history.replaceState(null, "", location.pathname);
  renderLogin(root, { message, invite, onDone: (user) => { pendingInvite = ""; start(user); } });
}

// signed out (as showLogin does), then the reset screen; the link is spent once it worked or was given up
function showReset() {
  const resetToken = pendingReset;
  pendingReset = "";
  showLogin();
  renderReset(root, {
    token: resetToken,
    onDone: (user) => { pendingInvite = ""; start(user); },
    onCancel: () => showLogin(),
  });
}

watchErrors();
const sendUsage = () => void flushUsage((days, moves) => api.sendUsage(days, moves));  // silent; at most every 5 minutes

// accounts made before the conditions existed, or after they changed, are asked once (offline: later)
function checkTerms() {
  if (!loggedIn || termsChecked) return;
  const who = state.me && state.me.username;
  void api.me().then((me) => {
    if (!loggedIn || !state.me || state.me.username !== who) return;
    askForTermsIfNeeded(me, {
      onSignOut: () => { void signOut(); },
      onAccepted: () => { termsChecked = true; },
    });
    if (me.terms_version === me.terms_current || !me.terms_current) termsChecked = true;
  }).catch(() => { /* offline: asked at the next refresh */ });
}

async function accountDeleted() {
  await signOut();
  toast("Votre compte a été supprimé.", "ok");
}

async function signOut() {
  const name = state.me && state.me.username;
  showLogin("");  // first: an in-flight sync must not write the copy back after it is erased
  if (name) { await store.clearUser(name); clearShopping(name); }  // this user's copy, unsent edits and shopping list leave the device
  forgetPhotosOnDevice();
}

let inviteNoticeShown = false;
async function start(user) {
  state.me = user;
  loggedIn = true;
  if (pendingReset && !inviteNoticeShown) {
    inviteNoticeShown = true;  // opened a reset link while already signed in on this device
    toast("Ce lien sert à choisir un nouveau mot de passe. Pour l'utiliser ici, déconnectez-vous d'abord "
      + "(Compte) : la page s'ouvrira ensuite.", "info", { text: "OK", onClick: () => {} });
  } else if (pendingInvite && !inviteNoticeShown) {
    inviteNoticeShown = true;  // opened an invitation link while already signed in on this device
    toast("Ce lien d'invitation sert à créer un nouveau compte. Pour l'utiliser ici, déconnectez-vous d'abord "
      + "(Compte) : le formulaire s'ouvrira avec le code.", "info", { text: "OK", onClick: () => {} });
  }
  void store.saveMe(user);
  buildShell();
  // show the copy kept on the device straight away, then catch up with the server
  const cached = await hydrate(user.username);
  if (!loggedIn) return;
  if (cached) route();
  else {  // first time on this device: card shapes while the book downloads
    main.append(h("div", { class: "container stack", "aria-busy": "true" },
      waitingText("Chargement du carnet…"), h("div", { class: "card-grid" }, skeletonCards())));
  }
  paintOffline();
  checkImport();  // in parallel with the sync below
  try {
    state.users = await api.users();
  } catch { /* shared lists simply stay empty until the next refresh */ }
  let changed = null;
  try {
    changed = await sync();
    await persist();
  } catch (e) {
    if (!loggedIn) return;
    if (!e.offline) toast(e.message, "error");
  }
  lastSync = Date.now();
  checkTerms();
  sendUsage();
  void syncShopping();   // the same list on every device (sends what this device changed offline)
  clearInterval(timer);
  timer = setInterval(() => { if (document.visibilityState === "visible") refresh(); }, 60000);
  if (!cached) route();
  else afterChange(changed);
}

// ------------------------------------------------------------------- shell
// The cocoa top bar on every screen: the brand and the book switcher, plus the four destinations on
// desktop. On phones and tablets the destinations are a bottom tab bar instead.
const DESTINATIONS = [
  { id: "carnet", href: "#/", icon: "book", text: "Carnet" },
  { id: "courses", href: "#/courses", icon: "cart", text: "Courses" },
  { id: "compte", href: "#/compte", icon: "user", text: "Compte" },
];
let navItems = [];        // [{id, el}]: the destinations, in the bar and in the tab bar
let bookLabel = null;     // the name on the book switcher

function destinationOf(kind) {
  if (kind === "courses") return "courses";
  if (kind === "compte" || kind === "stats" || kind === "book") return "compte";
  if (kind === "editor" && location.hash === "#/nouvelle") return "ajouter";
  return "carnet";
}

function paintNav() {
  const active = view ? destinationOf(view.kind) : "";
  for (const { id, el } of navItems) {
    if (id === active) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
  }
}

// the book shown on the Carnet: everything, mine, or one person's (kept per device, checked against the shares)
function currentBook() {
  const options = bookOptions(allRecipes(), displayName);
  const f = state.filters;
  if (f.book === null || f.book === undefined) f.book = loadBook(localStorage, state.me.username);
  f.book = validBook(f.book, options);
  return { options, chosen: options.find((o) => o.id === f.book) };
}

function paintBook() {
  if (!bookLabel || !state.me) return;
  const { chosen } = currentBook();
  bookLabel.textContent = chosen.short;
  bookLabel.parentElement.setAttribute("aria-label", `Carnet affiché : ${chosen.label}. Changer de carnet`);
}

function chooseBook(id) {
  state.filters.book = id;
  saveBook(localStorage, state.me.username, id);
  paintBook();
  if (view?.kind === "home") { view.update(); window.scrollTo(0, 0); } else location.hash = "#/";
}

function bookSwitcher() {
  bookLabel = h("span", { class: "book-btn-label" });
  const chevron = icon("down", 18);
  chevron.classList.add("chevron");
  const button = h("button", { class: "book-btn", type: "button" }, icon("book", 20), bookLabel, chevron);
  return actionMenu({
    button, align: "start", title: "Afficher les recettes de…",
    items: () => {
      const { options, chosen } = currentBook();
      return [
        ...options.map((o) => ({
          icon: o.id === ALL ? "users" : o.id === MINE ? "user" : "book",
          text: o.label, count: o.n, checked: o.id === chosen.id, onClick: () => chooseBook(o.id),
        })),
        { separator: true },
        { icon: "share", text: "Partager mon carnet", onClick: () => openShareDialog({ recipe: null }) },
      ];
    },
  });
}

function buildShell() {
  navItems = [];
  const topnav = h("nav", { class: "topnav", "aria-label": "Navigation principale" });
  const tabbar = h("nav", { class: "tabbar", "aria-label": "Navigation principale" });
  for (const d of DESTINATIONS) {
    const top = h("a", { class: "topnav-item", href: d.href }, icon(d.icon, 20), d.text);
    const tab = h("a", { class: "tab", href: d.href }, icon(d.icon, 24), h("span", { text: d.text }));
    navItems.push({ id: d.id, el: top }, { id: d.id, el: tab });
    topnav.append(top);
    tabbar.append(tab);
  }
  const addTop = h("button", { class: "topnav-item", type: "button", onClick: openAdd }, icon("plus", 20), "Ajouter une recette");
  // under 400 px the last tab says "Ajouter" next to its plus, so the bar stays one line high
  const addTab = h("button", { class: "tab", type: "button", "aria-label": "Ajouter une recette", onClick: openAdd }, icon("plus", 24),
    h("span", { class: "tab-long", text: "Ajouter une recette" }), h("span", { class: "tab-short", text: "Ajouter" }));
  navItems.push({ id: "ajouter", el: addTop }, { id: "ajouter", el: addTab });
  topnav.append(addTop);
  tabbar.append(addTab);

  const topbar = h("header", { class: "topbar" },
    h("a", { class: "brand", href: "#/", "aria-label": "Mamarmiton, retour au carnet", onClick: goHome },
      h("img", { src: "/app/icon.svg", alt: "", width: 34, height: 34 }), h("span", { class: "brand-name", text: "Mamarmiton" })),
    bookSwitcher(),
    topnav);
  main = h("main", { id: "main", tabindex: "-1" });
  clear(root).append(topbar, main, tabbar);
  document.body.classList.add("has-tabbar");
  // the switcher's name is painted by route(), once the recipes are there to check the saved book against
}

// the logo: back to the full recipe list (search, filters cleared; the book and the sort kept)
function goHome() {
  state.filters = { ...state.filters, text: "", category: "", tags: [], quick: false, cooking: "" };
  const onHome = !location.hash || location.hash === "#/";
  if (onHome && view?.kind === "home") route();  // no hashchange fires, so redraw by hand
}

// ----------------------------------------------------------------- routing
function route() {
  if (!loggedIn || !main) return;
  const hash = location.hash || "#/";
  const [, kind, id] = hash.split("/");
  leaveCookMode();
  window.scrollTo(0, 0);
  if (kind === "r" && id) {
    view = renderDetail(main, id, {
      onEdit: (rid) => { location.hash = `#/modifier/${rid}`; },
      onGone: () => { toast("Cette recette n'est plus disponible.", "info"); location.hash = "#/"; },
      onChange: () => view && view.update(),
    });
    view.kind = "detail";
    view.id = id;
  } else if (kind === "courses") {
    view = renderCourses(main);
    view.kind = "courses";
  } else if (kind === "compte") {
    view = renderAccount(main, { onSignOut: signOut, onDeleted: accountDeleted });
    view.kind = "compte";
  } else if (kind === "stats") {
    view = renderStats(main);
    view.kind = "stats";
  } else if (kind === "livre") {
    view = renderBook(main);
    view.kind = "book";
  } else if (kind === "nouvelle") {
    view = renderEditor(main, null, { done: (rid) => { location.hash = `#/r/${rid}`; }, cancel: () => { location.hash = "#/"; },
      draft: takePendingDraft() });
    view.kind = "editor";
  } else if (kind === "modifier" && id) {
    view = renderEditor(main, id, { done: (rid) => { location.hash = `#/r/${rid}`; }, cancel: () => { location.hash = `#/r/${id}`; } });
    view.kind = "editor";
  } else {
    view = renderHome(main, { onNew: () => { location.hash = "#/nouvelle"; }, onImport: () => openImport("file"), canImport });
    view.kind = "home";
  }
  paintNav();
  paintBook();
  // screen readers hear the new screen's title; the editor puts focus in its first field itself
  if (view.kind !== "editor") {
    const title = main.querySelector("h1");
    if (title) title.tabIndex = -1;
    (title || main).focus({ preventScroll: true });
  }
  checkForUpdate();  // left the editor or a recipe: a waiting update can install now
}
// leaving the editor with unsaved changes (Courses, logo, back button…) asks first instead of losing them
window.addEventListener("hashchange", async (e) => {
  if (view?.kind === "editor" && view.dirty?.()) {
    const target = location.hash;
    history.replaceState(null, "", new URL(e.oldURL).hash);  // stay put without re-rendering the form
    if (!(await view.confirmLeave())) return;
    view.discard();
    location.hash = target;
    return;
  }
  route();
});
// keyboard shortcuts, like the desktop app: Ctrl+N new recipe, Ctrl+F search, Ctrl+S save.
// Browsers keep Ctrl+N for "new window" in a normal tab, so Alt+N does the same there.
document.addEventListener("keydown", (e) => {
  if (!loggedIn || !main || document.body.classList.contains("kitchen-open") || document.querySelector("dialog[open]")) return;
  const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
  const alt = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
  if ((ctrl || alt) && e.code === "KeyN") {
    e.preventDefault();
    if (location.hash !== "#/nouvelle") location.hash = "#/nouvelle";
  } else if (ctrl && e.code === "KeyF") {
    const search = main.querySelector("#q");  // built by home.js, only there on the recipe list
    if (!search) return;  // not on the recipe list: leave the browser's own find
    e.preventDefault();
    search.focus();
    search.select();
  } else if (ctrl && e.code === "KeyS" && view?.kind === "editor") {
    e.preventDefault();
    view.submit?.();
  }
});
window.addEventListener("beforeunload", (e) => {
  if (view?.kind === "editor" && view.dirty?.()) e.preventDefault();  // reload / close tab
});

// -------------------------------------------------------------------- sync
async function refresh() {
  if (!loggedIn || Date.now() - lastSync < 5000) return;
  lastSync = Date.now();
  try {
    const changed = await sync();
    afterChange(changed);
    checkTerms();
    sendUsage();
    void syncShopping();
    checkImport();  // asked again only while the last try had no connection
  } catch { /* offline or session ended: the banner / login screen already say so */ }
}

function afterChange(changed) {
  if (!view || !changed || !changed.size) return;
  paintBook();  // a share may have started or ended
  if (view.kind === "home") view.update();
  else if (view.kind === "courses" || view.kind === "book") view.update();
  else if (view.kind === "detail" && changed.has(view.id) && !hasOpenSheet()) view.update();
}
window.addEventListener("mamarmiton:data", () => view && view.kind === "home" && view.update());
// the shopping list changed on another device: redraw it, or the "in the list" state of a recipe
window.addEventListener("mamarmiton:shopping", () => {
  if (view && (view.kind === "courses" || (view.kind === "detail" && !hasOpenSheet()))) view.update();
});
window.addEventListener("mamarmiton:detail", () => view && view.kind === "detail" && view.update());
window.addEventListener("focus", refresh);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });

// -------------------------------------------------------------------- boot
reloadWhenTokenChanges();
(async function boot() {
  if (!token.get()) { showLogin(); return; }
  try {
    // a known user on this device opens at once; the server is asked in the background
    const known = await store.loadMe();
    if (known && known.username) {
      void api.me().then((user) => {
        if (loggedIn && user.username === known.username) { state.me = user; if (view?.kind === "compte") view.update(); }
      }).catch(() => {});
      await start(known);
      return;
    }
    const user = await api.me();
    await start(user);
  } catch (e) {
    if (e.status === 401) { showLogin(pendingInvite || pendingReset ? "" : "Votre session a expiré. Reconnectez-vous."); return; }
    if (e.offline || e.status === 0) {
      clear(root).append(h("main", { class: "login", id: "main" }, h("div", { class: "login-card stack" },
        h("h1", { class: "serif", text: "Mamarmiton" }),
        h("p", { text: e.message }),
        h("button", { class: "btn btn-primary btn-big", type: "button", onClick: () => location.reload(), text: "Réessayer" }))));
      return;
    }
    showLogin(e.message);
  }
})();
