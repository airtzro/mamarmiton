import test from "node:test";
import assert from "node:assert/strict";
import { frac, scaleQuantity } from "../../mamarmiton_server/web/quantities.js";

const s = (q, n, d, name = "") => scaleQuantity(q, frac(n, d), name);

test("plain scaling still works", () => {
  assert.equal(s("200 g", 3, 2), "300 g");
  assert.equal(s("1/2 sachet", 2, 1), "1 sachet");
  assert.equal(s("2 c. à soupe", 1, 2), "1 c. à soupe");
  assert.equal(s("sel", 1, 2), "sel");
  assert.equal(s("", 2, 1), "");
});

test("eggs round to whole ones, at least one", () => {
  assert.equal(s("1", 1, 2, "œuf"), "≈ 1");
  assert.equal(s("3", 1, 2, "oeufs"), "≈ 2");
  assert.equal(s("2", 1, 2, "œufs"), "1");
  assert.equal(s("2", 1, 4, "jaunes d'œufs"), "≈ 1");
  assert.equal(s("un", 1, 2, "œuf"), "≈ 1");
  assert.equal(s("4", 3, 4, "blancs"), "3");
});

test("pinches and leaves are whole", () => {
  assert.equal(s("1 pincée", 1, 2, "sel"), "≈ 1 pincée");
  assert.equal(s("3 feuilles", 1, 2, "laurier"), "≈ 2 feuilles");
});

test("counted things: quarters below one, halves above", () => {
  assert.equal(s("1", 1, 4, "citron"), "1/4");
  assert.equal(s("1", 1, 3, "oignon"), "≈ 1/4");
  assert.equal(s("3", 3, 4, "carottes"), "≈ 2 1/2");
  assert.equal(s("1 gousse", 1, 2, "ail"), "1/2 gousse");
  assert.equal(s("1 gousse", 1, 8, "ail"), "≈ 1/4 gousse");
});

test("not a counted thing: fractions as before", () => {
  assert.equal(s("1 verre", 1, 3, "lait"), "1/3 verre");
  assert.equal(s("2", 1, 2, "blanc de poulet"), "1");
});

test("metric amounts move to the unit that reads best", () => {
  assert.equal(s("0,9 kg", 1, 1), "900 g");
  assert.equal(s("1 kg", 9, 10), "900 g");
  assert.equal(s("600 g", 2, 1), "1,2 kg");
  assert.equal(s("500 grammes", 2, 1), "1 kg");
  assert.equal(s("200 grammes", 2, 1), "400 grammes");
  assert.equal(s("0,5 l", 1, 1), "50 cl");
  assert.equal(s("60 cl", 2, 1), "1,2 l");
  assert.equal(s("600 ml", 2, 1), "1,2 l");
  assert.equal(s("300 ml", 1, 2), "150 ml");
  assert.equal(s("1 cl", 1, 4), "2,5 ml");
  assert.equal(s("1,5 kg", 1, 1), "1,5 kg");
  assert.equal(s("1 g", 1, 4), "250 mg");
});

test("metric ranges and the rest of the text", () => {
  assert.equal(s("1-2 kg", 1, 4), "250-500 g");
  assert.equal(s("500 g de farine", 2, 1), "1 kg de farine");
  assert.equal(s("environ 0,8 kg", 1, 1), "environ 800 g");
  assert.equal(s("500g", 3, 1), "1,5 kg");
});

test("units that look like letters are not metric", () => {
  assert.equal(s("2 limes", 1, 2), "1 limes");
  assert.equal(s("1 sachet de 7 g", 2, 1), "2 sachet de 7 g");
});
