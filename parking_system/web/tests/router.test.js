import { describe, expect, it } from "vitest";
import {
  ROUTES,
  buildHash,
  matchRoute,
  parseHash,
  resolveGuard,
  sanitizeNextRoute,
} from "../src/router.js";

describe("router parsing and guard resolution", () => {
  it("parses empty, root, and route hashes with query params", () => {
    expect(parseHash("")).toEqual({ path: "/home", query: {} });
    expect(parseHash("#")).toEqual({ path: "/home", query: {} });
    expect(parseHash("#/")).toEqual({ path: "/home", query: {} });
    expect(parseHash("#/live/")).toEqual({ path: "/live", query: {} });
    expect(parseHash("#/login?next=%2Fbook&tab=register")).toEqual({
      path: "/login",
      query: { next: "/book", tab: "register" },
    });
  });

  it("builds hashes cleanly", () => {
    expect(buildHash("/home")).toBe("#/home");
    expect(buildHash("/login", { next: "/book", empty: "" })).toBe("#/login?next=%2Fbook");
    expect(buildHash("/host-edit?id=5")).toBe("#/host-edit?id=5");
  });

  it("matches known routes and preserves Live Slots page title with Managed Lot navLabel", () => {
    expect(matchRoute("/live")?.title).toBe("Live Slots");
    expect(matchRoute("/live")?.navLabel).toBe("Managed Lot (live)");
    expect(matchRoute("/find")?.title).toBe("Find Parking");
    expect(matchRoute("/host")?.requiresAuth).toBe(true);
    expect(matchRoute("/host-edit")?.requiresAuth).toBe(true);
    expect(matchRoute("/admin")?.requiresAdmin).toBe(true);
    expect(matchRoute("/does-not-exist")).toBeNull();
  });

  it("redirects unauthenticated users from protected routes like /book and preserves positive ?id=", () => {
    const bookRoute = ROUTES.find((r) => r.path === "/book");
    expect(resolveGuard(bookRoute, { token: null })).toEqual({
      allowed: false,
      redirect: "#/login?next=%2Fbook",
    });
    expect(resolveGuard(bookRoute, { token: "jwt-token" })).toEqual({ allowed: true });

    const hostEditRoute = ROUTES.find((r) => r.path === "/host-edit");
    expect(resolveGuard(hostEditRoute, { token: null }, { id: "42" })).toEqual({
      allowed: false,
      redirect: "#/login?next=%2Fhost-edit%3Fid%3D42",
    });
  });

  it("sanitizes ?next= to known internal routes, allows only positive-integer ?id=, and rejects open redirects or XSS", () => {
    expect(sanitizeNextRoute("/book")).toBe("/book");
    expect(sanitizeNextRoute("/live/")).toBe("/live");
    expect(sanitizeNextRoute("#/admin")).toBe("/admin");
    expect(sanitizeNextRoute("/host-edit?id=5")).toBe("/host-edit?id=5");
    expect(sanitizeNextRoute("#/spot?id=12")).toBe("/spot?id=12");

    expect(sanitizeNextRoute("")).toBe("/home");
    expect(sanitizeNextRoute(null)).toBe("/home");
    expect(sanitizeNextRoute("/login")).toBe("/home");
    expect(sanitizeNextRoute("/offline")).toBe("/home");
    expect(sanitizeNextRoute("/unknown-route")).toBe("/home");
    expect(sanitizeNextRoute("//evil.example.com")).toBe("/home");
    expect(sanitizeNextRoute("https://evil.example.com/book")).toBe("/home");
    expect(sanitizeNextRoute("javascript:alert(1)")).toBe("/home");
    expect(sanitizeNextRoute("/\\evil.com")).toBe("/home");
    expect(sanitizeNextRoute("/book?injected=1")).toBe("/home");
    expect(sanitizeNextRoute("/host-edit?id=0")).toBe("/home");
    expect(sanitizeNextRoute("/host-edit?id=-3")).toBe("/home");
    expect(sanitizeNextRoute("/host-edit?id=abc")).toBe("/home");
    expect(sanitizeNextRoute("/host-edit?id=5&extra=1")).toBe("/home");
    expect(sanitizeNextRoute("/book\nLocation:https://evil")).toBe("/home");
  });
});
