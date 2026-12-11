import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PARKING_ROOT = path.resolve(__dirname, "../../..");

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Backend did not become healthy at ${baseUrl}/health within ${timeoutMs}ms`);
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);

  return new Promise((resolve) => {
    let timer;
    const finish = (exited) => {
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    child.once("exit", onExit);
    timer = setTimeout(() => finish(false), timeoutMs);

    if (child.exitCode !== null || child.signalCode !== null) finish(true);
  });
}

export async function startE2eServer(extraEnv = {}) {
  const port = await findFreePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "smartpark-e2e-"));
  const dbPath = path.join(tmpDir, "e2e_parking.db");
  const qrDir = path.join(tmpDir, "qr_codes");
  fs.mkdirSync(qrDir, { recursive: true });

  const scriptPath = path.join(__dirname, "run_e2e_server.py");
  const pythonBin = process.env.SP_PYTHON || "python";

  const logs = [];
  const child = spawn(
    pythonBin,
    [scriptPath, "--db-path", dbPath, "--qr-dir", qrDir, "--port", String(port)],
    {
      cwd: PARKING_ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  child.stdout.on("data", (d) => logs.push(d.toString()));
  child.stderr.on("data", (d) => logs.push(d.toString()));

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(baseUrl, 30_000);
  } catch (err) {
    child.kill("SIGKILL");
    throw new Error(`${err.message}\nServer logs:\n${logs.join("")}`);
  }

  return {
    baseUrl,
    port,
    tmpDir,
    dbPath,
    qrDir,
    getLogs: () => logs.join(""),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        if (!(await waitForExit(child, 4000))) {
          child.kill("SIGKILL");
          if (!(await waitForExit(child, 4000))) {
            throw new Error("E2E backend process did not exit after SIGKILL");
          }
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

export async function apiLogin(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    throw new Error(`Login failed (${res.status}) for ${email}: ${await res.text()}`);
  }
  return res.json();
}

export async function apiCreateApprovedListing(baseUrl, ownerToken, adminToken, overrides = {}) {
  const payload = {
    title: "P4 Verified Driveway",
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
  if (!r.ok) {
    throw new Error(`Create listing failed (${r.status}): ${txt}`);
  }
  const created = JSON.parse(txt);

  const mod = await fetch(`${baseUrl}/admin/listings/${created.id}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ status: "APPROVED" }),
  });
  if (!mod.ok) {
    throw new Error(`Approve listing failed (${mod.status}): ${await mod.text()}`);
  }
  return created;
}

export function backdateBookingEntryMinutes(dbPath, bookingId, minutesAgo) {
  const pythonBin = process.env.SP_PYTHON || "python";
  const script = `import sqlite3, sys
from datetime import datetime, timedelta, timezone
con = sqlite3.connect(sys.argv[1])
t = (datetime.now(timezone.utc) - timedelta(minutes=int(sys.argv[3]))).strftime('%Y-%m-%d %H:%M:%S.%f')
con.execute("UPDATE bookings SET entry_time = ? WHERE id = ?", (t, int(sys.argv[2])))
con.commit()
con.close()`;
  execFileSync(pythonBin, ["-c", script, dbPath, String(bookingId), String(minutesAgo)], {
    cwd: PARKING_ROOT,
    encoding: "utf-8",
  });
}
