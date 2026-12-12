// The Compte screen (#/compte): grouped rows like a phone's settings. Each row either changes a setting
// on the spot or opens a sheet; "Mes statistiques" and the printed book keep their own pages.
import { api } from "./api.js";
import { h, icon, clear } from "./dom.js";
import { pendingCount, state, sync } from "./state.js";
import { THEMES, busy, confirmSheet, field, openSheet, setFieldError, setTheme, showPasswordToggle, themeChoice, toast } from "./ui.js";
import { EXPLANATION, hit, setUsageEnabled, usageEnabled } from "./usage.js";
import { BACKUP_ACCEPT, OFFLINE_MESSAGE, backupFileName, importSummary } from "./backuplogic.js";
import { buildReport } from "./diagnostics.js";
import { TEXT_SIZES, applyTextSize, textSize } from "./textsize.js";
import { setShowCooks, showCooks } from "./cooks.js";
import { isInstalled, openInstallDialog } from "./install-ui.js";
import { LEGAL_LINKS } from "./terms.js";
import { canPrintBook } from "./printbook.js";
import { MORE_ROOM, spaceLines } from "./space.js";
import { invitePanel } from "./invite-ui.js";
import { openShareDialog } from "./share.js";
import { chipChoice, formError, loadingRows, setFormError } from "./accountkit.js";

// ------------------------------------------------------------------ rows
const withValue = (value) => (value ? h("span", { class: "account-row-value" }, value) : null);

/** A row that opens something: a sheet (`onClick`) or another page (`href`). The whole row is the button. */
function row({ icon: name, label, value = null, href = null, onClick = null }) {
  const content = [icon(name, 24), h("span", { class: "account-row-label", text: label }), withValue(value), icon("next", 20)];
  return href
    ? h("a", { class: "account-row", href }, content)
    : h("button", { class: "account-row", type: "button", onClick }, content);
}

/** A row with an on/off switch; `onChange(on)` runs at once. */
function switchRow({ icon: name, label, help, checked, onChange }) {
  const input = h("input", { type: "checkbox", role: "switch", checked, onChange: () => onChange(input.checked) });
  return h("label", { class: "account-row switch" }, icon(name, 24),
    h("span", { class: "account-row-label" }, label, h("span", { class: "account-row-help", text: help })), input);
}

/** A row with a few words to choose from underneath: one tap changes it. */
function choiceRow({ icon: name, label, options, value, onPick }) {
  return h("div", { class: "account-row account-choice" },
    h("span", { class: "account-choice-head" }, icon(name, 24), h("span", { class: "account-row-label", text: label })),
    chipChoice({ options, value, label, onPick }));
}

function group(title, ...rows) {
  const id = `account-${title.toLowerCase().replace(/\W+/g, "-")}`;
  return h("section", { class: "account-group", "aria-labelledby": id },
    h("h2", { class: "t-label account-group-title", id, text: title }),
    h("div", { class: "card account-list" }, rows));
}

const planName = () => (canPrintBook(state.me) ? "Plus" : "Base");

function profileCard() {
  const name = state.me.display_name || state.me.username;
  return h("section", { class: "card account-profile", "aria-label": "Mon profil" },
    h("span", { class: "account-avatar", "aria-hidden": "true", text: name.slice(0, 1).toUpperCase() }),
    h("div", { class: "grow" },
      h("p", { class: "account-name", text: name }),
      h("p", { class: "t-meta", text: `@${state.me.username}` })),
    h("span", { class: "tag account-plan", text: `Formule ${planName()}` }));
}

// ------------------------------------------------------------------ sheets
// What a problem report is about. "other" asks the person to say what it is.
const KINDS = [["bug", "Un problème"], ["idea", "Une idée"], ["other", "Autre chose"]];
const PLACEHOLDERS = {
  bug: "Décrivez ce qui s'est passé, avec vos mots.",
  idea: "Qu'aimeriez-vous que Mamarmiton sache faire ?",
  other: "Votre message, avec vos mots.",
};

