// Links that carry a secret in the URL fragment:
//  - invitations: <site>/#/invitation/ABCD-EFGH-JKLM-NPQR opens the sign-up form with the code filled in;
//  - password resets: <site>/#/nouveau-mot-de-passe/<token> opens "choose a new password" (made in /admin).
// The code rides in the URL fragment, which the browser never sends: it stays out of the server and proxy
// logs and out of the Referer header. Pure (no DOM), so node tests it.

const PREFIX = "#/invitation/";

/** Clean a typed or linked code the way the server does: letters and digits, upper case, groups of 4. */
export function normalizeInviteCode(code) {
  const raw = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return (raw.match(/.{1,4}/g) || []).join("-");
}

/** The link to send for `code`, on `site` (e.g. "https://example.org", with or without a final "/"). */
export function inviteLink(site, code) {
  return `${String(site).replace(/\/+$/, "")}/${PREFIX}${normalizeInviteCode(code)}`;
}

/** The code carried by a location hash, or "" when the hash is not an invitation link. */
export function inviteFromHash(hash) {
  if (typeof hash !== "string" || !hash.startsWith(PREFIX)) return "";
  let code = hash.slice(PREFIX.length);
  try { code = decodeURIComponent(code); } catch { /* keep it as it is */ }
  code = normalizeInviteCode(code);
  return code.length > 0 && code.length <= 64 ? code : "";
}

/** The message to send with an invitation: the link first, the code by hand as a fallback.
 *  `origin` is used when there is no link (an older server); the link's own site wins otherwise. */
export function inviteMessage(code, origin, expiresAt, link = "") {
  let site = String(origin || "").replace(/\/+$/, "");
  try { if (link) site = new URL(link).origin; } catch { /* keep origin */ }
  const until = new Date(expiresAt);
  const when = Number.isNaN(until.getTime()) ? "" : until.toLocaleString("fr-FR", {
    day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  return [
    "Bonjour ! Voici ton invitation pour Mamarmiton, le carnet de recettes de la famille.",
    "",
    ...(link ? ["Ouvre ce lien pour créer ton compte :", link, "",
      `Si le lien ne s'ouvre pas : va sur ${site}/, choisis « J'ai un code d'invitation : créer un compte »`,
      `et entre ce code : ${code}`]
      : [`1. Ouvre ${site}/.`, "2. Choisis « J'ai un code d'invitation : créer un compte ».", `3. Entre ce code : ${code}`]),
    "",
    when ? `L'invitation ne sert qu'une fois et marche jusqu'au ${when}.` : "L'invitation ne sert qu'une fois.",
  ].join("\n");
}

const RESET_PREFIX = "#/nouveau-mot-de-passe/";

/** The token carried by a password-reset link's hash, or "" (tokens are URL-safe base64, see security.new_token). */
export function resetFromHash(hash) {
  if (typeof hash !== "string" || !hash.startsWith(RESET_PREFIX)) return "";
  const token = hash.slice(RESET_PREFIX.length);
  return /^[A-Za-z0-9_-]{20,100}$/.test(token) ? token : "";
}

/** The message to send with a password-reset link. */
export function resetMessage(username, link, expiresAt) {
  const until = new Date(expiresAt);
  const when = Number.isNaN(until.getTime()) ? "" : until.toLocaleString("fr-FR", {
    day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
  return [
    `Voici un lien pour choisir un nouveau mot de passe Mamarmiton (compte « ${username} ») :`,
    link,
    "",
    when ? `Il ne sert qu'une fois et marche jusqu'au ${when}.` : "Il ne sert qu'une fois.",
    "Ensuite, tes appareils se reconnectent avec le nouveau mot de passe.",
  ].join("\n");
}
