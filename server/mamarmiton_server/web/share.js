import { api } from "./api.js";
import { h, clear } from "./dom.js";
import { hit } from "./usage.js";
import { state, sync } from "./state.js";
import { busy, field, openSheet, toast, undoable } from "./ui.js";
import { formError, loadingRows, setFormError } from "./accountkit.js";

// what a share lets the other person do: read only, read and make their own variant, or edit
const MODES = [["read", "Lecture seule"], ["copy", "Lecture + variantes"], ["edit", "Modification"]];
const HINTS = {
  read: "Elle pourra lire, sans modifier ni faire sa propre version.",
  copy: "Elle pourra lire et créer sa propre variante. Votre nom restera sur la variante.",
  edit: "Elle pourra modifier directement, et créer des variantes.",
};
// older servers send no can_copy: variants were always allowed then
const levelOf = (s) => (s.can_edit ? "edit" : s.can_copy === false ? "read" : "copy");
const modeLabel = (s) => MODES.find(([v]) => v === levelOf(s))[1];
const rights = (level) => [level === "edit", level !== "read"];  // [can_edit, can_copy]
const nameOf = (s) => s.display_name || s.username;

/**
 * Share dialog. `recipe` = a recipe I own (share just that one) or null (share my whole book,
 * and manage the books other people shared with me). `onClose` runs when it closes.
 */
