// Finds the ingredients a step talks about, so kitchen mode can colour them.
// Matching ignores case and accents (œufs = oeufs = ŒUFS), accepts a plural s/x
// on either side, and also tries the main word of a longer name
// ("beurre doux" also matches "le beurre", "gousse d'ail" also matches "l'ail").

// Words that start a name but are not the ingredient itself.
const CONTAINERS = /^(?:gousses?|pincees?|zestes?|jus|brins?|feuilles?|tranches?|boites?|sachets?|bottes?|cuilleres?|verres?|tasses?|morceaux?|filets?|traits?|noisettes?|poignees?)\s+(?:de\s+|d')/;
const LEADING = /^(?:de\s+la\s+|de\s+l'|des\s+|du\s+|de\s+|d'|la\s+|le\s+|les\s+|l')/;
const GENERIC = new Set(["petit", "petits", "petite", "petites", "gros", "grosse", "grosses", "grand", "grande", "bon", "bonne",
  "demi", "quelques", "huile", "sauce", "pate", "poudre", "creme"]);

/** Lowercase, no accents, œ→oe, ’→'. Returns the text and, for each char, its index in the original. */
function normalize(text) {
  let out = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    let c = text[i].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
    if (c === "œ") c = "oe"; else if (c === "æ") c = "ae"; else if (c === "’" || c === "‘") c = "'";
    for (const ch of c) { out += ch; map.push(i); }
  }
  map.push(text.length);
  return { out, map };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The normalized words to look for, for a list of ingredients ({nom}). */
export function ingredientTerms(ingredients) {
  const terms = new Set();
  for (const ing of ingredients || []) {
    const name = normalize(String(ing.nom || "")).out
      .replace(/\(.*?\)/g, " ").split(/[,;/]|\s+(?:et|ou)\s+/);
    for (let part of name) {
      part = part.trim().replace(/\s+/g, " ");
      for (let k = 0; k < 3; k++) part = part.replace(LEADING, "").replace(CONTAINERS, "");
      part = part.trim();
      if (part.length < 2) continue;
      terms.add(part);
      const head = part.split(/[\s']/)[0];
      if (head !== part && head.length >= 4 && !GENERIC.has(head)) terms.add(head);
    }
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

// Every word of a name may take a plural s/x on its own, so the ingredient "pomme de terre"
// matches "pommes de terre" in full instead of only its head word "pomme".
function wordPattern(word) {
  const stem = word.length > 3 ? word.replace(/[sx]$/, "") : word;
  return escape(stem) + (word.length > 3 ? "(?:s|x)?" : "");
}

function termPattern(term) {
  return term.split(/(\s+|')/).filter((p) => p !== "")
    .map((p) => (/^\s+$/.test(p) ? "\\s+" : p === "'" ? "'" : wordPattern(p))).join("");
}

/** Splits `text` into [{text, ing}] pieces; `ing` is true on an ingredient mention. */
export function splitByIngredients(text, terms) {
  if (!text || !terms || !terms.length) return [{ text: text || "", ing: false }];
  const { out, map } = normalize(text);
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map(termPattern).join("|")})(?![\\p{L}\\p{N}])`, "gu");
  const pieces = [];
  let last = 0;
  for (const m of out.matchAll(re)) {
    const start = map[m.index], end = map[m.index + m[0].length];
    if (start > last) pieces.push({ text: text.slice(last, start), ing: false });
    pieces.push({ text: text.slice(start, end), ing: true });
    last = end;
  }
  if (last < text.length) pieces.push({ text: text.slice(last), ing: false });
  return pieces;
}
