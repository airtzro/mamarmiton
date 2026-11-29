import test from "node:test";
import assert from "node:assert/strict";
import { LEGAL_LINKS, needsTermsPrompt, termsPromptText } from "../../mamarmiton_server/web/terms.js";

test("ask only when the accepted version is not the current one", () => {
  assert.equal(needsTermsPrompt({ terms_version: "2026-11-29", terms_current: "2026-11-29" }), false);
  assert.equal(needsTermsPrompt({ terms_version: null, terms_current: "2026-11-29" }), true);
  assert.equal(needsTermsPrompt({ terms_version: "2026-11-29", terms_current: "2027-01-01" }), true);
});

test("an older server that knows no conditions never asks", () => {
  assert.equal(needsTermsPrompt({ username: "maman" }), false);
  assert.equal(needsTermsPrompt({ terms_version: null, terms_current: "" }), false);
  assert.equal(needsTermsPrompt(null), false);
});

test("first acceptance and a changed version read differently", () => {
  assert.equal(termsPromptText({ terms_version: null }).title, "Avant de continuer");
  assert.equal(termsPromptText({ terms_version: "2026-11-29" }).title, "Nos conditions d'utilisation ont changé");
});

test("the three legal pages", () => {
  assert.deepEqual(LEGAL_LINKS.map(([href]) => href), ["/mentions-legales", "/confidentialite", "/cgu"]);
});
