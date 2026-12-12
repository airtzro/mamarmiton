import { api, token } from "./api.js";
import { h, clear } from "./dom.js";
import { busy, field, setFieldError, showPasswordToggle } from "./ui.js";
import { legalLinks, termsCheckbox } from "./terms-ui.js";
import { hit } from "./usage.js";
import { formError, loadingRows, setFormError, submitButton } from "./accountkit.js";
import { showWelcome } from "./welcome.js";

const deviceName = () => "Navigateur web";

/** The page: one centred card on the cream paper, the logo and the name on top, the legal links under it. */
function loginPage(root, title, content) {
  const page = h("main", { class: "login", id: "main" },
    h("div", { class: "login-card card" },
      h("div", { class: "login-brand" },
        h("img", { src: "/app/icon.svg", alt: "", width: 72, height: 72, class: "login-logo" }),
        h("h1", { text: "Mamarmiton" })),
      content),
    legalLinks("legal-links login-legal"));
  clear(root).append(page);
  document.title = `${title} · Mamarmiton`;
}

/** Login / register screen. `onDone(user)` is called once the token is stored.
 *  `invite`: a code from an invitation link, which opens the sign-up form with it filled in. */
export function renderLogin(root, { message = "", invite: linkedCode = "", onDone }) {
  let mode = linkedCode ? "register" : "login";
  if (linkedCode) hit("invite_link_open");
  const card = h("div", { class: "login-form-box" });
  loginPage(root, "Connexion", card);

  function draw(note = message) {
    const signingUp = mode === "register";
    const error = formError();
    setFormError(error, note);
    const username = h("input", { type: "text", name: "username", autocomplete: "username", autocapitalize: "none",
      autocorrect: "off", spellcheck: "false", required: true });
    const password = h("input", { type: "password", name: "password", required: true,
      autocomplete: signingUp ? "new-password" : "current-password" });
    const display = h("input", { type: "text", name: "display_name", autocomplete: "name", maxlength: 60 });
    const invite = h("input", { type: "text", name: "invite", autocomplete: "off", autocapitalize: "characters",
      spellcheck: "false", required: true, value: linkedCode });
    const confirm = h("input", { type: "password", name: "confirm", autocomplete: "new-password", required: true });
    const terms = termsCheckbox("register-terms");
    const submit = submitButton(signingUp ? "Créer mon compte" : "Se connecter", signingUp ? "Création du compte…" : "Connexion…");

    const inviteField = field({ label: "Code d'invitation", input: invite });
    const usernameField = field({ label: "Nom d'utilisateur", input: username,
      help: signingUp ? "2 à 32 lettres minuscules, chiffres, point, tiret ou souligné." : "" });
    const passwordField = field({ label: "Mot de passe", input: password });
    const confirmField = field({ label: "Mot de passe (encore une fois)", input: confirm });
    const termsError = h("div", { class: "field" }, h("p", { class: "field-error" }));

    const form = h("form", { class: "stack", novalidate: true },
      h("h2", { text: signingUp ? "Créer un compte" : "Bienvenue" }),
      signingUp ? h("p", { class: "muted", text: linkedCode
        ? "Vous avez été invité·e : le code est déjà rempli. Choisissez votre nom d'utilisateur et votre mot de passe."
        : "Il faut un code d'invitation, donné par la personne qui gère le carnet." }) : null,
      signingUp ? inviteField : null,
      signingUp ? field({ label: "Votre prénom", input: display, help: "Il sera visible des personnes qui partagent leurs recettes avec vous." }) : null,
      usernameField,
      passwordField,
      signingUp ? confirmField : null,
      signingUp ? showPasswordToggle(password, confirm) : showPasswordToggle(password),
      signingUp ? terms.label : null,
      signingUp ? termsError : null,
      error,
      submit,
      signingUp ? null : h("details", { class: "forgot" },
        h("summary", { text: "Mot de passe oublié ?" }),
        h("p", { class: "muted", text: "Demandez à la personne qui gère le carnet un lien pour choisir un nouveau mot de passe. "
          + "Vos recettes ne sont pas touchées." })),
      h("button", { class: "btn btn-link", type: "button",
        onClick: () => { mode = signingUp ? "login" : "register"; draw(""); },
        text: signingUp ? "J'ai déjà un compte : me connecter" : "J'ai un code d'invitation : créer un compte" }));

    // each message sits under the field it is about; the first wrong field gets the focus
    function problem() {
      const found = [];
      const check = (fieldEl, input, wrong, text) => {
        setFieldError(fieldEl, wrong ? text : "");
        if (wrong) found.push(input);
      };
      if (signingUp) check(inviteField, invite, !invite.value.trim(), "Entrez le code d'invitation.");
      check(usernameField, username, !username.value.trim(), "Entrez votre nom d'utilisateur.");
      check(passwordField, password, !password.value, "Entrez votre mot de passe.");
      if (signingUp) {
        check(confirmField, confirm, password.value !== confirm.value, "Les deux mots de passe ne sont pas identiques.");
        const unchecked = !terms.box.checked;
        setFieldError(termsError, unchecked ? "Cochez la case pour accepter les conditions d'utilisation et la politique de confidentialité." : "");
        if (unchecked) found.push(terms.box);
      }
      return found[0] || null;
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setFormError(error, "");
      const wrong = problem();
      if (wrong) { wrong.focus(); return; }
      await busy(submit, async () => {
        try {
          const result = signingUp
            ? await api.register({ username: username.value.trim(), password: password.value, device: deviceName(),
              invite: invite.value.trim(), display_name: display.value.trim(), accept_terms: terms.box.checked })
            : await api.login(username.value.trim(), password.value, deviceName());
          token.set(result.token);
          onDone(result.user);
          if (signingUp) showWelcome(result.user.username);  // a sheet on the page itself: the shell rebuilding #root keeps it
        } catch (e) {
          setFormError(error, e.message);
          password.value = "";
          password.focus();
        }
      });
    });
    clear(card).append(form);
    (signingUp ? (invite.value ? display : invite) : username).focus();
  }
  draw();
}

