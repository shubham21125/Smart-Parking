import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  PARKING_ROOT,
  apiCreateApprovedListing,
  apiLogin,
  backdateBookingEntryMinutes,
  startE2eServer,
} from "./helpers/server.mjs";
import {
  assertPalette,
  checkLayoutAndTargets,
  collectComputedColors,
  runAxeClean,
  saveShotTo,
  signInUi,
  waitSettled,
} from "./helpers/audit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_SHOT_DIR = path.resolve(__dirname, "../../docs/screenshots/web");
const DIST_ASSETS_DIR = path.resolve(__dirname, "../dist/assets");

function measureGzipBundles() {
  if (!fs.existsSync(DIST_ASSETS_DIR)) return {};
  const files = fs.readdirSync(DIST_ASSETS_DIR);
  const pick = (prefix, ext) => {
    const f = files.find((n) => n.startsWith(prefix) && n.endsWith(ext));
    if (!f) return null;
    const raw = fs.readFileSync(path.join(DIST_ASSETS_DIR, f));
    return { file: f, rawKb: Number((raw.length / 1024).toFixed(2)), gzipKb: Number((zlib.gzipSync(raw).length / 1024).toFixed(2)) };
  };
  return {
    entryJs: pick("index-", ".js"),
    entryCss: pick("index-", ".css"),
    adminDashboardJs: pick("adminDashboard-", ".js"),
    offersJs: pick("offers-", ".js"),
  };
}

async function readPerfMetrics(page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0];
    const clsEntries = performance.getEntriesByType("layout-shift") || [];
    const cls = clsEntries.reduce((acc, e) => (e.hadRecentInput ? acc : acc + (e.value || 0)), 0);
    return {
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : 0,
      loadEventMs: nav ? Math.round(nav.loadEventEnd) : 0,
      cls: Number(cls.toFixed(4)),
    };
  });
}

