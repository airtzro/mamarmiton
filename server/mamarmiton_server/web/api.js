// Talks to the Mamarmiton API. The token lives in localStorage (this origin only).

const TOKEN_KEY = "mamarmiton.token";
const CLIENT_HEADER = "web/1";  // sent as X-Mamarmiton-Client on every request
const RELOAD_KEY = "mamarmiton.upgradeReload";
const RELOAD_GUARD_MS = 60_000;

// The server always serves the current web app, so a 426 ("too old") is cured by one reload.
// The timestamp in sessionStorage stops a reload loop if the answer persists.
export function reloadOnceForUpgrade(storage, reload, now = Date.now()) {
  try {
    const last = storage.getItem(RELOAD_KEY);
    if (last !== null && now - Number(last) < RELOAD_GUARD_MS) return false;
    storage.setItem(RELOAD_KEY, String(now));
  } catch { return false; }
  reload();
  return true;
}

export class ApiError extends Error {
  constructor(status, message, detail = null, offline = false) {
    super(message);
    this.status = status;
    this.detail = detail;  // the raw "detail" of the server (a dict on 409 conflicts)
    this.offline = offline;
  }
}

export const token = {
  get() { try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; } },
  set(value) { try { localStorage.setItem(TOKEN_KEY, value); } catch { /* private mode */ } memory = value; },
  clear() { try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } memory = ""; },
};
let memory = "";  // fallback when localStorage is unavailable
const currentToken = () => token.get() || memory;

/** Another tab signed in, out, or as someone else: this tab's state belongs to the old session, and
 * its queued offline edits must never go out under another person's token. Start again from scratch. */
export function reloadWhenTokenChanges(win = window) {
  win.addEventListener("storage", (event) => {
    if (event.key === TOKEN_KEY || event.key === null) win.location.reload();
  });
}

let onUnauthorized = () => {};
let onNetwork = () => {};
export function setHandlers(handlers) {
  onUnauthorized = handlers.unauthorized || onUnauthorized;
  onNetwork = handlers.network || onNetwork;
}

function friendlyMessage(status, detail, retryAfter) {
  if (status === 429) {
    const minutes = Math.ceil(Number(retryAfter) / 60);
    const wait = minutes > 0 ? ` (environ ${minutes} minute${minutes > 1 ? "s" : ""})` : "";
    return `Trop d'essais. Patientez un peu${wait}, puis réessayez.`;
  }
  if (typeof detail === "string") return detail;
  if (detail && typeof detail.message === "string") return detail.message;
  if (status === 413) return "Fichier trop lourd.";
  if (status === 422) return "Certaines informations ne sont pas valides.";
  if (status >= 500) return "Le serveur a un souci, réessayez dans un instant.";
  return "Une erreur est survenue.";
}

export async function request(method, path, { json, form, auth = true, signal, bearer } = {}) {
  const headers = { "X-Mamarmiton-Client": CLIENT_HEADER };
  const init = { method, headers, signal, cache: "no-store" };
  const sent = bearer || (auth ? currentToken() : "");
  if (sent) headers.Authorization = `Bearer ${sent}`;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (form) {
    init.body = form;
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    onNetwork(false);
    throw new ApiError(0, "Impossible de joindre le serveur. Vérifiez la connexion Internet.", null, true);
  }
  onNetwork(true);
  if (response.ok) return response;

  let detail = null;
  try { detail = (await response.json()).detail ?? null; } catch { /* no JSON body */ }
  const message = friendlyMessage(response.status, detail, response.headers.get("Retry-After"));
  if (response.status === 426 && typeof window !== "undefined") {
    try { reloadOnceForUpgrade(window.sessionStorage, () => window.location.reload()); } catch { /* ignore */ }
  }
  if (response.status === 401 && auth) onUnauthorized(message);
  throw new ApiError(response.status, message, detail);
}

const json = async (promise) => (await promise).json();
const user = (name) => encodeURIComponent(name);

