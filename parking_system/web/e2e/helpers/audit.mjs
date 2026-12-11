import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect } from "@playwright/test";

export const ALLOWED_RGB_KEYS = new Set([
  "244,247,252", // #F4F7FC page
  "255,255,255", // #FFFFFF card / on-dark text
  "223,232,242", // #DFE8F2 border
  "239,245,251", // #EFF5FB subtle fill
  "16,32,51",    // #102033 main text / shadow
  "96,115,138",  // #60738A secondary
  "69,89,111",   // #45596F secondary-strong / offline text
  "71,85,105",   // #475569 offline text
  "226,232,240", // #E2E8F0 offline soft
  "17,24,33",    // #111821 sidebar
  "58,36,24",    // #3A2418 sidebar active
  "17,19,24",    // #111318 hero
  "184,192,204", // #B8C0CC on-dark muted
  "194,65,12",   // #C2410C accent / action
  "154,52,18",   // #9A3412 action-hover
  "253,186,116", // #FDBA74 highlight
  "255,247,237", // #FFF7ED brand soft
  "22,163,74",   // #16A34A available solid
  "22,101,52",   // #166534 action-hover / avail text
  "220,252,231", // #DCFCE7 avail soft
  "220,38,38",   // #DC2626 occ solid
  "185,28,28",   // #B91C1C occ text
  "254,226,226", // #FEE2E2 occ soft
  "217,119,6",   // #D97706 reserved solid
  "146,64,14",   // #92400E reserved text
  "254,243,199", // #FEF3C7 reserved soft
  "13,148,136",  // #0D9488 online solid
  "15,118,110",  // #0F766E online text
  "204,251,241", // #CCFBF1 online soft
  "251,146,60",  // #FB923C chart-3
  "254,215,170", // #FED7AA chart-5
  "15,23,42",    // #0F172A chart-2
  "100,116,139", // #64748B offline solid / chart-4
  "51,65,85",    // #334155 chart-6
]);