/** "Signaler un problème": a message to the person who runs Mamarmiton, with the error log if wanted. */
export function openReportDialog() {
  openSheet({
    title: "Signaler un problème",
    build: (close) => {
      let kind = "bug";
      const message = h("textarea", { rows: 6, maxlength: 4000, required: true, placeholder: PLACEHOLDERS.bug });
      const messageField = field({ label: "Votre message", input: message });
      const other = h("input", { type: "text", maxlength: 80, placeholder: "Par exemple : une question, un merci…" });
      const otherField = field({ label: "De quoi s'agit-il ?", input: other });
      otherField.hidden = true;
      const kinds = chipChoice({ options: KINDS, value: kind, label: "C'est à propos de", onPick: (value) => {
        kind = value;
        message.placeholder = PLACEHOLDERS[value];
        otherField.hidden = value !== "other";
        if (value === "other") other.focus();
      } });
      const attach = h("input", { type: "checkbox", id: "report-log", checked: true });
      const error = formError();
      const send = h("button", { class: "btn btn-primary", type: "submit", text: "Envoyer" });
      const form = h("form", { class: "stack", novalidate: true },
        h("p", { text: "Votre message arrive directement à la personne qui s'occupe de Mamarmiton." }),
        kinds, otherField, messageField,
        h("label", { class: "check", for: "report-log" }, attach, h("span", { text: "Joindre le journal des erreurs (aide à comprendre)" })),
        error,
        h("div", { class: "row end wrap" }, h("button", { class: "btn btn-ghost", type: "button", onClick: close, text: "Annuler" }), send));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        setFormError(error, "");
        setFieldError(otherField, kind === "other" && !other.value.trim() ? "Dites en quelques mots de quoi il s'agit." : "");
        setFieldError(messageField, message.value.trim() ? "" : "Écrivez quelques mots avant d'envoyer.");
        if (otherField.querySelector("[aria-invalid=true]")) { other.focus(); return; }
        if (!message.value.trim()) { message.focus(); return; }
        await busy(send, async () => {
          try {
            await api.sendReport(buildReport(message.value, attach.checked, window, { category: kind, categoryOther: other.value }));
            toast("Merci, votre message a été envoyé.", "ok");
            close();
          } catch (err) { setFormError(error, err.offline ? "Pas de connexion pour le moment. Réessayez plus tard." : err.message); }
        });
      });
      queueMicrotask(() => message.focus());
      return form;
    },
  });
}

/** "Mon espace": recipes, photo storage and AI imports, used and allowed. Fresh numbers from /me. */
function openSpaceSheet() {
  openSheet({
    title: "Mon espace",
    build: () => {
      const body = h("div", { class: "stack" }, loadingRows());
      const draw = (me) => {
        const lines = spaceLines(me);
        clear(body).append(...(lines.length ? [...lines.map(spaceLine), h("p", { class: "muted", text: MORE_ROOM })]
          : [h("p", { class: "muted", text: "Votre espace n'est pas encore indiqué par le serveur." })]));
      };
      const who = state.me && state.me.username;
      api.me().then((me) => {
        if (!state.me || state.me.username !== who) return;  // signed out or switched meanwhile
        state.me = { ...state.me, ...me };
        draw(state.me);
      }).catch(() => draw(state.me));  // offline: the numbers from the last start
      return body;
    },
  });
}

function spaceLine(line) {
  const id = `space-${line.key}`;
  return h("div", { class: `space-line is-${line.level} stack` },
    h("div", { class: "row between space-head" }, h("label", { for: id, text: line.label }), h("span", { class: "space-value", text: line.text })),
    line.limit ? h("progress", { id, max: String(line.limit), value: String(Math.min(line.used, line.limit)) }) : null,
    line.note ? h("p", { class: "t-meta", text: line.note }) : null);
}

/** "Sauvegarde": download a backup of my recipes, or add the recipes of a backup file. */
function openBackupSheet() {
  openSheet({
    title: "Sauvegarde de mes recettes",
    build: () => {
      const message = formError();
      const say = (err) => setFormError(message, err.offline ? OFFLINE_MESSAGE : err.message);
      const download = h("button", { class: "btn btn-secondary btn-big btn-block", type: "button" }, icon("download", 20), "Télécharger une sauvegarde");
      download.addEventListener("click", () => busy(download, async () => {
        setFormError(message, "");
        try {
          const url = URL.createObjectURL(await api.exportBackup());
          const link = h("a", { href: url, download: backupFileName() });
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10_000);  // after the browser has started the download
          hit("backup_export");
          toast("Votre sauvegarde est téléchargée.", "ok");
        } catch (err) { say(err); }
      }));
      const picker = h("input", { type: "file", accept: BACKUP_ACCEPT, hidden: true });
      const upload = h("button", { class: "btn btn-secondary btn-big btn-block", type: "button" }, icon("upload", 20), "Importer une sauvegarde");
      upload.addEventListener("click", () => { setFormError(message, ""); picker.click(); });
      picker.addEventListener("change", () => {
        const file = picker.files && picker.files[0];
        picker.value = "";
        if (!file) return;
        busy(upload, async () => {
          try {
            const result = await api.importBackup(file);
            hit("backup_import");
            toast(importSummary(result), "ok");
            try { await sync(); } catch { /* the next sync picks the new recipes up */ }
            window.dispatchEvent(new Event("mamarmiton:data"));
          } catch (err) { say(err); }
        });
      });
      return h("div", { class: "stack" },
        h("p", { text: "Une sauvegarde garde toutes vos recettes et leurs photos dans un seul fichier." }),
        h("p", { class: "muted", text: "Si vous aviez Mamarmiton sur ordinateur, choisissez le fichier « recette.json » de votre dossier Mamarmiton." }),
        download, upload, picker, message);
    },
  });
}

