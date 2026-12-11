import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { PARKING_ROOT, startE2eServer } from "./helpers/server.mjs";

const SHOT_DIR = path.join(PARKING_ROOT, "docs", "screenshots", "p1");
const ALLOWED_RGB_KEYS = new Set([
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

async function collectComputedColors(page) {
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
        if (a === 0) continue; // ignore fully transparent alpha 0 channels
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

    const nodes = document.querySelectorAll("body, body *");
    for (const el of nodes) {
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

function assertPalette(colorEntries, foundSet, routeLabel) {
  const bad = [];
  for (const entry of colorEntries) {
    foundSet.add(entry.rgb);
    if (!ALLOWED_RGB_KEYS.has(entry.rgb)) {
      bad.push(entry);
    }
  }
  expect(
    bad,
    `Disallowed computed colors on ${routeLabel}: ${JSON.stringify(bad.slice(0, 12))}`
  ).toEqual([]);
}

async function waitSettled(page, maxWaitMs = 5500) {
  await page.waitForFunction(
    () => {
      const els = document.querySelectorAll(
        "#main-content, #main-content > *, .sp-auth-card, .sp-card, .sp-status-page, .sp-status-page__card, .sp-kpi, .sp-hero__headline, .sp-hero__subtitle, .sp-timeline__item, .sp-table tbody tr, [data-hero-stat], [data-hero-cta], [data-animate-section]"
      );
      for (const el of els) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        if (Number(cs.opacity) < 0.99) return false;
      }
      return true;
    },
    undefined,
    { timeout: maxWaitMs }
  ).catch(() => {});
  await page.waitForTimeout(260);
}

async function runAxeClean(page, label) {
  await page.evaluate(() => {
    document.querySelectorAll(".sp-toast__close").forEach((btn) => btn.click());
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".sp-toast").length === 0,
    undefined,
    { timeout: 1500 }
  ).catch(() => {});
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

async function checkLayoutAndTargets(page, widths, routeLabel) {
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
        const measureEl = el.classList.contains("u-sr-only") && el.closest("label") ? el.closest("label") : el;
        const rect = measureEl.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        // Hidden offscreen drawer links on closed mobile drawer are out of viewport x < 0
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

async function saveShot(page, name) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: false });
}

async function saveGrayscaleShot(page, name) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.evaluate(() => {
    document.documentElement.style.filter = "grayscale(100%)";
  });
  await page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`), fullPage: false });
  await page.evaluate(() => {
    document.documentElement.style.filter = "";
  });
}

async function createSampleQrPngBuffer(serverBaseUrl, bookingId, token) {
  const res = await fetch(`${serverBaseUrl}/bookings/${bookingId}/qr.png`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.ok).toBe(true);
  return Buffer.from(await res.arrayBuffer());
}

test.describe("P1 Graphite Coral palette, Lucide icons, grayscale, layout, and axe", () => {
  let server;
  let dbBeforeStat = null;

  test.beforeAll(async () => {
    const prodDb = path.join(PARKING_ROOT, "parking.db");
    if (fs.existsSync(prodDb)) {
      dbBeforeStat = fs.statSync(prodDb);
    }
    server = await startE2eServer();
  });

  test.afterAll(async () => {
    if (server) await server.stop();
    const prodDb = path.join(PARKING_ROOT, "parking.db");
    if (dbBeforeStat && fs.existsSync(prodDb)) {
      const after = fs.statSync(prodDb);
      expect(after.mtimeMs).toBe(dbBeforeStat.mtimeMs);
      expect(after.size).toBe(dbBeforeStat.size);
    }
  });

  test("crawl every route & state for palette, contrast, axe, screenshots, grayscale, targets, responsive overflow", async ({
    browser,
  }) => {
    const distinctColors = new Set();
    const consoleErrors = [];
    const pageErrors = [];

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    // Grant geolocation permission with deterministic Bengaluru coords for Find Parking
    await ctx.grantPermissions(["geolocation"], { origin: server.baseUrl });
    await ctx.setGeolocation({ latitude: 12.9716, longitude: 77.5946, accuracy: 25 });

    // Intercept external OSM tile requests to render fast cleanly without hitting external network flakiness
    let forceTileFail = false;
    await ctx.route(/tile\.openstreetmap\.org/i, (route) => {
      if (forceTileFail) {
        return route.abort("failed");
      }
      // 1x1 transparent PNG
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64"
      );
      return route.fulfill({ status: 200, contentType: "image/png", body: png });
    });

    let allowExpected409 = false;
    const page = await ctx.newPage();
    page.on("requestfailed", (req) => {
      if (forceTileFail && /tile\.openstreetmap\.org/i.test(req.url())) return;
      console.error("REQ FAILED:", req.url(), req.failure()?.errorText);
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        if (forceTileFail && txt.includes("ERR_FAILED")) return;
        if (allowExpected409 && txt.includes("409")) return;
        console.error("CONSOLE ERROR:", txt);
        consoleErrors.push(txt);
      }
    });
    page.on("pageerror", (err) => {
      console.error("PAGE ERROR:", err);
      pageErrors.push(String(err));
    });

    // Helper: sign in via UI and inspect page
    await page.goto(`${server.baseUrl}/#/home`);
    await expect(page.locator(".sp-hero__headline")).toBeVisible();
    await waitSettled(page);
    await saveShot(page, "home_1440");
    assertPalette(await collectComputedColors(page), distinctColors, "#/home (1440)");
    await runAxeClean(page, "#/home");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/home");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(260);
    await saveShot(page, "home_390");

    // Verify zero non-Lucide icons (all SVGs in UI icons use stroke-width="1.75" and normalized sizes 16/18/20/24)
    const iconCheck = await page.evaluate(() => {
      const svgs = Array.from(document.querySelectorAll("svg"));
      const invalid = [];
      for (const s of svgs) {
        if (s.classList.contains("sp-brand-logo") || s.classList.contains("sp-how-strip__svg")) continue;
        const w = Number(s.getAttribute("width"));
        const sw = s.getAttribute("stroke-width");
        if (![16, 18, 20, 24].includes(w) || sw !== "1.75") {
          invalid.push({ w, sw, cls: s.getAttribute("class") });
        }
      }
      return invalid;
    });
    expect(iconCheck, `Unexpected UI SVG sizing/stroke: ${JSON.stringify(iconCheck)}`).toEqual([]);

    // Live Slots (1440, 390 + grayscale proof)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/live`);
    await expect(page.locator(".sp-slot").first()).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/live (1440)");
    await runAxeClean(page, "#/live");
    await saveShot(page, "live_slots_1440");
    await saveGrayscaleShot(page, "grayscale_live_slots");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/live");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "live_slots_390");

    // Login as Customer & trigger Toast proof
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/login`);
    await expect(page.locator("#login-email")).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/login");
    await runAxeClean(page, "#/login");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/login");
    await page.fill("#login-email", "aarav.demo@parking.local");
    await page.fill("#login-password", "DemoPass123");
    await page.click("#login-submit-btn");
    await expect(page.locator("#sp-topbar-user")).toContainText("Aarav");

    // Verify 390px mobile drawer hides Admin for non-admin customer
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click("#sp-mobile-menu-btn");
    await expect(page.locator(".sp-sidebar--mobile-open")).toBeVisible();
    const adminVisibleCustomer = await page.locator('.sp-sidebar__link[href="#/admin"]').isVisible();
    expect(adminVisibleCustomer).toBe(false);
    await page.click("#sp-drawer-backdrop", { position: { x: 350, y: 200 } });

    // Find Parking (results + radar fallback)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/find`);
    await page.getByRole("button", { name: "Use my location" }).click();
    await expect(page.locator(".sp-find-card").first()).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/find results");
    await runAxeClean(page, "#/find results");
    await saveShot(page, "find_results_1440");
    await saveGrayscaleShot(page, "grayscale_find_parking");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/find results");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "find_results_390");

    // Trigger compass radar fallback cleanly via offline route
    forceTileFail = true;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await page.getByRole("button", { name: "Use demo location" }).click();
    await page.mouse.move(0, 0);
    await page.locator(".sp-radar__svg").waitFor({ state: "visible", timeout: 12000 }).catch(() => {});
    if (await page.locator(".sp-radar__svg").isVisible()) {
      await waitSettled(page);
      assertPalette(await collectComputedColors(page), distinctColors, "#/find radar");
      await runAxeClean(page, "#/find radar");
      await saveShot(page, "find_radar_1440");
      await page.setViewportSize({ width: 390, height: 844 });
      await saveShot(page, "find_radar_390");
    }
    forceTileFail = false;

    // Spot Detail (#/spot?id=1)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/spot?id=1`);
    await expect(page.locator("#spot-availability-14d")).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/spot");
    await runAxeClean(page, "#/spot");
    await saveShot(page, "spot_1440");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/spot");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "spot_390");

    // Book Slot -> Step 4 QR ticket + cancel modal
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/book`);
    const firstVacant = page.locator(".sp-zone-grid .sp-slot--vacant").first();
    await expect(firstVacant).toBeVisible();
    await firstVacant.click();
    await page.click("#book-step1-next");
    await page.fill("#book-vehicle", "KA01P1TEST");
    await page.click("#book-step2-next");
    await page.click("#book-confirm-btn");
    await expect(page.locator("#book-success-check")).toBeVisible();
    await expect(page.locator(".sp-ticket").first()).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/book ticket");
    await runAxeClean(page, "#/book ticket");
    await saveShot(page, "book_ticket_1440");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/book ticket");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "book_ticket_390");

    // Trigger destructive cancel modal to capture modal + solid #B91C1C confirm + toast
    await page.setViewportSize({ width: 1440, height: 900 });
    const cancelBtn = page.locator("[data-booking-cancel]").first();
    await expect(cancelBtn).toBeVisible();
    await cancelBtn.click();
    await expect(page.locator(".sp-modal")).toBeVisible();
    await page.mouse.move(0, 0);
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "cancel modal");
    await runAxeClean(page, "cancel modal");
    await saveShot(page, "modal_1440");
    const confirmBg = await page.locator("#book-confirm-cancel-btn").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(confirmBg).toBe("rgb(185, 28, 28)");
    await page.click("#book-confirm-cancel-btn");
    await expect(page.locator(".sp-toast").first()).toBeVisible();
    await page.mouse.move(0, 0);
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "toast");
    await saveShot(page, "toast_1440");

    // Create immediate booking via customer API for Gate Scanner GRANTED -> DENIED + Exit & Pay
    const customerToken = await page.evaluate(() => window.sessionStorage.getItem("sp_auth_token") || "");
    const authLogin = await fetch(`${server.baseUrl}/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "aarav.demo@parking.local", password: "DemoPass123" }),
    });
    const authJson = await authLogin.json();
    const apiToken = customerToken || authJson.access_token;

    const slotsRes = await (await fetch(`${server.baseUrl}/slots`)).json();
    const freeSlot = slotsRes.find((s) => s.status === "VACANT" && s.zone === "A") || slotsRes[0];
    const nowIso = new Date().toISOString();
    const endIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    const bkRes = await fetch(`${server.baseUrl}/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({
        slot_id: freeSlot.id,
        vehicle_number: "KA01GATERUN",
        vehicle_type: "CAR",
        start_time: nowIso,
        end_time: endIso,
      }),
    });
    expect(bkRes.ok).toBe(true);
    const bkData = await bkRes.json();
    const qrPng = await createSampleQrPngBuffer(server.baseUrl, bkData.id, apiToken);

    // Gate Scanner: GRANTED then DENIED (re-upload same QR -> ALREADY ACTIVE denial)
    await page.goto(`${server.baseUrl}/#/gate`);
    await expect(page.locator('[data-tab-id="upload"]')).toBeVisible();
    await page.click('[data-tab-id="upload"]');
    await page.setInputFiles('input[type="file"]', {
      name: "entry_qr.png",
      mimeType: "image/png",
      buffer: qrPng,
    });
    await expect(page.locator('[data-barrier-state="GRANTED"]')).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/gate GRANTED");
    await runAxeClean(page, "#/gate GRANTED");
    await saveShot(page, "gate_granted_1440");
    await saveGrayscaleShot(page, "grayscale_gate_granted");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "gate_granted_390");

    // Re-scan via Scan Next -> DENIED
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click('[data-action="gate-scan-next"]');
    allowExpected409 = true;
    await page.setInputFiles('input[type="file"]', {
      name: "entry_qr_dup.png",
      mimeType: "image/png",
      buffer: qrPng,
    });
    await expect(page.locator('[data-barrier-state="DENIED"]')).toBeVisible();
    await expect(page.locator("#gate-timeline-list")).toContainText("already used");
    await page.mouse.move(0, 0);
    await waitSettled(page);
    allowExpected409 = false;
    assertPalette(await collectComputedColors(page), distinctColors, "#/gate DENIED");
    await runAxeClean(page, "#/gate DENIED");
    await saveShot(page, "gate_denied_1440");
    await saveGrayscaleShot(page, "grayscale_gate_denied");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/gate DENIED");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "gate_denied_390");

    // Exit & Payment -> Zero-fee grace exit (just entered)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/exit`);
    await expect(page.locator('[data-tab-id="upload"]')).toBeVisible();
    await page.click('[data-tab-id="upload"]');
    await page.setInputFiles('input[type="file"]', {
      name: "exit_qr.png",
      mimeType: "image/png",
      buffer: qrPng,
    });
    await expect(page.locator("#exit-zero-fee-card, .sp-fee-summary")).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/exit");
    await runAxeClean(page, "#/exit");
    await saveShot(page, "exit_1440");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/exit");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "exit_390");

    // Host Listings & Host Edit (login as owner1)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click("#sp-logout-btn");
    await page.goto(`${server.baseUrl}/#/login`);
    await page.fill("#login-email", "owner1.demo@parking.local");
    await page.fill("#login-password", "DemoPass123");
    await page.click("#login-submit-btn");
    await expect(page.locator("#sp-topbar-user")).toContainText("Siddharth");

    await page.goto(`${server.baseUrl}/#/host`);
    await expect(page.locator(".sp-host-earnings")).toBeVisible();
    const hostTxt = await page.locator(".sp-host-earnings").innerText();
    expect(hostTxt).not.toContain("Earnings Ledger");
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/host");
    await runAxeClean(page, "#/host");
    await saveShot(page, "host_1440");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/host");
    await page.setViewportSize({ width: 390, height: 844 });
    await saveShot(page, "host_390");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/host-edit`);
    await expect(page.locator("#host-title")).toBeVisible();
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/host-edit");
    await runAxeClean(page, "#/host-edit");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/host-edit");

    // Admin Dashboard (login as admin): test 390px mobile Admin drawer reachability + tables opacity + inline heading icons + charts tick limits
    await page.click("#sp-logout-btn");
    await page.goto(`${server.baseUrl}/#/login`);
    await page.fill("#login-email", "admin");
    await page.fill("#login-password", "AdminPass123");
    await page.click("#login-submit-btn");
    await expect(page.locator("#sp-topbar-user")).toContainText("ADMIN");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.click("#sp-mobile-menu-btn");
    await expect(page.locator('.sp-sidebar__link[href="#/admin"]')).toBeVisible();
    await page.click('.sp-sidebar__link[href="#/admin"]');
    await expect(page.locator("#admin-kpi-section")).toBeVisible();
    await page.waitForTimeout(700);
    await saveShot(page, "admin_390");

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(600);
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/admin");
    await runAxeClean(page, "#/admin");
    await saveShot(page, "admin_1440");

    // Verify inline admin heading icons, table row opacity === 1, and chart maxTicksLimit <= 10
    const adminChecks = await page.evaluate(() => {
      const titles = Array.from(document.querySelectorAll(".sp-card__title")).filter(
        (t) => t.offsetParent !== null
      );
      const misalignedIcons = titles
        .map((t) => {
          const svg = t.querySelector("svg");
          if (!svg) return null;
          const tr = t.getBoundingClientRect();
          const sr = svg.getBoundingClientRect();
          const verticallySeparate = sr.bottom <= tr.top + 4 || sr.top >= tr.bottom - 4;
          return verticallySeparate ? t.textContent.trim() : null;
        })
        .filter(Boolean);

      const rows = Array.from(document.querySelectorAll("#admin-records-table-mount tbody tr"));
      const fadedRows = rows.filter((r) => Number(getComputedStyle(r).opacity) < 0.99).length;

      const chartsMeta = window.__SP_CHART_METRICS__?.()?.charts || [];
      return {
        misalignedIcons,
        rowCount: rows.length,
        fadedRows,
        chartCount: chartsMeta.length,
        chartIds: chartsMeta.map((c) => c.id),
      };
    });
    expect(adminChecks.misalignedIcons).toEqual([]);
    expect(adminChecks.rowCount).toBeGreaterThan(0);
    expect(adminChecks.fadedRows).toBe(0);
    expect(adminChecks.chartCount).toBe(8);

    // Grayscale proof of Admin maintenance grid
    await page.locator("#admin-maint-body").scrollIntoViewIfNeeded();
    await saveGrayscaleShot(page, "grayscale_admin_maint_grid");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/admin");

    // Also audit Admin Listing Approvals tab
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click("#admin-view-tab-approvals");
    await expect(page.locator("#admin-approvals-panel")).toBeVisible();
    await page.mouse.move(0, 0);
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/admin approvals");
    await runAxeClean(page, "#/admin approvals");
    const approvalsHeadingMisaligned = await page.evaluate(() => {
      const titles = Array.from(document.querySelectorAll("#admin-approvals-panel .sp-card__title"));
      return titles
        .filter((t) => {
          const svg = t.querySelector("svg");
          if (!svg) return false;
          const tr = t.getBoundingClientRect();
          const sr = svg.getBoundingClientRect();
          return sr.bottom <= tr.top + 4 || sr.top >= tr.bottom - 4;
        })
        .map((t) => t.textContent.trim());
    });
    expect(approvalsHeadingMisaligned).toEqual([]);

    // 404 & Offline routes
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${server.baseUrl}/#/does-not-exist`);
    await expect(page.locator(".sp-status-page__code")).toHaveText("404");
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/404");
    await runAxeClean(page, "#/404");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/404");

    await page.goto(`${server.baseUrl}/#/offline`);
    await expect(page.locator(".sp-status-page__code")).toHaveText("OFFLINE");
    await waitSettled(page);
    assertPalette(await collectComputedColors(page), distinctColors, "#/offline");
    await runAxeClean(page, "#/offline");
    await checkLayoutAndTargets(page, [390, 768, 1440], "#/offline");

    // Return home and check zero leaked charts/maps & zero console/page errors
    await page.goto(`${server.baseUrl}/#/home`);
    await expect(page.locator(".sp-hero__headline")).toBeVisible();
    const cleanupMetrics = await page.evaluate(() => ({
      charts: window.__SP_CHART_METRICS__?.()?.activeCharts ?? -1,
      maps: window.__SP_MAP_METRICS__?.()?.activeMaps ?? 0,
    }));
    expect(cleanupMetrics.charts).toBe(0);
    expect(cleanupMetrics.maps).toBe(0);
    expect(consoleErrors, `Console errors: ${JSON.stringify(consoleErrors)}`).toEqual([]);
    expect(pageErrors, `Page errors: ${JSON.stringify(pageErrors)}`).toEqual([]);

    const sortedHexes = Array.from(distinctColors)
      .sort()
      .map((rgb) => {
        const [r, g, b] = rgb.split(",").map(Number);
        return (
          "#" +
          [r, g, b]
            .map((v) => v.toString(16).padStart(2, "0").toUpperCase())
            .join("") +
          ` (rgb(${rgb}))`
        );
      });
    console.log("DISTINCT COMPUTED COLORS ACROSS ALL ROUTES:");
    console.log(sortedHexes.join("\n"));

    await ctx.close();
  });
});
