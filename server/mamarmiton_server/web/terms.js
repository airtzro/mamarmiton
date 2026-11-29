// The legal pages and the conditions each person has accepted (no DOM here: tested with node).
// The server says which version is current (`terms_current`) and which one the person accepted
// (`terms_version`, null for accounts created before the conditions existed).

export const LEGAL_LINKS = [
  ["/mentions-legales", "Mentions légales"],
  ["/confidentialite", "Confidentialité"],
  ["/cgu", "CGU"],
];

/** Must this person be asked to accept the conditions? Never when the server does not know them (older server). */
export function needsTermsPrompt(me) {
  if (!me || typeof me.terms_current !== "string" || !me.terms_current) return false;
  return me.terms_version !== me.terms_current;
}

/** Title and text of the dialog: a first acceptance, or a new version of what they accepted. */
export function termsPromptText(me) {
  if (me && me.terms_version) {
    return {
      title: "Nos conditions d'utilisation ont changé",
      text: "Nous avons mis à jour les conditions d'utilisation et la politique de confidentialité de Mamarmiton. "
        + "Merci de les lire, puis de les accepter pour continuer.",
    };
  }
  return {
    title: "Avant de continuer",
    text: "Merci de lire et d'accepter nos conditions d'utilisation et notre politique de confidentialité. "
      + "Elles expliquent ce que Mamarmiton fait de vos recettes et de vos données.",
  };
}
