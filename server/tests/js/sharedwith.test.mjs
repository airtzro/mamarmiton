import test from "node:test";
import assert from "node:assert/strict";
import { sharedPeople, sharedWithAll, sharedWithText } from "../../mamarmiton_server/web/sharedwith.js";

const p = (username, display_name = "") => ({ username, display_name });

test("nobody: no line", () => {
  assert.deepEqual(sharedPeople(null, "r1"), []);
  assert.deepEqual(sharedPeople({ recipes_shared: [], book_shared_with: [] }, "r1"), []);
  assert.equal(sharedWithText([]), "");
});

test("this recipe's shares and the whole book's, once each; other recipes' shares left out", () => {
  const shares = {
    recipes_shared: [{ ...p("zoe", "Zoé"), recipe_id: "r1" }, { ...p("bob"), recipe_id: "r2" }, { ...p("maman"), recipe_id: "r1" }],
    book_shared_with: [p("maman", "Mamounette"), p("alice", "Alice")],
  };
  assert.deepEqual(sharedPeople(shares, "r1").map((s) => s.username), ["zoe", "maman", "alice"]);
});

test("wording: one, two, three names, then two names and a count", () => {
  assert.equal(sharedWithText([p("a", "Jean Dupont")]), "Partagée avec Jean Dupont");
  assert.equal(sharedWithText([p("a", "Jean"), p("b", "Marie")]), "Partagée avec Jean et Marie");
  assert.equal(sharedWithText([p("a", "Jean"), p("b", "Marie"), p("c")]), "Partagée avec Jean, Marie et c");
  const five = [p("a", "Jean"), p("b", "Marie"), p("c"), p("d"), p("e")];
  assert.equal(sharedWithText(five), "Partagée avec Jean, Marie et 3 autres personnes");
  assert.equal(sharedWithAll(five), "Jean, Marie, c, d, e");
});
