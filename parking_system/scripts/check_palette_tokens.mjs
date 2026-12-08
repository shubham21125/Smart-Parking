#!/usr/bin/env node
/**
 * Strict Edition Blue static palette gate:
 * 1) Zero color literals anywhere in web/src/ (or index.html / favicon.svg? Wait: SVG icons/favicon can have Edition Blue, JS/SCSS outside _tokens.scss must have 0 color literals!).
 * 2) _tokens.scss itself contains ZERO colors (even inside comments) outside the 7 Edition Blue channels.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_SRC = path.join(ROOT, "web", "src");
const TOKENS_FILE = path.join(WEB_SRC, "styles", "abstracts", "_tokens.scss");

const ALLOWED_HEX = new Set([
  "#EDE8F5", // mist
  "#ADBBDA", // soft
  "#8697C4", // slate
  "#7091E6", // mid
  "#3D52A0", // blue
  "#FFFFFF", // white
  "#212D58", // ink
]);

const ALLOWED_RGB_KEYS = new Set([
  "237,232,245",
  "173,187,218",
  "134,151,196",
  "112,145,230",
  "61,82,160",
  "255,255,255",
  "33,45,88",
]);

function walkFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (ent.isFile() && /\.(scss|css|js|mjs|ts|html|svg)$/i.test(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

const LITERAL_RE = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)|color-mix\([^)]*\)|oklch\([^)]*\)|oklab\([^)]*\)|lch\([^)]*\)|lab\([^)]*\))/gi;
const NAMED_COLOR_RE =
  /(?:color|background|background-color|border(?:-top|-right|-bottom|-left)?(?:-color)?|outline(?:-color)?|box-shadow|fill|stroke)\s*:\s*[^;{}]*\b(black|white|gray|grey|red|green|blue|yellow|orange|amber|purple|pink|cyan|teal|navy|maroon|silver|lime|olive|fuchsia|aqua)\b/gi;

const allSrcFiles = walkFiles(WEB_SRC);
const outsideViolations = [];

for (const file of allSrcFiles) {
  if (path.resolve(file) === path.resolve(TOKENS_FILE)) continue;
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    // Strip JS/SCSS single-line comments? Wait: check code lines AND SCSS hex/rgb anywhere outside _tokens.scss!
    let m;
    LITERAL_RE.lastIndex = 0;
    while ((m = LITERAL_RE.exec(line)) !== null) {
      // Skip URL hashes like #/find or href="#..." in HTML template literals
      const match = m[0];
      if (match.startsWith("#")) {
        const before = line.slice(0, m.index);
        const after = line.slice(m.index + match.length);
        // If used inside CSS selector id e.g. "#book-step-alert" it won't match pure hex unless e.g. #deadbe; check length/word context
        if (before.endsWith('href="') || before.includes("location.hash") || /^-[a-z]/i.test(after)) continue;
      }
      outsideViolations.push(`${rel}:${idx + 1}: color literal '${match}' -> ${line.trim()}`);
    }
    if (/\.(scss|css)$/i.test(file)) {
      const noVars = line.replace(/var\(--[a-z0-9_-]+\)/gi, "var()");
      NAMED_COLOR_RE.lastIndex = 0;
      while ((m = NAMED_COLOR_RE.exec(noVars)) !== null) {
        outsideViolations.push(`${rel}:${idx + 1}: named color '${m[1]}' -> ${line.trim()}`);
      }
    }
  });
}

// Strict check of _tokens.scss (even comments!)
const tokenViolations = [];
const tokenLines = fs.readFileSync(TOKENS_FILE, "utf8").split(/\r?\n/);
tokenLines.forEach((line, idx) => {
  const ln = idx + 1;
  const hexes = line.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  for (const h of hexes) {
    if (!ALLOWED_HEX.has(h.toUpperCase())) {
      tokenViolations.push(`_tokens.scss:${ln}: disallowed hex '${h}' -> ${line.trim()}`);
    }
  }
  const rgbs = line.match(/rgba?\(([^)]+)\)/gi) || [];
  for (const fn of rgbs) {
    const inner = fn.replace(/^rgba?\(|\)$/gi, "");
    const parts = inner.split(",").map((p) => p.trim());
    if (parts.length < 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) {
      tokenViolations.push(`_tokens.scss:${ln}: invalid rgb/rgba '${fn}'`);
      continue;
    }
    const key = `${parts[0]},${parts[1]},${parts[2]}`;
    if (!ALLOWED_RGB_KEYS.has(key)) {
      tokenViolations.push(`_tokens.scss:${ln}: disallowed RGB (${key}) in '${fn}'`);
    }
  }
  if (/\bhsla?\(/i.test(line) || /\boklch\(/i.test(line) || /\boklab\(/i.test(line)) {
    tokenViolations.push(`_tokens.scss:${ln}: disallowed color function -> ${line.trim()}`);
  }
  const mixes = line.match(/color-mix\(([^)]+)\)/gi) || [];
  for (const mx of mixes) {
    if (!/transparent/i.test(mx)) {
      tokenViolations.push(`_tokens.scss:${ln}: color-mix without transparent '${mx}'`);
    }
  }
});

// Check favicon SVG as well
const FAVICON = path.join(ROOT, "web", "public", "favicon.svg");
if (fs.existsSync(FAVICON)) {
  const favTxt = fs.readFileSync(FAVICON, "utf8");
  const favHexes = favTxt.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  for (const h of favHexes) {
    if (!ALLOWED_HEX.has(h.toUpperCase())) {
      outsideViolations.push(`web/public/favicon.svg: disallowed hex '${h}'`);
    }
  }
}

console.log(`Static Palette Check:`);
console.log(`- Color literals outside _tokens.scss: ${outsideViolations.length}`);
console.log(`- Disallowed colors in _tokens.scss: ${tokenViolations.length}`);

if (outsideViolations.length || tokenViolations.length) {
  for (const v of [...outsideViolations, ...tokenViolations]) {
    console.error("  VIOLATION:", v);
  }
  process.exit(1);
}
console.log("Static palette gate PASSED (0 literals outside _tokens.scss, 0 invalid colors in _tokens.scss).");
