import { api, token } from "./api.js";
import { h, clear } from "./dom.js";
import { busy, showPasswordToggle } from "./ui.js";
import { legalLinks, termsCheckbox } from "./terms-ui.js";
import { hit } from "./usage.js";

const deviceName = () => "Navigateur web";

function field(label, input, hint) {
  const id = `f-${Math.random().toString(36).slice(2, 8)}`;
  input.id = id;
  return h("div", { class: "field" },
    h("label", { for: id, text: label }),
    input,
    hint ? h("p", { class: "hint", text: hint }) : null);
}

/** Login / register screen. `onDone(user)` is called once the token is stored.
 *  `invite`: a code from an invitation link, which opens the sign-up form with it filled in. */
export function renderLogin(root, { message = "", invite: linkedCode = "", onDone }) {
  let mode = linkedCode ? "register" : "login";
  if (linkedCode) hit("invite_link_open");
  const card = h("div", { class: "login-card" });
  const wrap = h("main", { class: "login", id: "main" },
    h("div", { class: "login-brand" },
      h("img", { src: "/app/icon.svg", alt: "", width: 72, height: 72, class: "login-logo" }),
      h("h1", { class: "serif", text: "Mamarmiton" }),
      h("p", { class: "muted", text: "Le carnet de recettes de la famille" })),
    card,
    legalLinks("legal-links login-legal"));
  clear(root).append(wrap);
  document.title = "Connexion · Mamarmiton";

  function draw(note = message) {
    const error = h("p", { class: "form-error", role: "alert" });
    if (note) error.textContent = note;
    const username = h("input", { type: "text", name: "username", autocomplete: "username", autocapitalize: "none",
      autocorrect: "off", spellcheck: "false", required: true });
    const password = h("input", { type: "password", name: "password", required: true,
      autocomplete: mode === "login" ? "current-password" : "new-password" });
    const display = h("input", { type: "text", name: "display_name", autocomplete: "name", maxlength: 60 });
    const invite = h("input", { type: "text", name: "invite", autocomplete: "off", autocapitalize: "characters",
      spellcheck: "false", required: true, value: linkedCode });
    const confirm = h("input", { type: "password", name: "confirm", autocomplete: "new-password", required: true });
    const terms = termsCheckbox("register-terms");
    const submit = h("button", { class: "btn btn-primary btn-big", type: "submit",
      text: mode === "login" ? "Se connecter" : "Créer mon compte" });

    const form = h("form", { class: "stack", novalidate: true },
      h("h2", { class: "serif", text: mode === "login" ? "Bienvenue" : "Créer un compte" }),
      mode === "register" ? h("p", { class: "muted", text: linkedCode
        ? "Vous avez été invité·e : le code est déjà rempli. Choisissez votre nom d'utilisateur et votre mot de passe."
        : "Il faut un code d'invitation, donné par la personne qui gère le carnet." }) : null,
      mode === "register" ? field("Code d'invitation", invite) : null,
      mode === "register" ? field("Votre prénom", display, "Il sera visible des personnes qui partagent leurs recettes avec vous.") : null,
      field("Nom d'utilisateur", username,
        mode === "register" ? "2 à 32 lettres minuscules, chiffres, point, tiret ou souligné." : null),
      field("Mot de passe", password),
      mode === "register" ? field("Mot de passe (encore une fois)", confirm) : null,
      mode === "register" ? showPasswordToggle(password, confirm) : showPasswordToggle(password),
      mode === "register" ? terms.label : null,
      error,
      submit,
      mode === "login" ? h("details", { class: "forgot" },
        h("summary", { text: "Mot de passe oublié ?" }),
        h("p", { class: "muted", text: "Demandez à la personne qui gère le carnet un lien pour choisir un nouveau mot de passe. "
          + "Vos recettes ne sont pas touchées." })) : null,
      h("button", { class: "btn btn-link", type: "button",
        onClick: () => { mode = mode === "login" ? "register" : "login"; draw(""); },
        text: mode === "login" ? "J'ai un code d'invitation : créer un compte" : "J'ai déjà un compte : me connecter" }));

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      if (!username.value.trim() || !password.value) { error.textContent = "Entrez votre nom d'utilisateur et votre mot de passe."; return; }
      if (mode === "register") {
        if (!invite.value.trim()) { error.textContent = "Entrez le code d'invitation."; return; }
        if (password.value !== confirm.value) { error.textContent = "Les deux mots de passe ne sont pas identiques."; return; }
        if (!terms.box.checked) {
          error.textContent = "Cochez la case pour accepter les conditions d'utilisation et la politique de confidentialité.";
          terms.box.focus();
          return;
        }
      }
      await busy(submit, async () => {
        try {
          const result = mode === "login"
            ? await api.login(username.value.trim(), password.value, deviceName())
            : await api.register({ username: username.value.trim(), password: password.value, device: deviceName(),
              invite: invite.value.trim(), display_name: display.value.trim(), accept_terms: terms.box.checked });
          token.set(result.token);
          onDone(result.user);
        } catch (e) {
          error.textContent = e.message;
          password.value = "";
          password.focus();
        }
      });
    });
    clear(card).append(form);
    (mode === "register" ? (invite.value ? display : invite) : username).focus();
  }
  draw();
}