/** "Choisir un nouveau mot de passe", opened by a reset link made in /admin (#/nouveau-mot-de-passe/<token>).
 *  `onDone(user)` once the new password is set (this device is then signed in); `onCancel()` back to the login. */
export function renderReset(root, { token: resetToken, onDone, onCancel }) {
  hit("reset_link_open");
  const card = h("div", { class: "login-form-box" });
  loginPage(root, "Nouveau mot de passe", card);
  const back = () => h("button", { class: "btn btn-link", type: "button", onClick: onCancel, text: "Aller à la page de connexion" });
  clear(card).append(loadingRows(2));

  api.resetCheck(resetToken).then((who) => {
    const password = h("input", { type: "password", name: "password", autocomplete: "new-password", required: true });
    const confirm = h("input", { type: "password", name: "confirm", autocomplete: "new-password", required: true });
    // lets the browser's password manager save the new password under the right name
    const username = h("input", { type: "text", name: "username", autocomplete: "username", value: who.username,
      readOnly: true, hidden: true });
    const error = formError();
    const submit = submitButton("Enregistrer le mot de passe", "Enregistrement…");
    const passwordField = field({ label: "Nouveau mot de passe", input: password,
      help: "Au moins 8 caractères. Une phrase facile à retenir marche très bien." });
    const confirmField = field({ label: "Nouveau mot de passe (encore une fois)", input: confirm });
    const form = h("form", { class: "stack", novalidate: true },
      h("h2", { text: "Nouveau mot de passe" }),
      h("p", {}, "Pour le compte de ", h("strong", { text: who.display_name || who.username }),
        h("span", { class: "muted", text: ` (@${who.username})` }), "."),
      username,
      passwordField, confirmField,
      showPasswordToggle(password, confirm),
      h("p", { class: "muted", text: "Vos autres appareils seront déconnectés : ils vous redemanderont ce nouveau mot de passe." }),
      error, submit, back());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      setFormError(error, "");
      setFieldError(passwordField, password.value ? "" : "Choisissez un mot de passe.");
      setFieldError(confirmField, password.value && password.value !== confirm.value ? "Les deux mots de passe ne sont pas identiques." : "");
      if (!password.value) { password.focus(); return; }
      if (password.value !== confirm.value) { confirm.focus(); return; }
      await busy(submit, async () => {
        try {
          const result = await api.resetPassword(resetToken, password.value, deviceName());
          token.set(result.token);
          onDone(result.user);
        } catch (e) {
          setFormError(error, e.message);
          if (e.status === 404) { password.disabled = true; confirm.disabled = true; submit.disabled = true; }
        }
      });
    });
    clear(card).append(form);
    password.focus();
  }).catch((e) => {
    clear(card).append(h("div", { class: "stack" },
      h("h2", { text: "Lien plus valable" }),
      h("p", { role: "alert", text: e.message }),
      h("button", { class: "btn btn-primary btn-big btn-block", type: "button", onClick: onCancel, text: "Aller à la page de connexion" })));
  });
}
