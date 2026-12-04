import { describe, expect, it, vi } from "vitest";
import {
  classifyGeolocationError,
  formatAccuracyText,
  formatDistance,
  formatWalkApprox,
  isLowAccuracy,
  projectToRadarOffsetsKm,
  sanitizeLocationPayload,
  unprojectRadarOffsetKm,
  walkMinutesFromDistanceM,
} from "../src/utils/location.js";
import { createStore } from "../src/store.js";

describe("location formatting, radar projection math, and ephemeral storage", () => {
  it("formats accuracy in whole meters and detects low laptop accuracy > 1000 m", () => {
    expect(formatAccuracyText(30)).toBe("Accuracy about 30 m");
    expect(formatAccuracyText(2999.6)).toBe("Accuracy about 3000 m");
    expect(formatAccuracyText(0)).toBe("");
    expect(formatAccuracyText(null)).toBe("");

    expect(isLowAccuracy(30)).toBe(false);
    expect(isLowAccuracy(1000)).toBe(false);
    expect(isLowAccuracy(1001)).toBe(true);
  });

  it("formats distance in m / km and walking time at 80 m/min rounded up", () => {
    expect(formatDistance(0)).toBe("0 m");
    expect(formatDistance(450)).toBe("450 m");
    expect(formatDistance(999)).toBe("999 m");
    expect(formatDistance(1000)).toBe("1.0 km");
    expect(formatDistance(3420)).toBe("3.4 km");

    expect(walkMinutesFromDistanceM(0)).toBe(0);
    expect(walkMinutesFromDistanceM(1)).toBe(1);
    expect(walkMinutesFromDistanceM(80)).toBe(1);
    expect(walkMinutesFromDistanceM(81)).toBe(2);
    expect(walkMinutesFromDistanceM(450)).toBe(6);

    expect(formatWalkApprox(0)).toBe("< 1 min walk (approx)");
    expect(formatWalkApprox(6)).toBe("~6 min walk (approx)");
  });

  it("round-trips radar offset projection accurately around origin", () => {
    const origin = { lat: 12.9716, lng: 77.5946 };
    const target = { lat: 12.988, lng: 77.621 };
    const offset = projectToRadarOffsetsKm(origin, target);

    expect(offset.dxKm).toBeGreaterThan(2.5);
    expect(offset.dyKm).toBeGreaterThan(1.5);
    expect(offset.distKm).toBeCloseTo(Math.hypot(offset.dxKm, offset.dyKm), 6);

    const inverted = unprojectRadarOffsetKm(origin, offset.dxKm, offset.dyKm);
    expect(inverted.lat).toBeCloseTo(target.lat, 5);
    expect(inverted.lng).toBeCloseTo(target.lng, 5);
  });

  it("classifies geolocation error codes with friendly guidance", () => {
    expect(classifyGeolocationError({ code: 1 }).reason).toBe("denied");
    expect(classifyGeolocationError({ code: 2 }).reason).toBe("unavailable");
    expect(classifyGeolocationError({ code: 3 }).reason).toBe("timeout");
    expect(sanitizeLocationPayload({ lat: 999, lng: 77 })).toBeNull();
  });

  it("persists ephemeral location strictly in sessionStorage and clears on clearLocation and logout", () => {
    const sessionMem = new Map();
    const localMem = new Map();
    const makeStorage = (m) => ({
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    });

    vi.stubGlobal("window", {
      sessionStorage: makeStorage(sessionMem),
      localStorage: makeStorage(localMem),
    });

    try {
      const store = createStore();
      store.setAuth({ token: "jwt-1", user: { email: "a@b.com", role: "USER" } });
      store.setLocation({ lat: 12.34567, lng: 77.65432, label: "Test pin", source: "pin" });

      expect(sessionMem.has("sp_ephemeral_location")).toBe(true);
      expect(localMem.has("sp_ephemeral_location")).toBe(false);
      expect(store.getState().location.lat).toBe(12.34567);

      store.clearLocation();
      expect(store.getState().location).toBeNull();
      expect(sessionMem.has("sp_ephemeral_location")).toBe(false);

      store.setLocation({ lat: 12.34567, lng: 77.65432, label: "Pin 2", source: "pin" });
      expect(sessionMem.has("sp_ephemeral_location")).toBe(true);
      store.clearAuth();
      expect(store.getState().location).toBeNull();
      expect(sessionMem.has("sp_ephemeral_location")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
