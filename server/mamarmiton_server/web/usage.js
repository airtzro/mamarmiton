// Anonymous usage counters: how many times per day each feature was used, plus the aisle corrections
// of the shopping list (the ingredient word and the two aisles, to improve the automatic aisles).
// Never sent: recipe names or content, search words, who you are. Kept in localStorage and sent with
// the sync (POST /usage), then cleared. The switch in "Mon compte" stops both.
// The same list exists in mamarmiton_server/usage.py (a test keeps them equal).

export const EVENTS = [
  "recipe_open", "recipe_create", "recipe_edit", "recipe_delete", "recipe_hide", "delete_undo", "variant_create",
  "search", "favorite_toggle", "photo_add", "pdf_import", "url_import", "pdf_export",
  "kitchen_open", "kitchen_finish", "timer_start", "shopping_add", "shopping_open", "shopping_copy_or_print", "shopping_aisle_change",
  "tag_filter", "tag_add", "share_create", "sync_conflict_shown", "update_banner_click",
  "backup_export", "backup_import", "install_help", "install_done",
  "book_open", "book_export", "book_locked",
  "invite_link_open", "sort_most_cooked", "reset_link_open",
];
export const ACTIVE = "active";  // 1 per day: "the app was used today"
export const EXPLANATION =
  "Pour savoir quelles fonctions servent vraiment, l'application compte combien de fois par jour chaque fonction est "
  + "utilisée (par exemple « une recette ouverte », « une liste de courses copiée »). Quand vous rangez un article "
  + "de la liste de courses dans un autre rayon, le nom de l'ingrédient et les deux rayons sont aussi envoyés, pour "
  + "améliorer le classement automatique. Ces données sont anonymes : elles ne contiennent ni le nom de vos recettes, "
  + "ni vos recherches, ni votre nom, et ne sont pas associées à votre compte. Rien n'est envoyé à une société "
  + "extérieure, seulement à votre serveur Mamarmiton.";

const KEY = "mamarmiton.usage";
const OFF_KEY = "mamarmiton.usage.off";
const MOVES_KEY = "mamarmiton.usage.moves";
const MAX_MOVES = 500;   // kept while offline; the oldest go first
const KEEP_DAYS = 90;
const SEND_EVERY_MS = 5 * 60 * 1000;

export const localDay = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** A counter over any Storage-like object (tests pass a fake). Every method swallows its errors. */
export function createCounter({ storage, now = () => new Date() } = {}) {
  let days = null;
  let lastTry = 0;
  const read = () => {
    if (days) return days;
    days = {};
    try {
      const data = JSON.parse(storage.getItem(KEY) || "{}");
      if (data && typeof data === "object") {
        for (const [day, events] of Object.entries(data)) {
          if (events && typeof events === "object") days[day] = { ...events };
        }
      }
    } catch { /* unreadable: start again */ }
    return days;
  };
  const save = () => { try { storage.setItem(KEY, JSON.stringify(days)); } catch { /* private mode, full */ } };
  const prune = () => {
    const limit = localDay(new Date(now().getTime() - KEEP_DAYS * 86400000));
    for (const day of Object.keys(days)) if (day < limit) delete days[day];
  };
  const isEnabled = () => { try { return storage.getItem(OFF_KEY) !== "1"; } catch { return true; } };
  const readMoves = () => {
    try {
      const list = JSON.parse(storage.getItem(MOVES_KEY) || "[]");
      return Array.isArray(list) ? list.filter((m) => m && typeof m === "object") : [];
    } catch { return []; }
  };
  const saveMoves = (list) => { try { storage.setItem(MOVES_KEY, JSON.stringify(list)); } catch { /* private mode, full */ } };

  return {
    enabled: isEnabled,
    setEnabled(value) {
      try {
        if (value) storage.removeItem(OFF_KEY);
        else { storage.setItem(OFF_KEY, "1"); storage.removeItem(KEY); storage.removeItem(MOVES_KEY); }
      } catch { /* ignore */ }
      if (!value) days = {};
    },
    hit(event) {
      try {
        if (!EVENTS.includes(event) || !isEnabled()) return;
        read();
        const day = localDay(now());
        const today = (days[day] ||= {});
        today[event] = (today[event] || 0) + 1;
        if (today[ACTIVE] === undefined) today[ACTIVE] = 1;
        prune();
        save();
      } catch { /* never in the way */ }
    },
    /** An ingredient moved to another aisle: `word` is its folded key, `from` its automatic aisle. */
    move(word, from, to) {
      try {
        if (!isEnabled() || !word || from === to) return;
        const list = readMoves();
        list.push({ day: localDay(now()), word, from, to });
        saveMoves(list.slice(-MAX_MOVES));
      } catch { /* never in the way */ }
    },
    /** Take back the last move of `word` to `to` that is still waiting (the person pressed "Annuler"). */
    unmove(word, to) {
      try {
        const list = readMoves();
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].word === word && list[i].to === to) { list.splice(i, 1); saveMoves(list); return; }
        }
      } catch { /* never in the way */ }
    },
    pendingMoves: () => readMoves(),
    /** What is waiting to be sent (a 0 means "already sent"). */
    snapshot() {
      read();
      const out = {};
      for (const [day, events] of Object.entries(days)) {
        const waiting = Object.fromEntries(Object.entries(events).filter(([, n]) => n > 0));
        if (Object.keys(waiting).length) out[day] = waiting;
      }
      return out;
    },
    acknowledge(sent) {
      read();
      for (const [day, events] of Object.entries(sent)) {
        const mine = days[day];
        if (!mine) continue;
        for (const [event, n] of Object.entries(events)) {
          if (event in mine) mine[event] = event === ACTIVE ? 0 : Math.max(0, mine[event] - n);
        }
        days[day] = Object.fromEntries(Object.entries(mine).filter(([e, n]) => n > 0 || e === ACTIVE));
      }
      save();
    },
    /** send(days, moves) must resolve on a 2xx. Silent on any failure; at most one try every 5 minutes. */
    async flush(send, { force = false } = {}) {
      try {
        if (!isEnabled()) return false;
        const t = now().getTime();
        if (!force && lastTry && t - lastTry < SEND_EVERY_MS) return false;
        const batch = this.snapshot();
        const moves = readMoves();
        if (!Object.keys(batch).length && !moves.length) return false;
        lastTry = t;
        await send(batch, moves);
        this.acknowledge(batch);
        saveMoves(readMoves().slice(moves.length));   // moves made while sending stay for next time
        return true;
      } catch { return false; }
    },
  };
}

let shared = null;
function counter() {
  if (shared) return shared;
  let storage;
  try { storage = window.localStorage; } catch { storage = null; }
  const memory = new Map();
  shared = createCounter({ storage: storage || {
    getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v), removeItem: (k) => memory.delete(k) } });
  return shared;
}

export const hit = (event) => counter().hit(event);
export const usageEnabled = () => counter().enabled();
export const setUsageEnabled = (value) => counter().setEnabled(value);
export const flushUsage = (send) => counter().flush(send);
export const logAisleMove = (word, from, to) => counter().move(word, from, to);
export const unlogAisleMove = (word, to) => counter().unmove(word, to);
