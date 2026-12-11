#!/usr/bin/env node
/**
 * WCAG 2.1 contrast gate for Graphite Coral.
 * Reads palette tokens directly from web/src/styles/abstracts/_tokens.scss
 * and prints/verifies every text, UI, status, and chart contrast pair.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TOKENS_PATH = path.join(ROOT, "web", "src", "styles", "abstracts", "_tokens.scss");

const EXPECTED_SCSS_VARS = {
  page: "#F4F7FC",
  card: "#FFFFFF",
  "border-color": "#DFE8F2",
  subtle: "#EFF5FB",
  "text-main": "#102033",
  secondary: "#60738A",
  "secondary-strong": "#45596F",
  "sidebar-bg": "#111821",
  "sidebar-active": "#3A2418",
  "hero-bg": "#111318",
  "on-dark-text": "#FFFFFF",
  "on-dark-muted": "#B8C0CC",
  accent: "#C2410C",
  action: "#C2410C",
  "action-hover": "#9A3412",
  highlight: "#FDBA74",
  "avail-solid": "#16A34A",
  "avail-text": "#166534",
  "avail-soft": "#DCFCE7",
  "occ-solid": "#DC2626",
  "occ-text": "#B91C1C",
  "occ-soft": "#FEE2E2",
  "res-solid": "#D97706",
  "res-text": "#92400E",
  "res-soft": "#FEF3C7",
  "online-solid": "#0D9488",
  "online-text": "#0F766E",
  "online-soft": "#CCFBF1",
  "offline-solid": "#64748B",
  "offline-text": "#475569",
  "offline-soft": "#E2E8F0",
  "chart-1": "#C2410C",
  "chart-2": "#0F172A",
  "chart-3": "#FB923C",
  "chart-4": "#64748B",
  "chart-5": "#FED7AA",
  "chart-6": "#334155",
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
for (const [name, expected] of Object.entries(EXPECTED_SCSS_VARS)) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\$${escaped}:\\s*(#[0-9A-Fa-f]{6})\\s*;`, "i");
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
  // Light surfaces & text
  { label: "main text on page", fg: "text-main", bg: "page", min: 4.5 },
  { label: "main text on card", fg: "text-main", bg: "card", min: 4.5 },
  { label: "secondary text on page", fg: "secondary", bg: "page", min: 4.5 },
  { label: "secondary text on card", fg: "secondary", bg: "card", min: 4.5 },
  { label: "secondary-strong on subtle fill", fg: "secondary-strong", bg: "subtle", min: 4.5 },
  { label: "secondary-strong on border grey", fg: "secondary-strong", bg: "border-color", min: 4.5 },
  // Brand buttons, links & icons
  { label: "white text on action button", fg: "on-dark-text", bg: "action", min: 4.5 },
  { label: "white text on action-hover", fg: "on-dark-text", bg: "action-hover", min: 4.5 },
  { label: "action links on white card", fg: "action", bg: "card", min: 4.5 },
  { label: "accent icon/graphic on white card", fg: "accent", bg: "card", min: 3.0 },
  // Dark surfaces & highlight
  { label: "highlight on hero background", fg: "highlight", bg: "hero-bg", min: 3.0 },
  { label: "highlight on sidebar background", fg: "highlight", bg: "sidebar-bg", min: 3.0 },
  { label: "highlight on sidebar active background", fg: "highlight", bg: "sidebar-active", min: 3.0 },
  { label: "main dark text on hero CTA (#FDBA74)", fg: "text-main", bg: "highlight", min: 4.5 },
  { label: "white text on sidebar", fg: "on-dark-text", bg: "sidebar-bg", min: 4.5 },
  { label: "on-dark muted on sidebar", fg: "on-dark-muted", bg: "sidebar-bg", min: 4.5 },
  { label: "white text on sidebar active", fg: "on-dark-text", bg: "sidebar-active", min: 4.5 },
  { label: "on-dark muted on sidebar active", fg: "on-dark-muted", bg: "sidebar-active", min: 4.5 },
  { label: "white text on hero", fg: "on-dark-text", bg: "hero-bg", min: 4.5 },
  { label: "on-dark muted on hero", fg: "on-dark-muted", bg: "hero-bg", min: 4.5 },
  // Status text-safe shades on soft fills + destructive buttons
  { label: "Available text-safe on soft green", fg: "avail-text", bg: "avail-soft", min: 4.5 },
  { label: "Occupied text-safe on soft red", fg: "occ-text", bg: "occ-soft", min: 4.5 },
  { label: "Reserved text-safe on soft amber", fg: "res-text", bg: "res-soft", min: 4.5 },
  { label: "Online text-safe on soft teal", fg: "online-text", bg: "online-soft", min: 4.5 },
  { label: "Offline/Maint text-safe on soft slate", fg: "offline-text", bg: "offline-soft", min: 4.5 },
  { label: "destructive outline text on white", fg: "occ-text", bg: "card", min: 4.5 },
  { label: "destructive confirm white on solid #B91C1C", fg: "on-dark-text", bg: "occ-text", min: 4.5 },
  // Status icons on soft fills (using text-safe shades on soft backgrounds) & on white
  { label: "Occupied solid graphic on white", fg: "occ-solid", bg: "card", min: 3.0 },
  { label: "Reserved solid graphic on white", fg: "res-solid", bg: "card", min: 3.0 },
  { label: "Reserved icon text-safe on soft amber", fg: "res-text", bg: "res-soft", min: 3.0 },
  { label: "Online solid graphic on white", fg: "online-solid", bg: "card", min: 3.0 },
  { label: "Offline solid graphic on white", fg: "offline-solid", bg: "card", min: 3.0 },
  // Chart series on white & bright-series dark outline
  { label: "chart-1 (#C2410C) on white", fg: "chart-1", bg: "card", min: 3.0 },
  { label: "chart-2 (#0F172A) on white", fg: "chart-2", bg: "card", min: 3.0 },
  { label: "chart-4 (#64748B) on white", fg: "chart-4", bg: "card", min: 3.0 },
  { label: "chart-6 (#334155) on white", fg: "chart-6", bg: "card", min: 3.0 },
  { label: "chart dark outline (#0F172A) vs bright #FB923C", fg: "chart-2", bg: "chart-3", min: 3.0 },
  { label: "chart dark outline (#0F172A) vs light #FED7AA", fg: "chart-2", bg: "chart-5", min: 3.0 },
];

let failed = 0;
console.log("Graphite Coral Contrast Audit:");
console.log("Pair | FG | BG | Ratio | Required | Status");
console.log("--- | --- | --- | ---: | ---: | ---");
for (const p of PAIRS) {
  const fgHex = EXPECTED_SCSS_VARS[p.fg];
  const bgHex = EXPECTED_SCSS_VARS[p.bg];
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