export async function collectComputedColors(page) {
  return page.evaluate(() => {
    const found = [];
    const seen = new Set();
    const COLOR_FN_RE = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/gi;

    const addStr = (val, prop, tagDesc) => {
      if (!val || val === "none" || val === "transparent") return;
      COLOR_FN_RE.lastIndex = 0;
      let m;
      while ((m = COLOR_FN_RE.exec(val)) !== null) {
        const r = Number(m[1]);
        const g = Number(m[2]);
        const b = Number(m[3]);
        const a = m[4] === undefined ? 1 : Number(m[4]);
        if (a === 0) continue;
        const rgb = `${r},${g},${b}`;
        const key = `${rgb}|${prop}|${tagDesc}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push({ rgb, raw: m[0], prop, el: tagDesc });
        }
      }
    };

    const props = [
      "color",
      "backgroundColor",
      "backgroundImage",
      "borderTopColor",
      "borderRightColor",
      "borderBottomColor",
      "borderLeftColor",
      "outlineColor",
      "boxShadow",
      "fill",
      "stroke",
    ];

    for (const el of document.querySelectorAll("body, body *")) {
      if (el.closest(".leaflet-tile-pane") && el.tagName === "IMG") continue;
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const tagDesc = `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${
        typeof el.className === "string" && el.className.trim()
          ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
          : ""
      }`;
      for (const p of props) {
        if ((p === "fill" || p === "stroke") && !(el instanceof SVGElement)) continue;
        addStr(cs[p], p, tagDesc);
      }
    }
    return found;
  });
}

export function assertPalette(colorEntries, foundSet, routeLabel) {
  const bad = [];
  for (const entry of colorEntries) {
    if (foundSet) foundSet.add(entry.rgb);
    if (!ALLOWED_RGB_KEYS.has(entry.rgb)) {
      bad.push(entry);
    }
  }
  expect(
    bad,
    `Disallowed computed colors on ${routeLabel}: ${JSON.stringify(bad.slice(0, 12))}`
  ).toEqual([]);
}

export async function waitSettled(page, maxWaitMs = 5500) {
  const isSettled = () => {
    const els = document.querySelectorAll(
      "#main-content, #main-content > *, .sp-auth-card, .sp-card, .sp-status-page, .sp-status-page__card, .sp-kpi, .sp-hero__headline, .sp-hero__subtitle, .sp-timeline__item, .sp-neg-timeline__item, .sp-toast, #offer-accepted-ticket-wrap, [data-holo-ticket], [data-fallback-card], .sp-table tbody tr, [data-hero-stat], [data-hero-cta], [data-animate-section]"
    );
    for (const el of els) {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      if (Number(cs.opacity) < 0.99) return false;
    }
    return true;
  };
  await page.waitForFunction(isSettled, undefined, { timeout: maxWaitMs }).catch(() => {});
  await page.waitForTimeout(220);
  await page.waitForFunction(isSettled, undefined, { timeout: 1500 }).catch(() => {});
}

export async function dismissToasts(page) {
  await page.evaluate(() => {
    document.querySelectorAll(".sp-toast__close").forEach((btn) => btn.click());
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".sp-toast").length === 0,
    undefined,
    { timeout: 1500 }
  ).catch(() => {});
}

export async function runAxeClean(page, label, { dismissEphemeralToasts = true } = {}) {
  if (dismissEphemeralToasts) {
    await dismissToasts(page);
  }
  const res = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const severe = res.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    severe,
    `Axe serious/critical issues on ${label}: ${JSON.stringify(
      severe.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
      null,
      2
    )}`
  ).toEqual([]);
}

export async function checkLayoutAndTargets(page, widths, routeLabel) {
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: 844 });
    await page.waitForTimeout(120);
    const metrics = await page.evaluate(() => {
      const overflowPx = document.documentElement.scrollWidth - window.innerWidth;
      const smallTargets = [];
      const selectors = [
        "button:not([disabled])",
        "input:not([type='hidden']):not([disabled])",
        "select:not([disabled])",
        "textarea:not([disabled])",
        "[role='button']",
        "a.sp-btn",
        ".sp-sidebar__link",
        ".sp-mobile-tabs__item",
      ];
      const seen = new Set();
      for (const el of document.querySelectorAll(selectors.join(","))) {
        if (seen.has(el)) continue;
        seen.add(el);
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        const measureEl =
          (el.classList.contains("u-sr-only") || el.type === "checkbox") && el.closest("label")
            ? el.closest("label")
            : el;
        const rect = measureEl.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right <= 0 || rect.left >= window.innerWidth) continue;
        if (rect.height < 43.5) {
          smallTargets.push({
            tag: el.tagName.toLowerCase(),
            id: el.id || "",
            cls: typeof el.className === "string" ? el.className : "",
            text: (el.textContent || "").trim().slice(0, 30),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          });
        }
      }
      return { overflowPx, smallTargets };
    });
    expect(
      metrics.overflowPx,
      `Horizontal overflow at ${w}px on ${routeLabel}: ${metrics.overflowPx}px`
    ).toBeLessThanOrEqual(0);
    expect(
      metrics.smallTargets,
      `Sub-44px targets at ${w}px on ${routeLabel}: ${JSON.stringify(metrics.smallTargets)}`
    ).toEqual([]);
  }
}

export async function saveShotTo(dir, page, name) {
  fs.mkdirSync(dir, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
}

export async function saveGrayscaleShotTo(dir, page, name) {
  fs.mkdirSync(dir, { recursive: true });
  await page.evaluate(() => {
    document.documentElement.style.filter = "grayscale(100%)";
  });
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: false });
  await page.evaluate(() => {
    document.documentElement.style.filter = "";
  });
}

export async function signInUi(page, baseUrl, email, password, landingSelector = "#host-listings-root, #offers-inbox-root, #find-parking-root, #main-content .sp-hero, #admin-dashboard-root") {
  await page.goto(`${baseUrl}/#/login`);
  await expect(page.locator("#login-email")).toBeVisible();
  await page.fill("#login-email", email);
  await page.fill("#login-password", password);
  await page.click("#login-submit-btn");
  await page.waitForFunction(() => !window.location.hash.startsWith("#/login"), undefined, { timeout: 12_000 });
  if (landingSelector) {
    await expect(page.locator(landingSelector).first()).toBeVisible({ timeout: 10_000 });
  }
}