export function openShareDialog({ recipe, onClose }) {
  const isBook = !recipe;
  openSheet({
    title: isBook ? "Partager mon carnet" : `Partager « ${recipe.nom} »`, wide: true, onClose,
    build: () => {
      const body = h("div", { class: "stack-lg" });
      let current = null;  // result of GET /shares
      const status = formError();

      async function act(button, task, okMessage) {
        setFormError(status, "");
        await busy(button, async () => {
          try { await task(); if (okMessage) toast(okMessage, "ok"); await load(); } catch (e) { setFormError(status, e.message); }
        });
      }

      // taking someone away can be taken back: the row goes at once, "Annuler" restores it, the server hears of it after
      function removeWithUndo(row, message, commit) {
        row.hidden = true;
        undoable(message, {
          undo: () => { row.hidden = false; },
          commit: async () => {
            try { await commit(); await load(); } catch (e) { row.hidden = false; toast(e.message, "error"); }
          },
        });
      }

      function modeSelect(value, onChange, label) {
        return h("select", { "aria-label": label, onChange: (e) => onChange(e.target.value) },
          MODES.map(([v, text]) => h("option", { value: v, text, selected: v === value })));
      }

      function givenList(given) {
        if (!given.length) return h("p", { class: "muted", text: isBook ? "Votre carnet n'est partagé avec personne." : "Cette recette n'est partagée avec personne." });
        const setMode = (username, level, select) => act(select, () => (isBook
          ? api.shareBook(username, ...rights(level)) : api.shareRecipe(recipe.id, username, ...rights(level))));
        const unshare = (username) => (isBook ? api.unshareBook(username) : api.unshareRecipe(recipe.id, username));
        return h("ul", { class: "share-list" }, given.map((s) => {
          const row = h("li", { class: "share-row" });
          const select = modeSelect(levelOf(s), (level) => setMode(s.username, level, select), `Droits de ${nameOf(s)}`);
          const stop = h("button", { class: "btn btn-danger btn-small", type: "button", text: "Retirer",
            "aria-label": `Ne plus partager avec ${nameOf(s)}`,
            onClick: () => removeWithUndo(row, `Partage avec ${nameOf(s)} retiré.`, () => unshare(s.username)) });
          row.append(h("span", { class: "grow" }, h("strong", { text: nameOf(s) }), h("br"),
            h("span", { class: "muted", text: `@${s.username}` })), select, stop);
          return row;
        }));
      }

      function addForm(grantees) {
        const candidates = state.users.filter((u) => !grantees.has(u.username));
        if (!candidates.length) {
          return h("p", { class: "muted", text: state.users.length ? "Tout le monde a déjà accès."
            : "Personne d'autre n'a encore de compte. Demandez un code d'invitation à la personne qui gère le carnet." });
        }
        const who = h("select", {}, candidates.map((u) => h("option", { value: u.username, text: nameOf(u) })));
        const how = h("select", { onChange: () => { hint.textContent = HINTS[how.value]; } },
          MODES.map(([v, t]) => h("option", { value: v, text: t })));
        const hint = h("p", { class: "hint", text: HINTS.read });
        const add = h("button", { class: "btn btn-primary", type: "button", text: "Partager" });
        add.addEventListener("click", () => {
          const username = who.value;
          if (username) act(add, async () => {
            await (isBook ? api.shareBook(username, ...rights(how.value)) : api.shareRecipe(recipe.id, username, ...rights(how.value)));
            hit("share_create");
          }, "Partagé.");
        });
        return h("div", { class: "share-form" },
          field({ label: "Avec qui ?", input: who }), field({ label: "Droits", input: how }), add, hint);
      }

      function receivedList() {
        const received = current.books_shared_with_me;
        if (!received.length) return h("p", { class: "muted", text: "Personne ne vous a partagé son carnet." });
        return h("ul", { class: "share-list" }, received.map((s) => {
          const row = h("li", { class: "share-row" });
          const leave = h("button", { class: "btn btn-danger btn-small", type: "button", text: "Ne plus voir ce carnet",
            onClick: () => removeWithUndo(row, `Le carnet de ${nameOf(s)} a disparu de votre liste.`, async () => {
              await api.leaveBook(s.username);
              await sync();
              window.dispatchEvent(new Event("mamarmiton:data"));
            }) });
          row.append(h("span", { class: "grow" }, h("strong", { text: nameOf(s) }), h("br"),
            h("span", { class: "muted", text: modeLabel(s) })), leave);
          return row;
        }));
      }

      function hiddenList(hidden) {
        return h("ul", { class: "share-list" }, hidden.map((x) => {
          const back = h("button", { class: "btn btn-secondary btn-small", type: "button", text: "Remettre" });
          back.addEventListener("click", () => act(back, async () => {
            await api.setHidden(x.recipe_id, false);
            await sync();
            window.dispatchEvent(new Event("mamarmiton:data"));
          }, "Recette remise dans votre liste."));
          return h("li", { class: "share-row" },
            h("span", { class: "grow" }, h("strong", { text: x.nom || "Recette sans nom" }), h("br"),
              h("span", { class: "muted", text: `Carnet de ${nameOf(x)}` })), back);
        }));
      }

      function draw() {
        const given = isBook ? current.book_shared_with : current.recipes_shared.filter((s) => s.recipe_id === recipe.id);
        const grantees = new Set(given.map((s) => s.username));
        const intro = isBook
          ? "Toutes vos recettes seront visibles par les personnes choisies, y compris celles que vous ajouterez plus tard."
          : "Seule cette recette sera visible par les personnes choisies.";
        clear(body).append(
          h("p", { text: intro }),
          h("section", { class: "stack" }, h("h3", { text: "Déjà partagé avec" }), givenList(given)),
          h("section", { class: "stack" }, h("h3", { text: "Ajouter quelqu'un" }), addForm(grantees)),
          status);
        if (!isBook) return;
        body.append(h("section", { class: "stack" }, h("h3", { text: "Carnets partagés avec moi" }), receivedList()));
        const hidden = current.hidden || [];
        if (hidden.length) body.append(h("section", { class: "stack" }, h("h3", { text: "Recettes retirées de ma liste" }), hiddenList(hidden)));
      }

      async function load() {
        try {
          const [shares, users] = await Promise.all([api.shares(), api.users()]);
          state.users = users;
          current = shares;
          draw();
        } catch (e) {
          clear(body).append(h("p", { class: "form-error", role: "alert", text: e.message }));
        }
      }
      body.append(loadingRows());
      load();
      return body;
    },
  });
}
