import { install as watchErrors } from "./diagnostics.js";
import { api, reloadWhenTokenChanges, setHandlers, token } from "./api.js";
import { flushUsage } from "./usage.js";
import { h, icon, clear } from "./dom.js";
import { hydrate, pendingCount, persist, resetState, state, sync } from "./state.js";
import * as store from "./offline.js";
import { hasOpenDialog, initTheme, isDark, setBanner, setOffline, toast, toggleTheme } from "./ui.js";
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
import { openAccountDialog, openReportDialog } from "./account.js";
import { forgetImportStatus, importStatus, loadImportStatus, openImportDialog } from "./importer.js";
import { initTextSize } from "./textsize.js";
import { setPendingDraft, takePendingDraft } from "./importlogic.js";
import { askForTermsIfNeeded } from "./terms-ui.js";
import { inviteFromHash, resetFromHash } from "./invitelink.js";

const root = document.getElementById("root");
let view = null;       // {update()} of the screen showing
let main = null;
let topbar = null;
let accountLabel = null;  // the name and plan shown on the account button
let importBtn = null;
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
const paintImport = () => { if (importBtn) importBtn.hidden = !canImport(); };
const paintOffline = () => { setOffline(offline, pendingCount); paintImport(); };
function checkImport() {
  const before = importStatus();
  void loadImportStatus().then((now) => {
    if (!loggedIn) return;
    paintImport();
    if (now !== before && view && view.kind === "home") view.update();  // the empty book offers it too
  });
}
function openImport() {
  openImportDialog({
    onDone: (draft) => {
      setPendingDraft(draft);
      if (location.hash === "#/nouvelle") route(); else location.hash = "#/nouvelle";
    },
  });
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
    || inCookMode() || hasOpenDialog(),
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
      + "(Mon compte) : la page s'ouvrira ensuite.", "info", { text: "OK", onClick: () => {} });
  } else if (pendingInvite && !inviteNoticeShown) {
    inviteNoticeShown = true;  // opened an invitation link while already signed in on this device
    toast("Ce lien d'invitation sert à créer un nouveau compte. Pour l'utiliser ici, déconnectez-vous d'abord "
      + "(Mon compte) : le formulaire s'ouvrira avec le code.", "info", { text: "OK", onClick: () => {} });
  }
  void store.saveMe(user);
  buildShell();
  // show the copy kept on the device straight away, then catch up with the server
  const cached = await hydrate(user.username);
  if (!loggedIn) return;
  if (cached) route();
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
// the plan names, as the server stores them (tier) and shows them
const TIER_NAMES = { base: "Base", plus: "Plus" };

// top-right account button: the name, and under it the plan ("Base" or "Plus")
function paintAccount() {
  if (!accountLabel || !state.me) return;
  const plan = TIER_NAMES[state.me.tier];
  clear(accountLabel).append(
    h("span", { class: "account-name", text: state.me.display_name || state.me.username }),
    ...(plan ? [h("span", { class: "account-tier", text: plan })] : []));
}

function buildShell() {
  const themeBtn = h("button", { class: "btn btn-icon btn-topbar", type: "button", "aria-label": "Changer entre thème clair et sombre" });
  const paintTheme = () => { clear(themeBtn).append(icon(isDark() ? "sun" : "moon", 22)); };
  themeBtn.addEventListener("click", () => { toggleTheme(); paintTheme(); });
  paintTheme();
  topbar = h("header", { class: "topbar" },
    h("a", { class: "brand", href: "#/", "aria-label": "Mamarmiton, retour aux recettes", onClick: goHome },
      h("img", { src: "/app/icon.svg", alt: "", width: 36, height: 36 }), h("span", { class: "serif", text: "Mamarmiton" })),
    h("div", { class: "topbar-actions" },
      h("a", { class: "btn btn-accent", href: "#/nouvelle", "aria-label": "Nouvelle recette" }, icon("plus", 20), h("span", { class: "btn-label", text: "Nouvelle recette" })),
      importBtn = h("button", { class: "btn btn-topbar", type: "button", hidden: !canImport(), "aria-label": "Importer une recette",
        title: "Importer une recette (photo, fichier ou texte)", onClick: openImport }, icon("scan", 22), h("span", { class: "btn-label", text: "Importer" })),
      h("a", { class: "btn btn-topbar", href: "#/courses", "aria-label": "Courses" }, icon("cart", 22), h("span", { class: "btn-label", text: "Courses" })),
      themeBtn,
      h("button", { class: "btn btn-topbar", type: "button", "aria-label": "Mon compte", onClick: () => openAccountDialog({ onSignOut: signOut, onDeleted: accountDeleted }) },
        icon("user", 22), accountLabel = h("span", { class: "btn-label account-label" }))));
  paintAccount();
  main = h("main", { id: "main", tabindex: "-1" });
  // bottom-right, where websites put their help button
  const report = h("button", { class: "report-fab", type: "button", "aria-label": "Signaler un problème", title: "Signaler un problème",
    onClick: openReportDialog }, icon("message", 24), h("span", { class: "report-fab-label", text: "Signaler un problème" }));
  clear(root).append(topbar, main, report);
}

// the logo: back to the full recipe list (search, filters and open book cleared, sort kept)
function goHome() {
  state.filters = { ...state.filters, text: "", category: "", tags: [], book: null };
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
    view = renderHome(main, { onNew: () => { location.hash = "#/nouvelle"; }, onImport: openImport, canImport });
    view.kind = "home";
  }
  if (view.kind !== "editor") main.focus({ preventScroll: true });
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
  if (view.kind === "home") view.update();
  else if (view.kind === "courses" || view.kind === "book") view.update();
  else if (view.kind === "detail" && changed.has(view.id) && !hasOpenDialog()) view.update();
}
window.addEventListener("mamarmiton:data", () => view && view.kind === "home" && view.update());
// the shopping list changed on another device: redraw it, or the "in the list" state of a recipe
window.addEventListener("mamarmiton:shopping", () => {
  if (view && (view.kind === "courses" || (view.kind === "detail" && !hasOpenDialog()))) view.update();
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
        if (loggedIn && user.username === known.username) { state.me = user; paintAccount(); }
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
