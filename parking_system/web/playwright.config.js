import fs from "node:fs";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const defaultExe = chromium.executablePath();
    if (defaultExe && fs.existsSync(defaultExe)) return defaultExe;
  } catch {
    // fallback search below
  }
  const cacheRoot = path.join(
    process.env.LOCALAPPDATA || process.env.HOME || "",
    "ms-playwright"
  );
  if (fs.existsSync(cacheRoot)) {
    const dirs = fs.readdirSync(cacheRoot).sort().reverse();
    for (const d of dirs) {
      const headlessShell = path.join(
        cacheRoot,
        d,
        "chrome-headless-shell-win64",
        "chrome-headless-shell.exe"
      );
      if (fs.existsSync(headlessShell)) return headlessShell;
      const fullChrome = path.join(cacheRoot, d, "chrome-win64", "chrome.exe");
      if (fs.existsSync(fullChrome)) return fullChrome;
    }
  }
  const sysChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  if (fs.existsSync(sysChrome)) return sysChrome;
  return undefined;
}

const exe = resolveChromiumExecutable();

export default defineConfig({
  testDir: "./e2e",
  testMatch: /.*\.spec\.mjs/,
  timeout: 120_000,
  expect: {
    timeout: 12_000,
  },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  use: {
    headless: true,
    launchOptions: exe ? { executablePath: exe } : {},
    viewport: { width: 1440, height: 900 },
    actionTimeout: 15_000,
    navigationTimeout: 20_000,
    screenshot: "only-on-failure",
    trace: "off",
  },
});