export const api = {
  login: (username, password, device) => json(request("POST", "/auth/login", { json: { username, password, device }, auth: false })),
  register: (body) => json(request("POST", "/auth/register", { json: body, auth: false })),
  resetCheck: (token) => json(request("POST", "/auth/reset/check", { json: { token }, auth: false })),
  resetPassword: (token, password, device) => json(request("POST", "/auth/reset", { json: { token, password, device }, auth: false })),
  /** ``bearer``: end that session instead of the stored one (a refused admin sign-in). */
  logout: (bearer) => request("POST", "/auth/logout", bearer ? { bearer } : {}),
  me: () => json(request("GET", "/me")),
  myStats: () => json(request("GET", "/me/stats")),
  changePassword: (old_password, new_password) => request("POST", "/me/password", { json: { old_password, new_password } }),
  acceptTerms: (version) => json(request("POST", "/me/terms", { json: { version } })),
  /** "Supprimer mon compte": everything goes, for good. Returns {recipes, photos}. */
  deleteAccount: (password) => json(request("POST", "/me/delete", { json: { password } })),
  users: () => json(request("GET", "/users")),
  sendUsage: (days, aisle_moves = []) => request("POST", "/usage", { json: { client: CLIENT_HEADER, days, aisle_moves } }),
  getShopping: () => json(request("GET", "/shopping")),
  putShopping: (list, base_version) => json(request("PUT", "/shopping", { json: { list, base_version } })),
  sendReport: (report) => json(request("POST", "/reports", { json: report })),
  createInvite: (note) => json(request("POST", "/invites", { json: { note } })),

  sync: (since) => json(request("GET", `/recipes?since=${Number(since) || 0}`)),
  putRecipe: (id, recipe, base_version) => json(request("PUT", `/recipes/${id}`, { json: { recipe, base_version } })),
  deleteRecipe: (id) => request("DELETE", `/recipes/${id}`),
  setFavorite: (id, on) => request(on ? "PUT" : "DELETE", `/recipes/${id}/favorite`),
  setHidden: (id, on) => request(on ? "PUT" : "DELETE", `/recipes/${id}/hidden`),
  /** `seconds` (optional): time spent in kitchen mode. Servers older than migration 12 ignore the body. */
  addCook: (id, cookId, seconds) => json(request("PUT", `/recipes/${id}/cooks/${cookId}`,
    Number.isFinite(seconds) ? { json: { duration_s: Math.max(0, Math.round(seconds)) } } : {})),
  removeCook: (id, cookId) => json(request("DELETE", `/recipes/${id}/cooks/${cookId}`)),

  uploadImage(id, file) {
    const form = new FormData();
    form.append("file", file, file.name || "photo.jpg");
    return json(request("POST", `/recipes/${id}/images`, { form }));
  },
  deleteImage: (id, imageId) => request("DELETE", `/recipes/${id}/images/${imageId}`),
  async imageBlob(id, imageId) { return (await request("GET", `/recipes/${id}/images/${imageId}`)).blob(); },

  importStatus: () => json(request("GET", "/import/status")),
  /** Read a recipe from photos, files and/or a pasted text. Can take two minutes on the NAS: `signal` cancels. */
  importRecipe(files, text, signal) {
    const form = new FormData();
    for (const file of files) form.append("files", file, file.name || "photo.jpg");
    if (text && text.trim()) form.append("text", text);
    return json(request("POST", "/import/recipe", { form, signal }));
  },
  /** Read a recipe from the address of a web page (the server fetches it, a few seconds). */
  importUrl: (url, signal) => json(request("POST", "/import/url", { json: { url }, signal })),

  /** My recipes and photos as a zip (a Blob). */
  async exportBackup() { return (await request("GET", "/export")).blob(); },
  /** Add the recipes of a backup (.json or .zip) to my book: {added, skipped, invalid, photos}. */
  importBackup(file) {
    const form = new FormData();
    form.append("file", file, file.name || "sauvegarde.json");
    return json(request("POST", "/import/backup", { form }));
  },

  shares: () => json(request("GET", "/shares")),
  shareBook: (name, can_edit, can_copy) => request("PUT", `/shares/book/${user(name)}`, { json: { can_edit, can_copy } }),
  unshareBook: (name) => request("DELETE", `/shares/book/${user(name)}`),
  leaveBook: (name) => request("DELETE", `/shares/received/${user(name)}`),
  shareRecipe: (id, name, can_edit, can_copy) => request("PUT", `/recipes/${id}/shares/${user(name)}`, { json: { can_edit, can_copy } }),
  makeVariant: (id) => json(request("POST", `/recipes/${id}/variant`)),
  unshareRecipe: (id, name) => request("DELETE", `/recipes/${id}/shares/${user(name)}`),
};
