import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { PARKING_ROOT, startE2eServer } from "./helpers/server.mjs";
import {
  assertPalette,
  checkLayoutAndTargets,
  collectComputedColors,
  runAxeClean,
  saveGrayscaleShotTo,
  saveShotTo,
  signInUi,
  waitSettled,
} from "./helpers/audit.mjs";

const SHOT_DIR = path.join(PARKING_ROOT, "docs", "screenshots", "p3");

async function apiLogin(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.ok, `Login failed for ${email}`).toBe(true);
  return res.json();
}

async function apiCreateApprovedListing(baseUrl, ownerToken, adminToken, overrides = {}) {
  const payload = {
    title: "P3 Verified Driveway",
    description: "Safe gated bay for E2E proof.",
    locality: "MG Road",
    city: "Bengaluru",
    address_private: "99 Emerald Court Private Lane",
    lat: 12.9718,
    lng: 77.5952,
    vehicle_types: "BOTH",
    price_per_hour: 80,
    bike_price_per_hour: 40,
    daily_cap: 640,
    negotiable: true,
    auto_accept_price_per_hour: null,
    capacity: 2,
    tz: "Asia/Kolkata",
    availability_mode: "ALWAYS",
    min_booking_minutes: 30,
    max_booking_minutes: 1440,
    rules: [],
    windows: [],
    ...overrides,
  };
  const r = await fetch(`${baseUrl}/listings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    },
    body: JSON.stringify(payload),
  });
  const txt = await r.text();
  expect(r.ok, `Create listing failed: ${txt}`).toBe(true);
  const created = JSON.parse(txt);

  const mod = await fetch(`${baseUrl}/admin/listings/${created.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ status: "APPROVED" }),
  });
  expect(mod.ok).toBe(true);
  return created;
}

function queryTempDb(dbPath, pyScript) {
  const pythonBin = process.env.SP_PYTHON || "python";
  const out = execFileSync(pythonBin, ["-c", pyScript, dbPath], {
    cwd: PARKING_ROOT,
    encoding: "utf-8",
  });
  return JSON.parse(out.trim());
}

