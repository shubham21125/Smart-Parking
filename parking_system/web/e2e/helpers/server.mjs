import { spawn } from "node:child_process";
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
      if (!child.killed) {
        child.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve();
          }, 4000);
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}
