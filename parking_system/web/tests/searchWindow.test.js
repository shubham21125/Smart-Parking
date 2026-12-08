import { describe, expect, it, beforeEach } from "vitest";
import { createStore } from "../src/store.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("in-memory searchWindow", () => {
  let local;
  let session;

  beforeEach(() => {
    local = createMemoryStorage();
    session = createMemoryStorage();
    globalThis.localStorage = local;
    globalThis.sessionStorage = session;
  });

  it("keeps searchWindow in memory only and never persists it to web storage", () => {
    const store = createStore();
    const win = {
      mode: "window",
      vehicleType: "BIKE",
      startIso: "2026-12-10T04:30:00Z",
      endIso: "2026-12-10T06:30:00Z",
      date: "2026-12-10",
      time: "10:00",
      durationMin: 120,
    };

    store.setSearchWindow(win);
    expect(store.getState().searchWindow).toEqual(win);
    expect(local.dump()).toEqual({});
    expect(JSON.stringify(session.dump())).not.toContain("2026-12-10");
    expect(JSON.stringify(session.dump())).not.toContain("searchWindow");

    store.clearSearchWindow();
    expect(store.getState().searchWindow).toBeNull();
  });

  it("clears searchWindow when clearAuth runs", () => {
    const store = createStore();
    store.setSearchWindow({ startUtc: "2026-12-10T04:30:00Z", endUtc: "2026-12-10T06:30:00Z" });
    expect(store.getState().searchWindow).not.toBeNull();
    store.clearAuth();
    expect(store.getState().searchWindow).toBeNull();
  });
});
