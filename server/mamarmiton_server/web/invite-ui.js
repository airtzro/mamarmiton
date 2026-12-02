// Links handed to someone: invitations ("Mon compte" and /admin) and password-reset links (/admin).
// A QR code to scan, the link to send, and for invitations the code to type by hand.
import { h, icon } from "./dom.js";
import { toast } from "./ui.js";
import { qrMatrix, qrPath } from "./qr.js";
import { inviteLink, inviteMessage } from "./invitelink.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const BORDER = 4;  // the quiet zone the standard asks for, in modules

/** The QR code of `text` as an SVG (dark on white in both themes, so every phone camera reads it). */
export function qrSvg(text, label) {
  const matrix = qrMatrix(text);
  const n = matrix.length + BORDER * 2;
  const svg = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: `0 0 ${n} ${n}`, class: "qr-code", role: "img", "aria-label": label,
    "shape-rendering": "crispEdges" })) svg.setAttribute(k, v);
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", n); bg.setAttribute("height", n); bg.setAttribute("fill", "#fff");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", qrPath(matrix, BORDER)); path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}

async function copy(text, done, field) {
  try { await navigator.clipboard.writeText(text); toast(done, "ok"); }
  catch {
    if (field) { field.focus(); field.select(); }
    toast("Sélectionné : copiez-le avec le menu de votre téléphone.", "info");
  }
}

/** A link to hand over: its QR code (to scan on the spot), the link, and buttons to share or copy it with a message. */
export function linkPanel({ link, message, linkLabel = "Lien à envoyer", qrLabel = "Code QR du lien",
  qrHint = "À scanner avec l'appareil photo du téléphone de la personne.", shareTitle = "Mamarmiton", shareText = "Envoyer le lien" }) {
  const linkId = `link-${Math.random().toString(36).slice(2, 8)}`;
  const linkBox = h("input", { id: linkId, type: "text", readOnly: true, value: link, class: "invite-link" });
  const copyMessage = () => copy(message, "Message copié : collez-le dans un SMS ou un mail.");
  const buttons = [];
  if (typeof navigator.share === "function") {
    buttons.push(h("button", { class: "btn btn-primary", type: "button", onClick: async () => {
      try { await navigator.share({ title: shareTitle, text: message }); }
      catch (e) { if (!e || e.name !== "AbortError") void copyMessage(); }
    } }, icon("share", 18), shareText));
  }
  buttons.push(
    h("button", { class: "btn btn-secondary", type: "button", onClick: () => copy(link, "Lien copié.", linkBox) }, icon("copy", 18), "Copier le lien"),
    h("button", { class: "btn btn-secondary", type: "button", onClick: copyMessage }, icon("copy", 18), "Copier le message"));
  let qr = null;
  try { qr = qrSvg(link, qrLabel); } catch { /* a very long site address: the link alone still works */ }
  return h("div", { class: "stack invite-panel" },
    qr ? h("figure", { class: "invite-qr" }, qr, h("figcaption", { class: "muted", text: qrHint })) : null,
    h("div", { class: "field" }, h("label", { for: linkId, text: linkLabel }), linkBox),
    h("div", { class: "row wrap" }, buttons));
}

/** The panel for a freshly made invitation ({code, link?, expires_at} from POST /invites). */
export function invitePanel(invite) {
  const link = invite.link || inviteLink(location.origin, invite.code);
  const codeBox = h("input", { type: "text", readOnly: true, value: invite.code, class: "code-box", "aria-label": "Code d'invitation" });
  const expires = new Date(invite.expires_at);
  return h("div", { class: "stack" },
    linkPanel({ link, message: inviteMessage(invite.code, location.origin, invite.expires_at, link),
      qrLabel: "Code QR de l'invitation", qrHint: "À scanner avec l'appareil photo du téléphone de la personne invitée.",
      shareTitle: "Invitation Mamarmiton", shareText: "Envoyer l'invitation" }),
    h("details", { class: "invite-code" },
      h("summary", { text: "Donner le code à la main" }),
      h("p", { class: "muted", text: "Sur la page de connexion : « J'ai un code d'invitation : créer un compte »." }),
      h("div", { class: "row" }, codeBox,
        h("button", { class: "btn btn-secondary", type: "button", onClick: () => copy(invite.code, "Code copié.", codeBox) }, icon("copy", 18), "Copier"))),
    Number.isNaN(expires.getTime()) ? null : h("p", { class: "muted",
      text: `Valable une seule fois, jusqu'au ${expires.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}.` }));
}