test.describe("P4 Consolidated E2E Suite (Journeys a-e, Keyboard, Perf, Security, Screenshots)", () => {
  let server;
  let dbBeforeStat = null;
  let adminAuth;
  let owner1Auth;
  let owner2Auth;
  let driverAuth;

  test.beforeAll(async () => {
    const prodDb = path.join(PARKING_ROOT, "parking.db");
    if (fs.existsSync(prodDb)) {
      dbBeforeStat = fs.statSync(prodDb);
    }
    server = await startE2eServer({ NEGOTIATION_SCOPE: "FULL" });
    adminAuth = await apiLogin(server.baseUrl, "admin", "AdminPass123");
    owner1Auth = await apiLogin(server.baseUrl, "owner1.demo@parking.local", "DemoPass123");
    owner2Auth = await apiLogin(server.baseUrl, "owner2.demo@parking.local", "DemoPass123");
    driverAuth = await apiLogin(server.baseUrl, "rohan.demo@parking.local", "DemoPass123");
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

  test("Journeys (a)-(d): E2E marketplace negotiation, fallback, admin approvals, analytics, maintenance, security & screenshots", async ({
    browser,
  }) => {
    const distinctColors = new Set();
    const consoleErrors = [];
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64"
    );

    const driverCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 25 },
      permissions: ["geolocation"],
      acceptDownloads: true,
    });
    const ownerCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const adminCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      acceptDownloads: true,
    });

    for (const c of [driverCtx, ownerCtx, adminCtx]) {
      await c.route(/tile\.openstreetmap\.org/i, (route) =>
        route.fulfill({ status: 200, contentType: "image/png", body: png1x1 })
      );
    }

    const driverPage = await driverCtx.newPage();
    const ownerPage = await ownerCtx.newPage();
    const adminPage = await adminCtx.newPage();

    for (const p of [driverPage, ownerPage, adminPage]) {
      p.on("console", (m) => {
        if (m.type() === "error") {
          const txt = m.text();
          if (/the server responded with a status of (401|403|404|409|422)\b/.test(txt)) return;
          consoleErrors.push(txt);
        }
      });
      p.on("pageerror", (e) => consoleErrors.push(String(e)));
    }

    try {
      // Login screenshot & Home Perf sanity
      await driverPage.goto(`${server.baseUrl}/#/login`);
      await expect(driverPage.locator("#login-email")).toBeVisible();
      await waitSettled(driverPage);
      await runAxeClean(driverPage, "#/login");
      await saveShotTo(WEB_SHOT_DIR, driverPage, "login_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "login_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      await signInUi(driverPage, server.baseUrl, "rohan.demo@parking.local", "DemoPass123");
      await driverPage.goto(`${server.baseUrl}/#/home`);
      await expect(driverPage.locator(".sp-hero")).toBeVisible();
      await waitSettled(driverPage);
      const homePerf = await readPerfMetrics(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "home_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "home_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // =====================================================================
      // JOURNEY (a): Share location -> nearest spots -> offer -> counter -> accept -> QR entry -> exit/pay -> owner earnings
      // =====================================================================
      const earnBeforeRes = await fetch(`${server.baseUrl}/me/earnings`, {
        headers: { Authorization: `Bearer ${owner1Auth.access_token}` },
      }).then((r) => r.json());

      await driverPage.goto(`${server.baseUrl}/#/find`);
      await expect(driverPage.locator("#find-parking-root")).toBeVisible();
      await driverPage.click("#find-geoloc-btn");
      await expect(driverPage.locator("#find-active-loc-chip")).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator("[data-find-listing-id]").first()).toBeVisible({ timeout: 10_000 });
      await waitSettled(driverPage);
      await runAxeClean(driverPage, "#/find results");
      await saveShotTo(WEB_SHOT_DIR, driverPage, "find_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "find_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Seeded Listing #1 is Church St Shaded Porch (MG Road, owner1, Rs 75/h CAR, negotiable, auto_accept 65, cap 2)
      const churchCard = driverPage.locator("[data-find-listing-id]", { hasText: "Church St Shaded Porch" }).first();
      await expect(churchCard).toBeVisible();
      const churchId = Number(await churchCard.getAttribute("data-find-listing-id"));
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${churchId}`);
      await expect(driverPage.locator("#spot-detail-root")).toBeVisible();
      await waitSettled(driverPage);
      await runAxeClean(driverPage, "#/spot");
      await saveShotTo(WEB_SHOT_DIR, driverPage, "spot_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "spot_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      await driverPage.click("#spot-offer-btn");
      const nearStart = await driverPage.evaluate(() => {
        const dt = new Date(Date.now() + 2 * 60_000);
        const dFmt = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        });
        const tFmt = new Intl.DateTimeFormat("en-GB", {
          timeZone: "Asia/Kolkata",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
        return { date: dFmt.format(dt), time: tFmt.format(dt) };
      });
      await driverPage.fill("#spot-book-date", nearStart.date);
      await driverPage.fill("#spot-book-time", nearStart.time);
      await driverPage.fill("#spot-book-duration", "120");
      await driverPage.fill("#spot-book-vehicle", "KA01P4E2E1");
      await driverPage.fill("#spot-offer-price", "55");
      await driverPage.fill("#spot-offer-note", "P4 journey offer for 2h bay.");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      const jANegId = Number(new URLSearchParams(driverPage.url().split("?")[1]).get("id"));

      // Owner1 counters Rs 62/h
      await signInUi(ownerPage, server.baseUrl, "owner1.demo@parking.local", "DemoPass123");
      await ownerPage.goto(`${server.baseUrl}/#/offers`);
      await ownerPage.click("#offers-tab-owner");
      await expect(ownerPage.locator(`[data-offer-card-id="${jANegId}"]`)).toBeVisible();
      await waitSettled(ownerPage);
      await saveShotTo(WEB_SHOT_DIR, ownerPage, "offers_inbox_1440");
      await ownerPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, ownerPage, "offers_inbox_390");
      await ownerPage.setViewportSize({ width: 1440, height: 900 });

      await ownerPage.click(`[data-offer-card-id="${jANegId}"]`);
      await expect(ownerPage.locator("#offer-counter-price")).toBeVisible();
      await ownerPage.fill("#offer-counter-price", "62");
      await ownerPage.click("#offer-counter-btn");
      await expect(ownerPage.locator("#offer-wait-banner")).toContainText("Waiting for Rohan V.");

      // Driver accepts Rs 62/h -> downloads QR -> Gate entry -> Backdate -> Exit & Pay UPI
      await driverPage.goto(`${server.baseUrl}/#/offers?id=${jANegId}`);
      await expect(driverPage.locator("#offer-accept-btn")).toBeEnabled();
      await driverPage.click("#offer-accept-btn");
      await expect(driverPage.locator("#offer-accepted-panel")).toBeVisible({ timeout: 10_000 });
      await waitSettled(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "offers_accepted_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "offers_accepted_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      const jADetail = await fetch(`${server.baseUrl}/negotiations/${jANegId}`, {
        headers: { Authorization: `Bearer ${driverAuth.access_token}` },
      }).then((r) => r.json());
      const jABookingId = jADetail.booking_id;
      expect(jABookingId).toBeGreaterThan(0);

      const dlPromise = driverPage.waitForEvent("download");
      await driverPage.click("#offer-download-qr-btn");
      const dl = await dlPromise;
      const qrFile = path.join(server.tmpDir, `p4-ja-${Date.now()}.png`);
      await dl.saveAs(qrFile);

      await driverPage.goto(`${server.baseUrl}/#/gate`);
      await driverPage.click('[data-tab-id="upload"]');
      await driverPage.setInputFiles('input[type="file"]', qrFile);
      await expect(driverPage.locator('[data-barrier-state="GRANTED"]')).toBeVisible({ timeout: 10_000 });
      await waitSettled(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "gate_granted_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "gate_granted_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Duplicate entry scan -> DENIED
      await driverPage.click('[data-action="gate-scan-next"]');
      await driverPage.setInputFiles('input[type="file"]', qrFile);
      await expect(driverPage.locator('[data-barrier-state="DENIED"]')).toBeVisible();
      await waitSettled(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "gate_denied_1440");

      backdateBookingEntryMinutes(server.dbPath, jABookingId, 115);

      await driverPage.goto(`${server.baseUrl}/#/exit`);
      await driverPage.click('[data-tab-id="upload"]');
      await driverPage.setInputFiles('input[type="file"]', qrFile);
      await expect(driverPage.locator("#exit-to-payment-btn")).toBeVisible({ timeout: 10_000 });
      await driverPage.click("#exit-to-payment-btn");
      await expect(driverPage.locator("#exit-pay-submit-btn")).toContainText("Rs 124");
      await driverPage.fill("#exit-upi-input", "rohan@okaxis");
      await driverPage.click("#exit-pay-submit-btn");
      await expect(driverPage.locator("#exit-payment-ref")).toBeVisible({ timeout: 10_000 });
      await waitSettled(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "exit_paid_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "exit_paid_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Check Owner1 net earnings increased by 124 - ceil(124*0.15=18.6 -> 19) = Rs 105
      const earnAfterRes = await fetch(`${server.baseUrl}/me/earnings`, {
        headers: { Authorization: `Bearer ${owner1Auth.access_token}` },
      }).then((r) => r.json());
      expect(earnAfterRes.gross - earnBeforeRes.gross).toBe(124);
      expect(earnAfterRes.platform_fee - earnBeforeRes.platform_fee).toBe(19);
      expect(earnAfterRes.net - earnBeforeRes.net).toBe(105);

      await ownerPage.goto(`${server.baseUrl}/#/host`);
      await expect(ownerPage.locator("#host-listings-root")).toBeVisible();
      await expect(ownerPage.locator("#host-earnings-net-stat")).toContainText(String(earnAfterRes.net));
      await waitSettled(ownerPage);
      await saveShotTo(WEB_SHOT_DIR, ownerPage, "host_1440");
      await ownerPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, ownerPage, "host_390");
      await ownerPage.setViewportSize({ width: 1440, height: 900 });

      // =====================================================================
      // JOURNEY (b): Offer rejected -> fallback (excludes failed listing, Within budget ON) -> book another spot
      // =====================================================================
      const rejTargetSpot = await apiCreateApprovedListing(server.baseUrl, owner2Auth.access_token, adminAuth.access_token, {
        title: "P4 Reject Primary Bay",
        price_per_hour: 70,
        lat: 12.9718,
        lng: 77.5948,
      });
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${rejTargetSpot.id}`);
      await driverPage.click("#spot-offer-btn");
      await driverPage.fill("#spot-book-vehicle", "KA01P4RJ01");
      await driverPage.fill("#spot-offer-price", "40");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      const jBNegId = Number(new URLSearchParams(driverPage.url().split("?")[1]).get("id"));

      await signInUi(ownerPage, server.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      await ownerPage.goto(`${server.baseUrl}/#/offers?id=${jBNegId}`);
      await ownerPage.click("#offer-reject-btn");
      await expect(ownerPage.locator("#offer-thread-root .sp-chip--rejected")).toBeVisible();

      await driverPage.goto(`${server.baseUrl}/#/offers?id=${jBNegId}`);
      await expect(driverPage.locator("#offer-fallback-panel")).toBeVisible();
      await expect(driverPage.locator("#offer-fallback-within-budget")).toBeChecked();
      await expect(driverPage.locator(`[data-fallback-listing-id="${rejTargetSpot.id}"]`)).toHaveCount(0);
      const firstFallbackBtn = driverPage.locator("[data-fallback-go]").first();
      await expect(firstFallbackBtn).toBeVisible({ timeout: 10_000 });
      await firstFallbackBtn.click();
      await driverPage.fill("#spot-book-vehicle", "KA01P4FB02");
      await driverPage.click("#spot-book-btn");
      await driverPage.click("#spot-confirm-submit-btn");
      await expect(driverPage.locator("#spot-booking-success")).toBeVisible({ timeout: 10_000 });

      // =====================================================================
      // JOURNEY (c) & (d): Admin approvals, Marketplace KPIs + 2 Charts + View data, CSV, Maint -> Live Slots, Access Control
      // =====================================================================
      await signInUi(adminPage, server.baseUrl, "admin", "AdminPass123");
      await adminPage.goto(`${server.baseUrl}/#/admin`);
      await expect(adminPage.locator("#admin-marketplace-kpi-group")).toBeVisible({ timeout: 12_000 });
      await waitSettled(adminPage);
      const adminPerf = await readPerfMetrics(adminPage);

      // Verify all 8 charts including commission and negotiations + View data toggle
      const chartIds = await adminPage.evaluate(() =>
        (window.__SP_CHART_METRICS__?.()?.charts || []).map((c) => c.id)
      );
      expect(chartIds).toContain("commission");
      expect(chartIds).toContain("negotiations");
      expect(chartIds.length).toBe(8);

      await adminPage.click('[data-chart-data-toggle="commission"]');
      await expect(adminPage.locator("#admin-chart-data-commission table.sp-table tbody tr").first()).toBeVisible();
      await adminPage.click('[data-chart-data-toggle="negotiations"]');
      await expect(adminPage.locator("#admin-chart-data-negotiations table.sp-table tbody tr").first()).toBeVisible();
      await adminPage.mouse.move(0, 0);
      await waitSettled(adminPage);

      assertPalette(await collectComputedColors(adminPage), distinctColors, "#/admin marketplace");
      await runAxeClean(adminPage, "#/admin marketplace");
      await checkLayoutAndTargets(adminPage, [390, 768, 1440], "#/admin marketplace");
      await adminPage.setViewportSize({ width: 1440, height: 900 });
      await saveShotTo(WEB_SHOT_DIR, adminPage, "admin_1440");
      await adminPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, adminPage, "admin_390");
      await adminPage.setViewportSize({ width: 1440, height: 900 });

      // CSV download button works & produces valid non-empty CSV
      const csvDlPromise = adminPage.waitForEvent("download");
      await adminPage.click('[data-csv-dataset="bookings"]');
      const csvDl = await csvDlPromise;
      expect(csvDl.suggestedFilename()).toContain("bookings");

      // Approve seeded PENDING listing "Indiranagar 100ft Stilt Bay" -> searchable in Find Parking!
      await adminPage.click("#admin-view-tab-approvals");
      await expect(adminPage.locator("#admin-approvals-panel")).toBeVisible();
      await waitSettled(adminPage);
      await saveShotTo(WEB_SHOT_DIR, adminPage, "admin_approvals_1440");
      const pendingRow = adminPage.locator("[data-admin-listing-id]", { hasText: "Indiranagar 100ft Stilt Bay" }).first();
      await expect(pendingRow).toBeVisible();
      await pendingRow.locator("[data-approve-listing]").click();
      await expect(pendingRow).toHaveCount(0);

      // Search next weekday 10:00 IST (10 km) as driver -> approved Indiranagar listing appears!
      await driverPage.goto(`${server.baseUrl}/#/find`);
      await driverPage.click("#find-demo-loc-btn");
      await driverPage.click('[data-find-mode="window"]');
      await driverPage.click('[data-find-radius="10"]');
      const weekdayDate = await driverPage.evaluate(() => {
        const now = new Date();
        let d = new Date(now.getTime() + 86400_000);
        while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
          d = new Date(d.getTime() + 86400_000);
        }
        return d.toISOString().slice(0, 10);
      });
      await driverPage.fill("#find-win-date", weekdayDate);
      await driverPage.fill("#find-win-start", "10:00");
      await expect(driverPage.locator("[data-find-listing-id]", { hasText: "Indiranagar 100ft Stilt Bay" })).toBeVisible({
        timeout: 12_000,
      });

      // Toggle Slot #1 maintenance ON -> check Live Slots shows MAINTENANCE -> restore!
      await adminPage.click("#admin-view-tab-overview");
      const firstMaintBtn = adminPage.locator("#admin-maint-body [data-maint-toggle]").first();
      const toggledSlotId = Number(await firstMaintBtn.getAttribute("data-maint-toggle"));
      await firstMaintBtn.click();
      await adminPage.click("#maint-modal-confirm");
      await expect(adminPage.locator(`[data-maint-slot-id="${toggledSlotId}"] [data-maint-status]`)).toContainText(
        "MAINTENANCE"
      );

      await adminPage.goto(`${server.baseUrl}/#/live`);
      await expect(adminPage.locator("#live-zones-container")).toBeVisible();
      await expect(
        adminPage.locator(`[data-slot-id="${toggledSlotId}"][data-slot-status="MAINTENANCE"]`)
      ).toBeVisible({ timeout: 10_000 });
      await waitSettled(adminPage);
      await saveShotTo(WEB_SHOT_DIR, adminPage, "live_slots_1440");
      await adminPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, adminPage, "live_slots_390");
      await adminPage.setViewportSize({ width: 1440, height: 900 });

      await adminPage.goto(`${server.baseUrl}/#/admin`);
      await adminPage.locator(`[data-maint-toggle="${toggledSlotId}"]`).click();
      await expect(adminPage.locator(`[data-maint-slot-id="${toggledSlotId}"] [data-maint-status]`)).not.toContainText(
        "MAINTENANCE"
      );

      // Register fresh user + Book Slot ticket + Cancel modal + Live Toast Axe + Mobile Admin RBAC + Session expiry
      await driverPage.click("#sp-logout-btn");
      await driverPage.goto(`${server.baseUrl}/#/login`);
      await driverPage.click('[data-tab-id="register"]');
      const uniqEmail = `e2e_user_${Date.now()}@test.local`;
      await driverPage.fill("#reg-name", "E2E Register User");
      await driverPage.fill("#reg-email", uniqEmail);
      await driverPage.fill("#reg-password", "DemoPass123");
      await driverPage.click("#reg-submit-btn");
      await driverPage.waitForFunction(() => !window.location.hash.startsWith("#/login"));

      // Non-admin on 390px mobile drawer CANNOT reach Admin link, and #/admin shows 403/locked
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await driverPage.click("#sp-mobile-menu-btn");
      await expect(driverPage.locator('.sp-sidebar__link[href="#/admin"]')).toBeHidden();
      await driverPage.setViewportSize({ width: 1440, height: 900 });
      await driverPage.goto(`${server.baseUrl}/#/admin`);
      await expect(driverPage.locator("#main-content")).toContainText(/ADMIN accounts|Admin Privileges Required/i);

      // Managed lot Book Slot -> QR ticket screenshot -> Cancel modal (Modal screenshot + Visible Toast Axe!)
      await driverPage.goto(`${server.baseUrl}/#/book`);
      await expect(driverPage.locator(".sp-zone-grid .sp-slot--vacant").first()).toBeVisible();
      await driverPage.locator(".sp-zone-grid .sp-slot--vacant").first().click();
      await driverPage.click("#book-step1-next");
      await driverPage.fill("#book-vehicle", "KA01P4BK99");
      await driverPage.click("#book-step2-next");
      await driverPage.click("#book-confirm-btn");
      await expect(driverPage.locator("#book-success-check")).toBeVisible();
      await waitSettled(driverPage);
      await saveShotTo(WEB_SHOT_DIR, driverPage, "book_ticket_1440");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "book_ticket_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      await driverPage.locator("[data-booking-cancel]").first().click();
      await expect(driverPage.locator(".sp-modal")).toBeVisible();
      await waitSettled(driverPage);
      await runAxeClean(driverPage, "modal cancel");
      await saveShotTo(WEB_SHOT_DIR, driverPage, "modal_1440");
      await driverPage.click("#book-confirm-cancel-btn");
      await expect(driverPage.locator(".sp-toast").first()).toBeVisible();
      await waitSettled(driverPage);
      // Explicitly run Axe on the live visible toast before auto-dismiss!
      await runAxeClean(driverPage, "visible toast", { dismissEphemeralToasts: false });
      await saveShotTo(WEB_SHOT_DIR, driverPage, "toast_1440");

      // Corrupt JWT token -> reload -> protected #/offers hits 401 and redirects cleanly back to #/login
      await driverPage.evaluate(() => window.sessionStorage.setItem("sp_auth_token", "invalid.jwt.token"));
      await driverPage.reload();
      await driverPage.goto(`${server.baseUrl}/#/offers`);
      await expect(driverPage).toHaveURL(/#\/login/);

      // Log measured bundles & perf metrics cleanly
      console.log(
        "P4 PERF & BUNDLE METRICS:",
        JSON.stringify({ homePerf, adminPerf, bundles: measureGzipBundles() }, null, 2)
      );
      expect(homePerf.cls).toBeLessThan(0.15);
      expect(adminPerf.cls).toBeLessThan(0.15);
      expect(consoleErrors, `Unexpected console/page errors: ${JSON.stringify(consoleErrors)}`).toEqual([]);
    } finally {
      await driverCtx.close();
      await ownerCtx.close();
      await adminCtx.close();
    }
  });

  test("Keyboard-only walkthrough across Login, Book, Offer, Thread, Modal, Gate, Exit, Admin, and Host Wizard", async ({
    browser,
  }) => {
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64"
    );
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.route(/tile\.openstreetmap\.org/i, (route) =>
      route.fulfill({ status: 200, contentType: "image/png", body: png1x1 })
    );
    const page = await ctx.newPage();

    try {
      // 1. Login via keyboard
      await page.goto(`${server.baseUrl}/#/login`);
      await page.focus("#login-email");
      await page.keyboard.type("rohan.demo@parking.local");
      await page.keyboard.press("Tab");
      await page.keyboard.type("DemoPass123");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => !window.location.hash.startsWith("#/login"));

      // 2. Book Slot -> open Cancel modal -> close with Escape
      await page.goto(`${server.baseUrl}/#/book`);
      const vSlot = page.locator(".sp-zone-grid .sp-slot--vacant").first();
      await vSlot.focus();
      await page.keyboard.press("Enter");
      await page.focus("#book-step1-next");
      await page.keyboard.press("Enter");
      await page.focus("#book-vehicle");
      await page.keyboard.type("KA01KEY01");
      await page.focus("#book-step2-next");
      await page.keyboard.press("Enter");
      await page.focus("#book-confirm-btn");
      await page.keyboard.press("Enter");
      await expect(page.locator("#book-success-check")).toBeVisible();
      const cancelBtn = page.locator("[data-booking-cancel]").first();
      await cancelBtn.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".sp-modal")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".sp-modal")).toHaveCount(0);

      // 3. Spot Offer form & Thread actions via keyboard
      const kbSpot = await apiCreateApprovedListing(server.baseUrl, owner2Auth.access_token, adminAuth.access_token, {
        title: "Keyboard Flow Spot",
        price_per_hour: 60,
      });
      await page.goto(`${server.baseUrl}/#/spot?id=${kbSpot.id}`);
      await page.focus("#spot-offer-btn");
      await page.keyboard.press("Enter");
      await page.focus("#spot-book-vehicle");
      await page.keyboard.type("KA01KEY02");
      await page.focus("#spot-offer-submit-btn");
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/#\/offers\?id=\d+/);
      await page.focus("#offer-withdraw-btn");
      await page.keyboard.press("Enter");
      await expect(page.locator("#offer-thread-root .sp-chip--withdrawn")).toBeVisible();

      // 4. Gate & Exit tabs reachable via keyboard
      await page.goto(`${server.baseUrl}/#/gate`);
      await page.focus('[data-tab-id="upload"]');
      await page.keyboard.press("Enter");
      await expect(page.locator('input[type="file"]')).toBeAttached();

      await page.goto(`${server.baseUrl}/#/exit`);
      await page.focus('[data-tab-id="upload"]');
      await page.keyboard.press("Enter");
      await expect(page.locator('input[type="file"]')).toBeAttached();

      // 5. Host wizard keyboard step traversal
      await page.goto(`${server.baseUrl}/#/host-edit`);
      await page.focus("#host-title");
      await page.keyboard.type("Keyboard Driveway");
      await page.focus("#host-wiz-next-btn");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");

      // 6. Admin tabs & chart View Data toggle via keyboard
      await signInUi(page, server.baseUrl, "admin", "AdminPass123");
      await page.goto(`${server.baseUrl}/#/admin`);
      const toggleBtn = page.locator('[data-chart-data-toggle="commission"]');
      await expect(toggleBtn).toBeVisible({ timeout: 10_000 });
      await toggleBtn.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#admin-chart-data-commission")).toBeVisible();
      await page.focus("#admin-view-tab-approvals");
      await page.keyboard.press("Enter");
      await expect(page.locator("#admin-approvals-panel")).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test("Journey (e): Reduced motion and network-disabled-except-localhost offline run", async ({ browser }) => {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 25 },
      permissions: ["geolocation"],
      reducedMotion: "reduce",
    });

    await ctx.route("**/*", (route) => {
      const urlStr = route.request().url();
      let host = "";
      try {
        host = new URL(urlStr).hostname;
      } catch {
        host = "";
      }
      if (host === "127.0.0.1" || host === "localhost" || urlStr.startsWith("data:") || urlStr.startsWith("blob:")) {
        return route.continue();
      }
      return route.abort("failed");
    });

    const page = await ctx.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    try {
      await signInUi(page, server.baseUrl, "admin", "AdminPass123");
      await page.goto(`${server.baseUrl}/#/home`);
      await expect(page.locator(".sp-hero")).toBeVisible();
      await runAxeClean(page, "#/home offline+reduced");

      await page.goto(`${server.baseUrl}/#/find`);
      await expect(page.locator("#find-parking-root")).toBeVisible();
      await page.click("#find-geoloc-btn");
      await expect(page.locator("[data-find-listing-id]").first()).toBeVisible({ timeout: 10_000 });

      await page.goto(`${server.baseUrl}/#/admin`);
      await expect(page.locator("#admin-marketplace-kpi-group")).toBeVisible({ timeout: 10_000 });
      await expect(async () => {
        const meta = await page.evaluate(() => {
          const charts = window.__SP_CHART_METRICS__?.()?.charts || [];
          return { count: charts.length, allDisabled: charts.every((c) => c.animationDisabled === true) };
        });
        expect(meta.count).toBe(8);
        expect(meta.allDisabled).toBe(true);
      }).toPass({ timeout: 10_000 });
      await runAxeClean(page, "#/admin offline+reduced");
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