/** "Choisir un nouveau mot de passe", opened by a reset link made in /admin (#/nouveau-mot-de-passe/<token>).
 *  `onDone(user)` once the new password is set (this device is then signed in); `onCancel()` back to the login. */
export function renderReset(root, { token: resetToken, onDone, onCancel }) {
  hit("reset_link_open");
  const card = h("div", { class: "login-card" });
  clear(root).append(h("main", { class: "login", id: "main" },
    h("div", { class: "login-brand" },
      h("img", { src: "/app/icon.svg", alt: "", width: 72, height: 72, class: "login-logo" }),
      h("h1", { class: "serif", text: "Mamarmiton" })),
    card,
    legalLinks("legal-links login-legal")));
  document.title = "Nouveau mot de passe · Mamarmiton";
  const back = () => h("button", { class: "btn btn-link", type: "button", onClick: onCancel, text: "Aller à la page de connexion" });
  clear(card).append(h("p", { class: "muted", role: "status", text: "Vérification du lien…" }));

  api.resetCheck(resetToken).then((who) => {
    const password = h("input", { type: "password", name: "password", autocomplete: "new-password", required: true });
    const confirm = h("input", { type: "password", name: "confirm", autocomplete: "new-password", required: true });
    // lets the browser's password manager save the new password under the right name
    const username = h("input", { type: "text", name: "username", autocomplete: "username", value: who.username,
      readOnly: true, hidden: true });
    const error = h("p", { class: "form-error", role: "alert" });
    const submit = h("button", { class: "btn btn-primary btn-big", type: "submit", text: "Enregistrer le mot de passe" });
    const form = h("form", { class: "stack", novalidate: true },
      h("h2", { class: "serif", text: "Nouveau mot de passe" }),
      h("p", {}, "Pour le compte de ", h("strong", { text: who.display_name || who.username }),
        h("span", { class: "muted", text: ` (@${who.username})` }), "."),
      username,
      field("Nouveau mot de passe", password, "Au moins 8 caractères. Une phrase facile à retenir marche très bien."),
      field("Nouveau mot de passe (encore une fois)", confirm),
      showPasswordToggle(password, confirm),
      h("p", { class: "muted", text: "Vos autres appareils seront déconnectés : ils vous redemanderont ce nouveau mot de passe." }),
      error, submit, back());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      if (!password.value) { error.textContent = "Choisissez un mot de passe."; return; }
      if (password.value !== confirm.value) { error.textContent = "Les deux mots de passe ne sont pas identiques."; return; }
      await busy(submit, async () => {
        try {
          const result = await api.resetPassword(resetToken, password.value, deviceName());
          token.set(result.token);
          onDone(result.user);
        } catch (e) {
          error.textContent = e.message;
          if (e.status === 404) { password.disabled = true; confirm.disabled = true; submit.disabled = true; }
        }
      });
    });
    clear(card).append(form);
    password.focus();
  }).catch((e) => {
    clear(card).append(h("div", { class: "stack" },
      h("h2", { class: "serif", text: "Lien plus valable" }),
      h("p", { role: "alert", text: e.message }),
      h("button", { class: "btn btn-primary btn-big", type: "button", onClick: onCancel, text: "Aller à la page de connexion" })));
  });
}