test.describe("P3 Negotiation UI Proofs (12 scenarios, 2 contexts, temp DB)", () => {
  let server;
  let dbBeforeStat = null;
  let adminAuth;
  let owner2Auth;
  let driverAuth;
  let driver2Auth;
  let thirdUserAuth;

  test.beforeAll(async () => {
    const prodDb = path.join(PARKING_ROOT, "parking.db");
    if (fs.existsSync(prodDb)) {
      dbBeforeStat = fs.statSync(prodDb);
    }
    server = await startE2eServer();
    adminAuth = await apiLogin(server.baseUrl, "admin", "AdminPass123");
    owner2Auth = await apiLogin(server.baseUrl, "owner2.demo@parking.local", "DemoPass123");
    driverAuth = await apiLogin(server.baseUrl, "rohan.demo@parking.local", "DemoPass123");
    driver2Auth = await apiLogin(server.baseUrl, "sneha.demo@parking.local", "DemoPass123");
    thirdUserAuth = await apiLogin(server.baseUrl, "vikram.demo@parking.local", "DemoPass123");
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

  test("Proofs 1-11: Full dual-context negotiation journeys, security, notifications, grayscale, cleanup, and accessibility", async ({
    browser,
  }) => {
    const driverCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 25 },
      permissions: ["geolocation"],
      acceptDownloads: true,
    });
    const ownerCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const thirdCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });

    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64"
    );
    for (const c of [driverCtx, ownerCtx, thirdCtx]) {
      await c.route(/tile\.openstreetmap\.org/i, (route) =>
        route.fulfill({ status: 200, contentType: "image/png", body: png1x1 })
      );
    }

    const driverPage = await driverCtx.newPage();
    const ownerPage = await ownerCtx.newPage();
    const thirdPage = await thirdCtx.newPage();
    const distinctColors = new Set();
    const consoleErrors = [];
    for (const p of [driverPage, ownerPage, thirdPage]) {
      p.on("console", (m) => {
        if (m.type() === "error") {
          const txt = m.text();
          // Intentionally exercised 404 (IDOR), 409 (cooldown/conflict/round-limit/3-open), 422 (range/monotonicity)
          if (/the server responded with a status of (404|409|422)\b/.test(txt)) return;
          consoleErrors.push(txt);
        }
      });
      p.on("pageerror", (e) => consoleErrors.push(String(e)));
    }

    try {
      // =====================================================================
      // PROOF 1: Happy path (offer -> counter -> accept -> QR entry -> exit -> UPI pay -> owner earnings match DB)
      // =====================================================================
      const happyListing = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        {
          title: "Emerald Gate Happy Bay",
          price_per_hour: 80,
          daily_cap: 640,
          capacity: 2,
          address_private: "14 Happy Villa Private Courtyard",
        }
      );

      // Guest flow from Spot -> login -> returns cleanly with offer panel auto-open!
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${happyListing.id}`);
      await expect(driverPage.locator("#spot-offer-btn")).toBeEnabled();
      await waitSettled(driverPage);
      await driverPage.fill("#spot-book-vehicle", "KA01P3HAP1");
      await driverPage.click("#spot-offer-btn");
      await expect(driverPage).toHaveURL(/#\/login\?next=/);
      await driverPage.fill("#login-email", "rohan.demo@parking.local");
      await driverPage.fill("#login-password", "DemoPass123");
      await driverPage.click("#login-submit-btn");
      await expect(driverPage).toHaveURL(new RegExp(`#/spot\\?id=${happyListing.id}$`));
      await expect(driverPage.locator("#spot-offer-price")).toBeVisible();
      await waitSettled(driverPage);
      assertPalette(await collectComputedColors(driverPage), distinctColors, "#/spot offer panel");
      await runAxeClean(driverPage, "#/spot offer panel");
      await saveShotTo(SHOT_DIR, driverPage, "spot_offer_1440");
      await checkLayoutAndTargets(driverPage, [390, 768, 1440], "#/spot offer panel");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(SHOT_DIR, driverPage, "spot_offer_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Ensure start time is within early gate entry window (~+2 min in Asia/Kolkata) so Gate QR works immediately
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
      await driverPage.fill("#spot-book-vehicle", "KA01P3HAP1");
      await driverPage.fill("#spot-offer-price", "50");
      await driverPage.fill("#spot-offer-note", "Arriving shortly for 2h bay.");
      await expect(driverPage.locator("#spot-offer-note-count")).toContainText("28 / 200");
      await driverPage.click("#spot-offer-submit-btn");

      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      const happyNegId = Number(new URLSearchParams(driverPage.url().split("?")[1]).get("id"));
      await expect(driverPage.locator("#offer-wait-banner")).toContainText("Waiting for Meera D.");

      // Proof 4 quick check on UI: while turn=OWNER, Accept/Reject/Counter controls disabled + explanation shown
      await expect(driverPage.locator("#offer-accept-btn")).toBeDisabled();
      await expect(driverPage.locator("#offer-reject-btn")).toBeDisabled();
      await expect(driverPage.locator("#offer-counter-btn")).toBeDisabled();
      await expect(driverPage.locator("#offer-turn-explanation")).toBeVisible();

      await waitSettled(driverPage);
      assertPalette(await collectComputedColors(driverPage), distinctColors, "#/offers?id OPEN");
      await runAxeClean(driverPage, "#/offers?id OPEN");
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_open_1440");
      await checkLayoutAndTargets(driverPage, [390, 768, 1440], "#/offers?id OPEN");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_open_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Owner signs in -> check #/host shows OPEN offers link -> opens #/offers -> counters Rs 65/h
      await signInUi(ownerPage, server.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      await ownerPage.goto(`${server.baseUrl}/#/host`);
      const openBadge = ownerPage.locator(`[data-listing-open-offers="${happyListing.id}"]`);
      await expect(openBadge).toContainText("1 OPEN offer");
      await waitSettled(ownerPage);
      await saveShotTo(SHOT_DIR, ownerPage, "host_open_offers_1440");

      await openBadge.click();
      await expect(ownerPage).toHaveURL(/#\/offers\?role=owner/);
      await expect(ownerPage.locator(`[data-offer-card-id="${happyNegId}"]`)).toBeVisible();
      await waitSettled(ownerPage);
      assertPalette(await collectComputedColors(ownerPage), distinctColors, "#/offers inbox");
      await runAxeClean(ownerPage, "#/offers inbox");
      await saveShotTo(SHOT_DIR, ownerPage, "offers_inbox_1440");
      await saveGrayscaleShotTo(SHOT_DIR, ownerPage, "grayscale_offers_inbox");
      await ownerPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(SHOT_DIR, ownerPage, "offers_inbox_390");
      await ownerPage.setViewportSize({ width: 1440, height: 900 });

      await ownerPage.click(`[data-offer-card-id="${happyNegId}"]`);
      await expect(ownerPage).toHaveURL(new RegExp(`#\\/offers\\?id=${happyNegId}$`));
      await expect(ownerPage.locator("#offer-counter-price")).toBeVisible();
      await ownerPage.fill("#offer-counter-price", "65");
      await ownerPage.fill("#offer-counter-note", "Meet me at Rs 65/h for gated shade.");
      await ownerPage.click("#offer-counter-btn");
      await expect(ownerPage.locator("#offer-wait-banner")).toContainText("Waiting for Rohan V.");

      // Proof 7 part A: Driver polls summary & gets badge + toast + aria-live within 10s
      await driverPage.goto(`${server.baseUrl}/#/home`);
      await expect(driverPage.locator("#sp-sidebar [data-offers-badge]")).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator(".sp-toast").first()).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator("#sp-offers-aria-live")).not.toBeEmpty({ timeout: 10_000 });

      // Driver opens thread -> sees counter timeline -> accepts Rs 65/h!
      await driverPage.goto(`${server.baseUrl}/#/offers?id=${happyNegId}`);
      await expect(driverPage.locator("#offer-accept-btn")).toBeEnabled();
      await driverPage.click("#offer-accept-btn");
      await expect(driverPage.locator("#offer-accepted-panel")).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator("#offer-revealed-address")).toContainText("14 Happy Villa Private Courtyard");
      await expect(driverPage.locator("img.sp-ticket__qr-img")).toBeVisible();
      await waitSettled(driverPage);
      assertPalette(await collectComputedColors(driverPage), distinctColors, "#/offers?id ACCEPTED");
      await runAxeClean(driverPage, "#/offers?id ACCEPTED");
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_accepted_1440");
      await saveGrayscaleShotTo(SHOT_DIR, driverPage, "grayscale_offers_timeline");
      await checkLayoutAndTargets(driverPage, [390, 768, 1440], "#/offers?id ACCEPTED");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_accepted_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Download QR PNG -> Gate entry by upload -> Backdate entry 2h -> Exit & Pay UPI -> check DB + Host Earnings!
      const downloadPromise = driverPage.waitForEvent("download");
      await driverPage.click("#offer-download-qr-btn");
      const download = await downloadPromise;
      const qrFilePath = path.join(server.tmpDir, `happy-${Date.now()}.png`);
      await download.saveAs(qrFilePath);

      const bkIdText = await driverPage.locator(".sp-ticket__id").first().textContent();
      const happyBookingId = Number((bkIdText || "").replace(/\D+/g, ""));
      expect(happyBookingId).toBeGreaterThan(0);

      await driverPage.goto(`${server.baseUrl}/#/gate`);
      await expect(driverPage.locator('[data-tab-id="upload"]')).toBeVisible();
      await driverPage.click('[data-tab-id="upload"]');
      await driverPage.setInputFiles('input[type="file"]', qrFilePath);
      await expect(driverPage.locator('[data-barrier-state="GRANTED"]')).toBeVisible({ timeout: 10_000 });

      // Backdate entry_time by 1h55m (115 min) in temp DB so ceil(115/60) * Rs 65 = 2 * 65 = Rs 130
      queryTempDb(
        server.dbPath,
        `import sqlite3, sys, json
from datetime import datetime, timedelta, timezone
con = sqlite3.connect(sys.argv[1])
t = (datetime.now(timezone.utc) - timedelta(hours=1, minutes=55)).strftime('%Y-%m-%d %H:%M:%S.%f')
con.execute("UPDATE bookings SET entry_time = ? WHERE id = ?", (t, ${happyBookingId}))
con.commit()
print(json.dumps({"ok": True}))`
      );

      await driverPage.goto(`${server.baseUrl}/#/exit`);
      await expect(driverPage.locator('[data-tab-id="upload"]')).toBeVisible();
      await driverPage.click('[data-tab-id="upload"]');
      await driverPage.setInputFiles('input[type="file"]', qrFilePath);
      await expect(driverPage.locator("#exit-total-amount")).toContainText("130", { timeout: 10_000 });
      await driverPage.click("#exit-to-payment-btn");
      await driverPage.fill("#exit-upi-input", "rohan@okaxis");
      await driverPage.click("#exit-pay-submit-btn");
      await expect(driverPage.locator("#exit-payment-ref")).toBeVisible({ timeout: 10_000 });

      const dbMoney = queryTempDb(
        server.dbPath,
        `import sqlite3, sys, json
con = sqlite3.connect(sys.argv[1])
p = con.execute("SELECT amount, platform_fee, owner_earning FROM payments WHERE booking_id = ?", (${happyBookingId},)).fetchone()
tot = con.execute("""
    SELECT COALESCE(SUM(p.amount),0), COALESCE(SUM(p.platform_fee),0), COALESCE(SUM(p.owner_earning),0)
    FROM payments p JOIN bookings b ON p.booking_id = b.id JOIN listings l ON b.listing_id = l.id
    WHERE l.owner_id = ? AND p.status = 'COMPLETED'
""", (${owner2Auth.user.id},)).fetchone()
print(json.dumps({"payment": list(p), "owner_totals": [int(tot[0]), int(tot[1]), int(tot[2])]}))`
      );
      expect(Number(dbMoney.payment[0])).toBe(130);
      expect(dbMoney.payment[1] + dbMoney.payment[2]).toBe(130);
      expect(dbMoney.payment[1]).toBe(20); // ceil(130 * 15 / 100)
      expect(dbMoney.payment[2]).toBe(110);

      await ownerPage.goto(`${server.baseUrl}/#/host`);
      await expect(ownerPage.locator("#host-earnings-gross")).toContainText(`Rs ${dbMoney.owner_totals[0]}`);
      await expect(ownerPage.locator("#host-earnings-fee")).toContainText(`Rs ${dbMoney.owner_totals[1]}`);
      await expect(ownerPage.locator("#host-earnings-net-stat")).toContainText(`Rs ${dbMoney.owner_totals[2]}`);

      // =====================================================================
      // PROOF 2: Reject -> cooldown error -> fallback excludes failed listing, budget ON -> books backup
      // =====================================================================
      const rejTarget = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        {
          title: "Primary Rejected Courtyard",
          price_per_hour: 70,
          lat: 12.9718,
          lng: 77.5948,
        }
      );
      const backupSpot = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        {
          title: "Affordable Backup Annex",
          price_per_hour: 38,
          lat: 12.9721,
          lng: 77.5951,
        }
      );
      const priceyBackup = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        {
          title: "Premium Backup Porch",
          price_per_hour: 62,
          lat: 12.9722,
          lng: 77.5952,
        }
      );

      await driverPage.goto(`${server.baseUrl}/#/spot?id=${rejTarget.id}`);
      await driverPage.click("#spot-offer-btn");
      await driverPage.fill("#spot-book-vehicle", "KA01RJ1111");
      await driverPage.fill("#spot-offer-price", "40");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      const rejNegId = Number(new URLSearchParams(driverPage.url().split("?")[1]).get("id"));

      await ownerPage.goto(`${server.baseUrl}/#/offers?id=${rejNegId}`);
      await ownerPage.click("#offer-reject-btn");
      await expect(ownerPage.locator("#offer-thread-root .sp-chip--rejected")).toBeVisible();

      // Try overlapping offer -> hits rejection cooldown!
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${rejTarget.id}`);
      await driverPage.click("#spot-offer-btn");
      await driverPage.fill("#spot-book-vehicle", "KA01RJ1111");
      await driverPage.fill("#spot-offer-price", "45");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage.locator("#spot-offer-alert")).toContainText(/cooldown/i);

      // Go back to rejected thread -> verify fallback panel, budget ON by default, failed spot excluded
      await driverPage.goto(`${server.baseUrl}/#/offers?id=${rejNegId}`);
      await expect(driverPage.locator("#offer-fallback-panel")).toBeVisible();
      await expect(driverPage.locator("#offer-fallback-within-budget")).toBeChecked();
      await expect(driverPage.locator(`[data-fallback-listing-id="${backupSpot.id}"]`)).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator(`[data-fallback-listing-id="${rejTarget.id}"]`)).toHaveCount(0);
      await expect(driverPage.locator(`[data-fallback-listing-id="${priceyBackup.id}"]`)).toHaveCount(0);

      await waitSettled(driverPage);
      assertPalette(await collectComputedColors(driverPage), distinctColors, "#/offers?id REJECTED fallback");
      await runAxeClean(driverPage, "#/offers?id REJECTED fallback");
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_fallback_1440");
      await checkLayoutAndTargets(driverPage, [390, 768, 1440], "#/offers?id REJECTED fallback");
      await driverPage.setViewportSize({ width: 390, height: 844 });
      await saveShotTo(SHOT_DIR, driverPage, "offers_thread_fallback_390");
      await driverPage.setViewportSize({ width: 1440, height: 900 });

      // Toggle Include all prices ON -> higher priced spot appears too
      await driverPage.check("#offer-fallback-all-prices");
      await expect(driverPage.locator(`[data-fallback-listing-id="${priceyBackup.id}"]`)).toBeVisible({ timeout: 10_000 });
      await expect(driverPage.locator(`[data-fallback-listing-id="${rejTarget.id}"]`)).toHaveCount(0);

      // Book backup spot directly from fallback card!
      await driverPage.click(`[data-fallback-go="${backupSpot.id}"]`);
      await expect(driverPage).toHaveURL(new RegExp(`#\\/spot\\?id=${backupSpot.id}$`));
      await driverPage.fill("#spot-book-vehicle", "KA01BK9999");
      await driverPage.click("#spot-book-btn");
      await driverPage.click("#spot-confirm-submit-btn");
      await expect(driverPage.locator("#spot-booking-success")).toBeVisible({ timeout: 10_000 });

      // =====================================================================
      // PROOF 3 (part 1 & 3): Withdraw & UNAVAILABLE when last slot taken
      // =====================================================================
      const singleSlotSpot = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        { title: "Single Bay Race Spot", price_per_hour: 60, capacity: 1 }
      );
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${singleSlotSpot.id}`);
      await driverPage.click("#spot-offer-btn");
      await driverPage.fill("#spot-book-vehicle", "KA01WD1234");
      await driverPage.fill("#spot-offer-price", "40");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      await driverPage.click("#offer-withdraw-btn");
      await expect(driverPage.locator("#offer-thread-root .sp-chip--withdrawn")).toBeVisible();
      await expect(driverPage.locator("#offer-fallback-panel")).toBeVisible();

      // UNAVAILABLE: sneha opens offer on singleSlotSpot (next day future time), thirdUser takes the only slot, owner clicks Accept
      const unavailWinStart = new Date(Date.now() + 26 * 3600_000).toISOString();
      const unavailWinEnd = new Date(Date.now() + 28 * 3600_000).toISOString();
      const unavailStartRes = await fetch(`${server.baseUrl}/negotiations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${driver2Auth.access_token}`,
        },
        body: JSON.stringify({
          listing_id: singleSlotSpot.id,
          start: unavailWinStart,
          end: unavailWinEnd,
          vehicle_type: "CAR",
          vehicle_number: "KA01UV1111",
          offer_price_per_hour: 42,
        }),
      });
      expect(unavailStartRes.status).toBe(201);
      const unavailNeg = await unavailStartRes.json();

      // Third user books that exact slot
      const takeRes = await fetch(`${server.baseUrl}/bookings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${thirdUserAuth.access_token}`,
        },
        body: JSON.stringify({
          listing_id: singleSlotSpot.id,
          vehicle_number: "KA01TK0001",
          vehicle_type: "CAR",
          start_time: unavailWinStart,
          end_time: unavailWinEnd,
        }),
      });
      expect(takeRes.status).toBe(201);

      await ownerPage.goto(`${server.baseUrl}/#/offers?id=${unavailNeg.id}`);
      await ownerPage.click("#offer-accept-btn");
      await expect(ownerPage.locator("#offer-thread-root .sp-chip--unavailable")).toBeVisible({ timeout: 10_000 });
      await expect(ownerPage.locator("#offer-failed-reason")).toBeVisible();
      await expect(ownerPage.locator("#offer-fallback-panel")).toBeVisible();

      // =====================================================================
      // PROOF 4: Print forced server rejections (range, monotonicity, round limit, own listing, 3 open, cooldown)
      // =====================================================================
      const rejMessages = await driverPage.evaluate(
        async ({ baseUrl, ownerToken, driverToken, spotId, rejId, rejNegIdParam }) => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const s = (h) => new Date(Date.now() + h * 3600_000).toISOString();
          const post = async (url, token, body) => {
            const r = await fetch(`${baseUrl}${url}`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify(body),
            });
            const d = await r.json();
            const txt = Array.isArray(d.detail) ? d.detail.map((x) => x.msg).join("; ") : String(d.detail);
            return { status: r.status, detail: txt };
          };
          const out = {};
          const tempOpenIds = [];

          out.range = await post("/negotiations", driverToken, {
            listing_id: spotId, start: s(5), end: s(7), vehicle_type: "CAR",
            vehicle_number: "KA01VR01", offer_price_per_hour: 10,
          });
          out.own_listing = await post("/negotiations", ownerToken, {
            listing_id: spotId, start: s(5), end: s(7), vehicle_type: "CAR",
            vehicle_number: "KA01VR02", offer_price_per_hour: 45,
          });
          const rejDetail = await fetch(`${baseUrl}/negotiations/${rejNegIdParam}`, {
            headers: { Authorization: `Bearer ${driverToken}` },
          }).then((r) => r.json());
          out.cooldown = await post("/negotiations", driverToken, {
            listing_id: rejId, start: rejDetail.start_utc, end: rejDetail.end_utc, vehicle_type: "CAR",
            vehicle_number: "KA01RJ1111", offer_price_per_hour: 45,
          });

          // Create thread -> test monotonicity & round limit + 3 open (waiting >1s between actions on same thread)
          const nA = await fetch(`${baseUrl}/negotiations`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${driverToken}` },
            body: JSON.stringify({
              listing_id: spotId, start: s(5), end: s(7), vehicle_type: "CAR",
              vehicle_number: "KA01VR03", offer_price_per_hour: 45,
            }),
          }).then((r) => r.json());
          tempOpenIds.push(nA.id);
          await sleep(1080);
          await post(`/negotiations/${nA.id}/action`, ownerToken, { action: "COUNTER", price_per_hour: 70 });
          await sleep(1080);
          out.monotonicity = await post(`/negotiations/${nA.id}/action`, driverToken, { action: "COUNTER", price_per_hour: 45 });
          await sleep(1080);
          await post(`/negotiations/${nA.id}/action`, driverToken, { action: "COUNTER", price_per_hour: 52 });
          await sleep(1080);
          await post(`/negotiations/${nA.id}/action`, ownerToken, { action: "COUNTER", price_per_hour: 65 });
          await sleep(1080);
          await post(`/negotiations/${nA.id}/action`, driverToken, { action: "COUNTER", price_per_hour: 58 });
          await sleep(1080);
          await post(`/negotiations/${nA.id}/action`, ownerToken, { action: "COUNTER", price_per_hour: 62 });
          await sleep(1080);
          out.round_limit = await post(`/negotiations/${nA.id}/action`, driverToken, { action: "COUNTER", price_per_hour: 60 });

          // Trigger 3 OPEN cap for driver (withdraw/open others until 3 OPEN, 4th fails)
          const openList = await fetch(`${baseUrl}/negotiations?role=renter&status=OPEN`, {
            headers: { Authorization: `Bearer ${driverToken}` },
          }).then((r) => r.json());
          for (let i = openList.length; i < 3; i++) {
            const extra = await fetch(`${baseUrl}/negotiations`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${driverToken}` },
              body: JSON.stringify({
                listing_id: spotId, start: s(10 + i * 3), end: s(12 + i * 3), vehicle_type: "CAR",
                vehicle_number: "KA01OP01", offer_price_per_hour: 45,
              }),
            }).then((r) => r.json());
            if (extra?.id) tempOpenIds.push(extra.id);
          }
          out.three_open = await post("/negotiations", driverToken, {
            listing_id: spotId, start: s(20), end: s(22), vehicle_type: "CAR",
            vehicle_number: "KA01OP99", offer_price_per_hour: 45,
          });

          // Withdraw temporary OPEN negotiations so Proof 5 starts with <3 open slots
          await sleep(1080);
          for (const tid of tempOpenIds) {
            await post(`/negotiations/${tid}/action`, driverToken, { action: "WITHDRAW" });
          }
          return out;
        },
        {
          baseUrl: server.baseUrl,
          ownerToken: owner2Auth.access_token,
          driverToken: driverAuth.access_token,
          spotId: happyListing.id,
          rejId: rejTarget.id,
          rejNegIdParam: rejNegId,
        }
      );
      console.log("P3 FORCED SERVER REJECTIONS:", JSON.stringify(rejMessages, null, 2));
      for (const k of ["range", "monotonicity", "round_limit", "own_listing", "three_open", "cooldown"]) {
        expect(rejMessages[k].status, `${k} status`).toBeGreaterThanOrEqual(400);
        expect(rejMessages[k].detail.length, `${k} detail`).toBeGreaterThan(5);
      }

      // =====================================================================
      // PROOF 5: Auto-accept zero-leak scan across all driver HTTP responses & DOM
      // =====================================================================
      const aaListing = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        {
          title: "Secret AutoAccept Sanctuary",
          price_per_hour: 500,
          daily_cap: 4000,
          auto_accept_price_per_hour: 437,
          capacity: 2,
        }
      );
      const aaIntercepted = [];
      const aaListener = async (res) => {
        if (res.url().startsWith(server.baseUrl)) {
          try {
            aaIntercepted.push({ url: res.url(), text: await res.text() });
          } catch {
            // ignore
          }
        }
      };
      driverPage.on("response", aaListener);
      await driverPage.goto(`${server.baseUrl}/#/spot?id=${aaListing.id}`);
      await driverPage.click("#spot-offer-btn");
      await driverPage.fill("#spot-book-vehicle", "KA01AA4500");
      await driverPage.fill("#spot-offer-price", "450");
      await driverPage.click("#spot-offer-submit-btn");
      await expect(driverPage).toHaveURL(/#\/offers\?id=\d+/);
      await expect(driverPage.locator("#offer-accepted-panel")).toBeVisible({ timeout: 10_000 });
      driverPage.off("response", aaListener);

      const aaDomText = await driverPage.evaluate(() => document.body.innerText);
      expect(aaDomText).not.toContain("437");
      expect(aaDomText).not.toContain("auto_accept");
      for (const rec of aaIntercepted) {
        expect(rec.text, `Secret 437 leaked in ${rec.url}`).not.toContain("437");
        expect(rec.text, `auto_accept leaked in ${rec.url}`).not.toContain("auto_accept");
      }

      // =====================================================================
      // PROOF 6: IDOR (3rd user -> not-found) & privacy ("First L.", zero email/phone)
      // =====================================================================
      await signInUi(thirdPage, server.baseUrl, "vikram.demo@parking.local", "DemoPass123");
      await thirdPage.goto(`${server.baseUrl}/#/offers?id=${happyNegId}`);
      await expect(thirdPage.locator("#offer-not-found")).toBeVisible({ timeout: 10_000 });

      await driverPage.goto(`${server.baseUrl}/#/offers?id=${happyNegId}`);
      await expect(driverPage.locator("#offer-counterparty-name")).toHaveText("Meera D.");
      const mainPrivacyText = await driverPage.locator("#main-content").innerText();
      expect(mainPrivacyText).not.toMatch(/@[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(mainPrivacyText).not.toMatch(/\+91|\b[6-9]\d{9}\b/);

      // =====================================================================
      // PROOF 8: XSS in listing title & note renders strictly as plain text
      // =====================================================================
      const xssTitle = '<img src=x onerror="window.__xssTitle=1"> Driveway';
      const xssNote = '<script>window.__xssNote=1</script><b>XSS-Test</b>';
      const xssSpot = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        { title: xssTitle, price_per_hour: 60 }
      );
      const xssNeg = await fetch(`${server.baseUrl}/negotiations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${driver2Auth.access_token}`,
        },
        body: JSON.stringify({
          listing_id: xssSpot.id,
          start: new Date(Date.now() + 25 * 3600_000).toISOString(),
          end: new Date(Date.now() + 27 * 3600_000).toISOString(),
          vehicle_type: "CAR",
          vehicle_number: "KA01XS1010",
          offer_price_per_hour: 40,
          note: xssNote,
        }),
      }).then((r) => r.json());

      await ownerPage.goto(`${server.baseUrl}/#/offers?id=${xssNeg.id}`);
      await expect(ownerPage.locator("[data-event-note]").first()).toContainText("<script>");
      const xssExecuted = await ownerPage.evaluate(() => ({
        title: window.__xssTitle || null,
        note: window.__xssNote || null,
      }));
      expect(xssExecuted).toEqual({ title: null, note: null });

      // =====================================================================
      // PROOF 9: Simultaneous Accept clicks across two owner contexts -> 1 booking
      // =====================================================================
      const raceSpot = await apiCreateApprovedListing(
        server.baseUrl,
        owner2Auth.access_token,
        adminAuth.access_token,
        { title: "Concurrent Accept Slot", price_per_hour: 70, capacity: 1 }
      );
      const rs = new Date(Date.now() + 30 * 3600_000).toISOString();
      const re = new Date(Date.now() + 32 * 3600_000).toISOString();
      const rNeg1 = await fetch(`${server.baseUrl}/negotiations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${driver2Auth.access_token}` },
        body: JSON.stringify({
          listing_id: raceSpot.id, start: rs, end: re,
          vehicle_type: "CAR", vehicle_number: "KA01RC0001", offer_price_per_hour: 50,
        }),
      }).then((r) => r.json());
      const rNeg2 = await fetch(`${server.baseUrl}/negotiations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${thirdUserAuth.access_token}` },
        body: JSON.stringify({
          listing_id: raceSpot.id, start: rs, end: re,
          vehicle_type: "CAR", vehicle_number: "KA01RC0002", offer_price_per_hour: 55,
        }),
      }).then((r) => r.json());

      const ownerPage2 = await ownerCtx.newPage();
      await signInUi(ownerPage2, server.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      await ownerPage.goto(`${server.baseUrl}/#/offers?id=${rNeg1.id}`);
      await ownerPage2.goto(`${server.baseUrl}/#/offers?id=${rNeg2.id}`);
      await Promise.all([
        expect(ownerPage.locator("#offer-accept-btn")).toBeEnabled(),
        expect(ownerPage2.locator("#offer-accept-btn")).toBeEnabled(),
      ]);
      await Promise.all([
        ownerPage.click("#offer-accept-btn"),
        ownerPage2.click("#offer-accept-btn"),
      ]);
      await expect(async () => {
        const s1 = await fetch(`${server.baseUrl}/negotiations/${rNeg1.id}`, {
          headers: { Authorization: `Bearer ${owner2Auth.access_token}` },
        }).then((r) => r.json());
        const s2 = await fetch(`${server.baseUrl}/negotiations/${rNeg2.id}`, {
          headers: { Authorization: `Bearer ${owner2Auth.access_token}` },
        }).then((r) => r.json());
        expect([s1.status, s2.status].sort()).toEqual(["ACCEPTED", "UNAVAILABLE"]);
      }).toPass({ timeout: 8000 });
      await ownerPage2.close();

      // =====================================================================
      // PROOF 7 (part B): Off-route, Hidden-tab, and Logged-out polling stops cleanly
      // =====================================================================
      let summaryHits = 0;
      let threadHits = 0;
      const pollCounter = (req) => {
        const u = req.url();
        if (u.includes("/negotiations/summary")) summaryHits += 1;
        else if (u.includes("/negotiations")) threadHits += 1;
      };
      driverPage.on("request", pollCounter);

      // Off-route check: leave #/offers -> routePollers must be 0
      await driverPage.goto(`${server.baseUrl}/#/home`);
      await waitSettled(driverPage);
      const offRouteMetrics = await driverPage.evaluate(() => window.__SP_POLL_METRICS__?.());
      expect(offRouteMetrics.routePollers).toBe(0);
      threadHits = 0;
      await driverPage.waitForTimeout(1500);
      expect(threadHits).toBe(0);

      // Hidden-tab check: mock document.hidden=true, dispatch visibilitychange, verify 0 polls for 8.5s
      await driverPage.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      summaryHits = 0;
      threadHits = 0;
      await driverPage.waitForTimeout(8500);
      expect(summaryHits, "Summary poller fired while hidden").toBe(0);
      expect(threadHits, "Thread poller fired while hidden").toBe(0);
      await driverPage.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: false, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });

      // Logged-out check: Sign Out -> summaryPoller must pause cleanly (activePollers === 0)
      await driverPage.click("#sp-logout-btn");
      await waitSettled(driverPage);
      const loggedOutPoll = await driverPage.evaluate(() => window.__SP_POLL_METRICS__?.());
      expect(loggedOutPoll.activePollers).toBe(0);
      summaryHits = 0;
      await driverPage.waitForTimeout(1200);
      expect(summaryHits).toBe(0);
      driverPage.off("request", pollCounter);

      // PROOF 11: 5 navigation cycles cleanup + reduced motion
      for (let cycle = 0; cycle < 5; cycle++) {
        await ownerPage.goto(`${server.baseUrl}/#/home`);
        await expect(ownerPage.locator(".sp-hero")).toBeVisible();
        await ownerPage.goto(`${server.baseUrl}/#/find`);
        await expect(ownerPage.locator("#find-parking-root")).toBeVisible();
        await ownerPage.goto(`${server.baseUrl}/#/spot?id=${happyListing.id}`);
        await expect(ownerPage.locator("#spot-detail-root")).toBeVisible();
        await ownerPage.goto(`${server.baseUrl}/#/offers`);
        await expect(ownerPage.locator("#offers-inbox-root")).toBeVisible();
        await ownerPage.goto(`${server.baseUrl}/#/offers?id=${happyNegId}`);
        await expect(ownerPage.locator("#offer-thread-root")).toBeVisible();
      }
      await ownerPage.goto(`${server.baseUrl}/#/offline`);
      await waitSettled(ownerPage);
      const cleanup = await ownerPage.evaluate(() => ({
        maps: window.__SP_MAP_METRICS__?.()?.activeMaps ?? 0,
        gsap: window.__SP_GSAP_METRICS__?.() ?? { scrollTriggers: 0, loopingTweens: 0 },
        blobs: window.__SP_BLOB_METRICS__?.()?.activeBlobs ?? 0,
        pollers: window.__SP_POLL_METRICS__?.() ?? { routePollers: 0 },
      }));
      expect(cleanup.maps).toBe(0);
      expect(cleanup.gsap.scrollTriggers).toBe(0);
      expect(cleanup.blobs).toBe(0);
      expect(cleanup.pollers.routePollers).toBe(0);

      // Reduced-motion context check
      const rmCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        reducedMotion: "reduce",
      });
      const rmPage = await rmCtx.newPage();
      await signInUi(rmPage, server.baseUrl, "rohan.demo@parking.local", "DemoPass123");
      await rmPage.goto(`${server.baseUrl}/#/offers?id=${happyNegId}`);
      await expect(rmPage.locator("#offer-accepted-panel")).toBeVisible();
      await runAxeClean(rmPage, "#/offers?id reduced-motion");
      await rmCtx.close();

      expect(consoleErrors, `Unexpected console/page errors: ${JSON.stringify(consoleErrors)}`).toEqual([]);
    } finally {
      await driverCtx.close();
      await ownerCtx.close();
      await thirdCtx.close();
    }
  });

  test("Proof 3b: Tiny NEGOTIATION_TURN_MINUTES expiry transitions live to EXPIRED + SYSTEM event + fallback", async ({
    browser,
  }) => {
    const expServer = await startE2eServer({ NEGOTIATION_TURN_MINUTES: "0.05" }); // ~3 seconds
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    try {
      const adm = await apiLogin(expServer.baseUrl, "admin", "AdminPass123");
      const own = await apiLogin(expServer.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      const spot = await apiCreateApprovedListing(expServer.baseUrl, own.access_token, adm.access_token, {
        title: "Fast Expiry Test Spot",
        price_per_hour: 60,
      });

      await signInUi(page, expServer.baseUrl, "rohan.demo@parking.local", "DemoPass123");
      await page.goto(`${expServer.baseUrl}/#/spot?id=${spot.id}`);
      await page.click("#spot-offer-btn");
      await page.fill("#spot-book-vehicle", "KA01EX0003");
      await page.fill("#spot-offer-price", "40");
      await page.click("#spot-offer-submit-btn");
      await expect(page).toHaveURL(/#\/offers\?id=\d+/);

      // Within ~5s the live timer reaches 00:00 and reloads as EXPIRED with SYSTEM event + fallback
      await expect(page.locator("#offer-thread-root .sp-chip--expired")).toBeVisible({ timeout: 12_000 });
      await expect(page.locator("#offer-timeline-list")).toContainText(/Expired/i);
      await expect(page.locator("#offer-fallback-panel")).toBeVisible();
      await waitSettled(page);
      await runAxeClean(page, "#/offers?id EXPIRED");
    } finally {
      await ctx.close();
      await expServer.stop();
    }
  });

  test("Proof 12: SIMPLE-scope server hides counter controls and completes 1-offer accept cleanly", async ({
    browser,
  }) => {
    const simpleServer = await startE2eServer({ NEGOTIATION_SCOPE: "SIMPLE" });
    const dCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const oCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const dPage = await dCtx.newPage();
    const oPage = await oCtx.newPage();

    try {
      const adm = await apiLogin(simpleServer.baseUrl, "admin", "AdminPass123");
      const own = await apiLogin(simpleServer.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      const spot = await apiCreateApprovedListing(simpleServer.baseUrl, own.access_token, adm.access_token, {
        title: "Simple Scope Spot",
        price_per_hour: 60,
      });

      await signInUi(dPage, simpleServer.baseUrl, "rohan.demo@parking.local", "DemoPass123");
      await dPage.goto(`${simpleServer.baseUrl}/#/spot?id=${spot.id}`);
      await dPage.click("#spot-offer-btn");
      await dPage.fill("#spot-book-vehicle", "KA01SM0001");
      await dPage.fill("#spot-offer-price", "42");
      await dPage.click("#spot-offer-submit-btn");
      await expect(dPage).toHaveURL(/#\/offers\?id=\d+/);
      const negId = Number(new URLSearchParams(dPage.url().split("?")[1]).get("id"));

      await signInUi(oPage, simpleServer.baseUrl, "owner2.demo@parking.local", "DemoPass123");
      await oPage.goto(`${simpleServer.baseUrl}/#/offers?id=${negId}`);
      await expect(oPage.locator("#offer-accept-btn")).toBeEnabled();
      await expect(oPage.locator("#offer-reject-btn")).toBeEnabled();
      // Counter UI MUST be hidden in SIMPLE scope!
      await expect(oPage.locator("#offer-counter-section")).toHaveCount(0);
      await expect(oPage.locator("#offer-counter-price")).toHaveCount(0);
      await expect(oPage.locator("#offer-counter-btn")).toHaveCount(0);
      await expect(oPage.locator("#offer-simple-mode-note")).toBeVisible();

      await oPage.click("#offer-accept-btn");
      await expect(oPage.locator("#offer-accepted-panel")).toBeVisible({ timeout: 10_000 });
      await waitSettled(oPage);
      await runAxeClean(oPage, "#/offers?id SIMPLE accepted");
    } finally {
      await dCtx.close();
      await oCtx.close();
      await simpleServer.stop();
    }
  });
});
