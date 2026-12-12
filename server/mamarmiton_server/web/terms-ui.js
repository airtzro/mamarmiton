// The links to the legal pages, and the dialog that asks someone to accept the conditions.
import { api } from "./api.js";
import { h } from "./dom.js";
import { busy, openSheet } from "./ui.js";
import { formError, setFormError } from "./accountkit.js";
import { LEGAL_LINKS, needsTermsPrompt, termsPromptText } from "./terms.js";

const link = (href, text) => h("a", { href, target: "_blank", rel: "noopener", text });

/** "Mentions légales · Confidentialité · CGU", each opening in a new tab. */
export function legalLinks(className = "legal-links") {
  const nav = h("nav", { class: className, "aria-label": "Informations légales" });
  LEGAL_LINKS.forEach(([href, text], i) => {
    if (i) nav.append(h("span", { "aria-hidden": "true", text: " · " }));
    nav.append(link(href, text));
  });
  return nav;
}

/** "J'ai lu et j'accepte les conditions d'utilisation et la politique de confidentialité", with links. */
export function termsCheckbox(id = "accept-terms") {
  const box = h("input", { type: "checkbox", id, required: true });
  const label = h("label", { class: "check terms-check", for: id }, box,
    h("span", {}, "J'ai lu et j'accepte les ", link("/cgu", "conditions d'utilisation"),
      " et la ", link("/confidentialite", "politique de confidentialité"), "."));
  return { box, label };
}

let asking = false;

/**
 * Ask once, if the current conditions are not the ones this person accepted. `me` is the
 * answer of GET /me; `onSignOut` runs on "Me déconnecter". Without a connection nothing is
 * asked (the person keeps cooking); the next check asks again.
 */
export function askForTermsIfNeeded(me, { onSignOut, onAccepted }) {
  if (asking || !needsTermsPrompt(me)) return;
  asking = true;
  const { title, text } = termsPromptText(me);
  let accepted = false;
  const dlg = openSheet({
    title,
    onClose: () => {
      asking = false;
      if (!accepted) onSignOut();  // Escape, the cross or the backdrop: the same as "Me déconnecter"
    },
    build: (close) => {
      const error = formError();
      const ok = h("button", { class: "btn btn-primary btn-big", type: "button", text: "J'accepte" });
      ok.addEventListener("click", () => busy(ok, async () => {
        setFormError(error, "");
        try {
          const result = await api.acceptTerms(me.terms_current);
          accepted = true;
          onAccepted(result);
          close();
        } catch (err) {
          if (err.offline) { accepted = true; close(); return; }  // asked again once back online
          setFormError(error, err.message);
        }
      }));
      return h("div", { class: "stack" },
        h("p", { text }),
        h("ul", { class: "legal-list" },
          h("li", {}, link("/cgu", "Conditions d'utilisation")),
          h("li", {}, link("/confidentialite", "Politique de confidentialité")),
          h("li", {}, link("/mentions-legales", "Mentions légales"))),
        error,
        h("div", { class: "row end wrap" },
          h("button", { class: "btn btn-ghost", type: "button", onClick: close, text: "Me déconnecter" }),
          ok));
    },
  });
  return dlg;
}
