// The drawing that stands in for a recipe photo: a plate seen from above, one dish per category.
// Built as SVG elements (no markup is parsed), decorative only: the title is always shown beside it.

const NS = "http://www.w3.org/2000/svg";

function el(tag, attrs, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  node.append(...children);
  return node;
}

const circle = (cx, cy, r, fill) => el("circle", { cx, cy, r, fill });
// n points on a ring around the plate's centre (160, 110)
const ring = (n, radius, draw) => Array.from({ length: n }, (_, i) => {
  const a = (i / n) * Math.PI * 2;
  return draw(160 + Math.cos(a) * radius, 110 + Math.sin(a) * radius, (a * 180) / Math.PI);
});

// category -> [background, food drawn on the plate]
const DISHES = {
  "Entrée": ["#5D7A8C", () => [circle(160, 110, 64, "#E27A22"),
    el("path", { d: "M124 108c14-30 62-26 62 2s-40 30-40 8 26-20 26-6", fill: "none", stroke: "#FBE9CF", "stroke-width": 8, "stroke-linecap": "round" }),
    ...ring(8, 46, (x, y, a) => el("ellipse", { cx: x, cy: y, rx: 5, ry: 3, fill: "#5F7D3A", transform: `rotate(${a} ${x} ${y})` }))]],
  Plat: ["#9A6A4F", () => [
    el("rect", { x: 112, y: 82, width: 70, height: 50, rx: 18, fill: "#8C4A2F" }),
    el("rect", { x: 120, y: 90, width: 54, height: 12, rx: 6, fill: "#A65E3E" }),
    ...[0, 1, 2].map((i) => circle(196 + (i % 2) * 10, 88 + i * 20, 11, "#6E9A45")),
    ...[0, 1, 2].map((i) => circle(140 + i * 18, 150, 8, "#E0782F"))]],
  Accompagnement: ["#A9534A", () => [el("rect", { x: 96, y: 60, width: 128, height: 100, rx: 28, fill: "#E9B94F" }),
    ...[0, 1, 2, 3].flatMap((j) => [0, 1, 2].map((i) => el("circle", {
      cx: 120 + i * 40 + (j % 2) * 8, cy: 80 + j * 20, r: 17, fill: "#F3D37C", stroke: "#C98A2E", "stroke-width": 3 })))]],
  Dessert: ["#8A5A44", () => [circle(160, 110, 64, "#4A2A1C"), circle(160, 110, 56, "#5C3422"),
    el("path", { d: "M160 110L222 93A64 64 0 0 1 220 134Z", fill: "#ECE3D5" }),
    ...ring(14, 33, (x, y) => circle(x, y, 2.5, "#FBF6EE")), circle(150, 100, 9, "#B3293A"), circle(170, 113, 8, "#C63A48")]],
  Boulangerie: ["#B08A55", () => [el("ellipse", { cx: 160, cy: 110, rx: 70, ry: 42, fill: "#C9802F" }),
    el("ellipse", { cx: 160, cy: 104, rx: 62, ry: 34, fill: "#D99A48" }),
    ...[-30, 0, 30].map((dx) => el("path", { d: `M${150 + dx} 86q14 18 0 36`, fill: "none", stroke: "#F3D08E", "stroke-width": 6, "stroke-linecap": "round" }))]],
};
const OTHER = ["#7F9A68", () => [
  el("path", { d: "M112 70v34a8 8 0 0 0 16 0V70M120 70v80M200 70c-12 8-14 30-2 40v40", fill: "none", stroke: "#8C7B6B", "stroke-width": 6, "stroke-linecap": "round" })]];

/**
 * The illustration for `category` (a dish type), as a decorative SVG that fills its box: "cover" crops the
 * drawing to fill it, "contain" shows the whole plate (a wide band), the background running on either side.
 */
export function dishArt(category, fit = "cover") {
  const [background, food] = DISHES[category] || OTHER;
  return el("svg", { class: "dish-art", viewBox: "0 0 320 220", preserveAspectRatio: `xMidYMid ${fit === "contain" ? "meet" : "slice"}`,
    "aria-hidden": "true", focusable: "false" },
    el("rect", { x: -2000, y: -2000, width: 4320, height: 4220, fill: background }),  // past the viewBox, for "contain"
    circle(163, 115, 96, "rgba(0,0,0,.22)"), circle(160, 110, 96, "#F6F0E6"), circle(160, 110, 80, "#ECE3D5"),
    ...food());
}