function openPasswordSheet() {
  openSheet({
    title: "Changer le mot de passe",
    build: (close) => {
      const input = (autocomplete) => h("input", { type: "password", autocomplete, required: true });
      const old = input("current-password");
      const next = input("new-password");
      const again = input("new-password");
      const oldField = field({ label: "Mot de passe actuel", input: old });
      const nextField = field({ label: "Nouveau mot de passe", input: next });
      const againField = field({ label: "Nouveau mot de passe (encore une fois)", input: again });
      const error = formError();
      const save = h("button", { class: "btn btn-primary", type: "submit", text: "Changer le mot de passe" });
      const form = h("form", { class: "stack", novalidate: true },
        oldField, nextField, againField, showPasswordToggle(old, next, again), error,
        h("div", { class: "row end wrap" }, h("button", { class: "btn btn-ghost", type: "button", onClick: close, text: "Annuler" }), save));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        setFormError(error, "");
        setFieldError(oldField, old.value ? "" : "Entrez votre mot de passe actuel.");
        setFieldError(nextField, next.value ? "" : "Choisissez un nouveau mot de passe.");
        setFieldError(againField, next.value && next.value !== again.value ? "Les deux nouveaux mots de passe ne sont pas identiques." : "");
        const wrong = [[old, !old.value], [next, !next.value], [again, next.value !== again.value]].find(([, bad]) => bad);
        if (wrong) { wrong[0].focus(); return; }
        await busy(save, async () => {
          try {
            await api.changePassword(old.value, next.value);
            toast("Mot de passe changé. Vos autres appareils sont déconnectés.", "ok");
            close();
          } catch (err) { setFormError(error, err.message); }
        });
      });
      queueMicrotask(() => old.focus());
      return form;
    },
  });
}

/** "Inviter quelqu'un": one invitation (a link, a QR code and a code); only admins can make them. */
function openInviteSheet() {
  openSheet({
    title: "Inviter quelqu'un",
    build: (close) => {
      const note = h("input", { type: "text", maxlength: 100, placeholder: "ex. pour Tata Marie" });
      const error = formError();
      const create = h("button", { class: "btn btn-primary", type: "submit", text: "Créer l'invitation" });
      const result = h("div", { class: "stack" });
      const form = h("form", { class: "stack", novalidate: true },
        h("p", { text: "Une invitation permet à une personne de créer son compte : envoyez-lui le lien, ou faites-lui scanner le code QR. Elle ne sert qu'une fois." }),
        field({ label: "Pour qui ? (facultatif)", input: note }), error,
        h("div", { class: "row end wrap" }, h("button", { class: "btn btn-ghost", type: "button", onClick: close, text: "Fermer" }), create), result);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        setFormError(error, "");
        await busy(create, async () => {
          try {
            const invite = await api.createInvite(note.value.trim());
            create.hidden = true;  // one invitation per form: a second click would make a second code
            clear(result).append(h("h3", { text: "Invitation prête" }), invitePanel(invite));
            result.scrollIntoView({ block: "nearest" });
          } catch (err) { setFormError(error, err.message); }
        });
      });
      queueMicrotask(() => note.focus());
      return form;
    },
  });
}

/** "Informations légales": the three pages, each in a new tab. */
function openLegalSheet() {
  openSheet({
    title: "Informations légales",
    build: () => h("nav", { class: "account-list", "aria-label": "Informations légales" },
      LEGAL_LINKS.map(([href, text]) => h("a", { class: "account-row", href, target: "_blank", rel: "noopener" },
        icon("file", 24), h("span", { class: "account-row-label", text }), icon("next", 20)))),
  });
}

