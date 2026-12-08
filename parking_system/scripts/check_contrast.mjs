#!/usr/bin/env node
/**
 * WCAG 2.1 contrast gate for Edition Blue.
 * Reads palette tokens directly from web/src/styles/abstracts/_tokens.scss
 * and verifies every text/UI/chart pair meets Edition Blue contrast rules.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TOKENS_PATH = path.join(ROOT, "web", "src", "styles", "abstracts", "_tokens.scss");

const EXPECTED_HEX = {
  mist: "#EDE8F5",
  soft: "#ADBBDA",
  slate: "#8697C4",
  mid: "#7091E6",
  blue: "#3D52A0",
  white: "#FFFFFF",
  ink: "#212D58",
};

function parseHexRgb(hex) {
  const clean = hex.replace("#", "").trim();
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relLum([r, g, b]) {
  const f = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(hexA, hexB) {
  const l1 = relLum(parseHexRgb(hexA));
  const l2 = relLum(parseHexRgb(hexB));
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

const tokensSrc = fs.readFileSync(TOKENS_PATH, "utf8");
for (const [name, expected] of Object.entries(EXPECTED_HEX)) {
  const re = new RegExp(`\\$${name}:\\s*(#[0-9A-Fa-f]{6})\\s*;`, "i");
  const m = tokensSrc.match(re);
  if (!m) {
    console.error(`FAIL: Missing $${name} token in _tokens.scss`);
    process.exit(1);
  }
  if (m[1].toUpperCase() !== expected) {
    console.error(`FAIL: $${name} is ${m[1]}, expected ${expected}`);
    process.exit(1);
  }
}

const PAIRS = [
  { label: "ink text on white surface", fg: "ink", bg: "white", min: 4.5 },
  { label: "blue text/links on white surface", fg: "blue", bg: "white", min: 4.5 },
  { label: "ink text on mist bg-0", fg: "ink", bg: "mist", min: 4.5 },
  { label: "blue links/labels on mist bg-0", fg: "blue", bg: "mist", min: 4.5 },
  { label: "ink text on soft pill/reserved card", fg: "ink", bg: "soft", min: 4.5 },
  { label: "ink text on slate stripe/badge", fg: "ink", bg: "slate", min: 4.5 },
  { label: "white text on blue primary button/sidebar", fg: "white", bg: "blue", min: 4.5 },
  { label: "mist secondary text on blue occupied card", fg: "mist", bg: "blue", min: 4.5 },
  { label: "white text on ink hover/total/confirm", fg: "white", bg: "ink", min: 4.5 },
  { label: "soft label inside ink total box", fg: "soft", bg: "ink", min: 4.5 },
  { label: "mist sublabel inside ink panel", fg: "mist", bg: "ink", min: 4.5 },
  { label: "mid graphic/chart accent on white", fg: "mid", bg: "white", min: 3.0 },
  { label: "blue chart series/outline on white", fg: "blue", bg: "white", min: 3.0 },
];

let failed = 0;
console.log("Edition Blue Contrast Audit:");
console.log("Pair | FG | BG | Ratio | Required | Status");
console.log("--- | --- | --- | ---: | ---: | ---");
for (const p of PAIRS) {
  const fgHex = EXPECTED_HEX[p.fg];
  const bgHex = EXPECTED_HEX[p.bg];
  const ratio = contrastRatio(fgHex, bgHex);
  const ok = ratio >= p.min;
  if (!ok) failed += 1;
  console.log(
    `${p.label} | ${p.fg} (${fgHex}) | ${p.bg} (${bgHex}) | ${ratio.toFixed(2)}:1 | >=${p.min}:1 | ${
      ok ? "PASS" : "FAIL"
    }`
  );
}

if (failed > 0) {
  console.error(`\nContrast gate FAILED (${failed} pair(s) below threshold).`);
  process.exit(1);
}
console.log(`\nContrast gate PASSED (${PAIRS.length}/${PAIRS.length} pairs).`);