/** "Supprimer mon compte": the one step nothing can undo, so it asks for the password and says what goes. */
function openDeleteSheet({ onDeleted }) {
  openSheet({
    title: "Supprimer mon compte",
    build: (close) => {
      const password = h("input", { type: "password", autocomplete: "current-password", required: true });
      const passwordField = field({ label: "Votre mot de passe, pour confirmer", input: password });
      const error = formError();
      const remove = h("button", { class: "btn btn-danger-solid", type: "submit", text: "Supprimer définitivement mon compte" });
      const form = h("form", { class: "stack", novalidate: true },
        h("p", { text: "Votre compte sera supprimé pour de bon, avec toutes vos recettes, leurs photos, vos favoris, "
          + "votre liste de courses et vos partages. Les personnes avec qui vous partagiez des recettes ne les verront plus." }),
        h("p", { text: "Les variantes que d'autres ont faites de vos recettes leur restent, avec votre prénom en crédit. "
          + "Les sauvegardes du serveur sont effacées d'elles-mêmes au bout de quelques semaines." }),
        h("p", { class: "muted", text: "Pour garder vos recettes, téléchargez d'abord une sauvegarde (Compte, « Sauvegarde de mes recettes »)." }),
        passwordField, showPasswordToggle(password), error,
        h("div", { class: "row end wrap" }, h("button", { class: "btn btn-secondary", type: "button", onClick: close, text: "Annuler" }), remove));
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        setFormError(error, "");
        setFieldError(passwordField, password.value ? "" : "Entrez votre mot de passe.");
        if (!password.value) { password.focus(); return; }
        await busy(remove, async () => {
          try {
            await api.deleteAccount(password.value);
          } catch (err) {
            setFormError(error, err.offline ? "Pas de connexion pour le moment. Réessayez plus tard." : err.message);
            password.value = "";
            return;
          }
          close();
          onDeleted();
        });
      });
      queueMicrotask(() => password.focus());
      return form;
    },
  });
}

// ------------------------------------------------------------------ the screen
async function signOutAsked(button, onSignOut) {
  if (pendingCount > 0) {
    const plural = pendingCount > 1;
    const ok = await confirmSheet({ title: "Modifications non envoyées", danger: true, confirmText: "Me déconnecter quand même",
      cancelText: "Rester connecté",
      message: `${pendingCount} modification${plural ? "s" : ""} faite${plural ? "s" : ""} hors ligne ne ${plural ? "sont" : "est"} pas encore envoyée${plural ? "s" : ""} et sera perdue.` });
    if (!ok) return;
  }
  await busy(button, async () => { try { await api.logout(); } catch { /* the token is dropped anyway */ } });
  onSignOut();
}

/** The Compte screen. `onSignOut()` after signing out, `onDeleted()` after the account is deleted. */
export function renderAccount(main, { onSignOut, onDeleted }) {
  const profile = h("div");
  const paintProfile = () => { if (state.me) clear(profile).append(profileCard()); };
  paintProfile();

  const plus = canPrintBook(state.me);
  const signOut = row({ icon: "logout", label: "Se déconnecter", onClick: () => signOutAsked(signOut, onSignOut) });
  const isAdmin = !!(state.me && state.me.is_admin);

  clear(main).append(h("div", { class: "container narrow stack-lg account" },
    h("h1", { text: "Compte" }),
    profile,
    group("Mon carnet",
      row({ icon: "users", label: "Partages", onClick: () => openShareDialog({ recipe: null }) }),
      row({ icon: "book", label: "Imprimer mon livre de recettes", href: "#/livre",
        value: plus ? null : h("span", { class: "book-plus-badge", text: "Plus" }) }),
      row({ icon: "chart", label: "Mes statistiques", href: "#/stats" }),
      // the v5 account dialog held the backup: it stays with the recipes it saves
      row({ icon: "download", label: "Sauvegarde de mes recettes", onClick: openBackupSheet })),
    group("Affichage",
      choiceRow({ icon: "text-size", label: "Taille du texte", options: TEXT_SIZES, value: textSize(),
        onPick: (value) => applyTextSize(value, true) }),
      choiceRow({ icon: "contrast", label: "Thème", options: THEMES, value: themeChoice(), onPick: setTheme }),
      switchRow({ icon: "history", label: "Afficher combien de fois j'ai fait chaque recette",
        help: "Compté quand vous appuyez sur « Terminer » à la dernière étape du mode cuisine.", checked: showCooks(),
        onChange: (on) => {
          setShowCooks(on);
          window.dispatchEvent(new Event("mamarmiton:detail"));  // a recipe page behind redraws
        } })),
    group("Mon compte",
      row({ icon: "storage", label: "Mon espace", onClick: openSpaceSheet }),
      row({ icon: "key", label: "Changer le mot de passe", onClick: openPasswordSheet }),
      isAdmin ? row({ icon: "user-plus", label: "Inviter quelqu'un", onClick: openInviteSheet }) : null,
      isInstalled() ? null : row({ icon: "phone", label: "Installer l'application", onClick: openInstallDialog })),
    group("Aide",
      row({ icon: "message", label: "Signaler un problème", onClick: openReportDialog }),
      row({ icon: "shield", label: "Informations légales", onClick: openLegalSheet }),
      switchRow({ icon: "info", label: "Partager des statistiques d'utilisation anonymes", help: EXPLANATION,
        checked: usageEnabled(), onChange: setUsageEnabled }),
      isAdmin ? row({ icon: "globe", label: "Administration", href: "/admin" }) : null,
      signOut),
    h("button", { class: "account-delete", type: "button", onClick: () => openDeleteSheet({ onDeleted }) },
      icon("trash", 24), "Supprimer mon compte")));
  return { update: paintProfile };
}
