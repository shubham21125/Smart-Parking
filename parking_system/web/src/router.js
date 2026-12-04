import { BRAND_NAME } from "./config.js";
import { createPageContext, animateRouteOut, animateRouteIn } from "./animations/global.js";
import { clearEl } from "./utils/dom.js";

export const ROUTES = [
  {
    path: "/home",
    title: "Home",
    navLabel: "Home",
    icon: "home",
    showInNav: true,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/home.js"),
  },
  {
    path: "/find",
    title: "Find Parking",
    navLabel: "Find Parking",
    mobileLabel: "Find",
    icon: "mapPin",
    showInNav: true,
    showInMobile: true,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/findParking.js"),
  },
  {
    path: "/spot",
    title: "Spot Details",
    navLabel: "Spot Details",
    icon: "mapPin",
    showInNav: false,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/spotDetail.js"),
  },
  {
    path: "/offers",
    title: "Offers & Negotiations",
    navLabel: "Offers",
    mobileLabel: "Offers",
    icon: "tag",
    badgeKey: "offers",
    showInNav: true,
    showInMobile: true,
    requiresAuth: true,
    requiresAdmin: false,
    load: () => import("./pages/offers.js"),
  },
  {
    path: "/book",
    title: "Book Slot",
    navLabel: "Book Slot",
    mobileLabel: "Bookings",
    icon: "calendar",
    showInNav: true,
    showInMobile: true,
    requiresAuth: true,
    requiresAdmin: false,
    load: () => import("./pages/bookSlot.js"),
  },
  {
    path: "/host",
    title: "Host Listings",
    navLabel: "Host",
    mobileLabel: "Host",
    icon: "building",
    showInNav: true,
    showInMobile: true,
    requiresAuth: true,
    requiresAdmin: false,
    load: () => import("./pages/hostListings.js"),
  },
  {
    path: "/host-edit",
    title: "Sell Your Spot",
    navLabel: "Sell Your Spot",
    icon: "sliders",
    showInNav: false,
    showInMobile: false,
    requiresAuth: true,
    requiresAdmin: false,
    load: () => import("./pages/hostEdit.js"),
  },
  {
    path: "/live",
    title: "Live Slots",
    navLabel: "Managed Lot (live)",
    icon: "camera",
    showInNav: true,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/liveSlots.js"),
  },
  {
    path: "/gate",
    title: "Gate Scanner",
    navLabel: "Gate Scanner",
    icon: "qr",
    showInNav: true,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/gateScanner.js"),
  },
  {
    path: "/exit",
    title: "Exit & Payment",
    navLabel: "Exit & Pay",
    icon: "card",
    showInNav: true,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/exitPayment.js"),
  },
  {
    path: "/admin",
    title: "Admin Dashboard",
    navLabel: "Admin",
    icon: "chart",
    showInNav: true,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: true,
    load: () => import("./pages/adminDashboard.js"),
  },
  {
    path: "/login",
    title: "Sign In",
    navLabel: "Sign In",
    icon: "user",
    showInNav: false,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/login.js"),
  },
  {
    path: "/offline",
    title: "Offline",
    navLabel: "Offline",
    icon: "shield",
    showInNav: false,
    showInMobile: false,
    requiresAuth: false,
    requiresAdmin: false,
    load: () => import("./pages/offline.js"),
  },
];

export const NOT_FOUND_ROUTE = {
  path: "/404",
  title: "Page Not Found",
  navLabel: "Not Found",
  icon: "x",
  showInNav: false,
  showInMobile: false,
  requiresAuth: false,
  requiresAdmin: false,
  load: () => import("./pages/notFound.js"),
};

export function parseHash(hashValue = "") {
  const rawHash = String(hashValue || "").replace(/^#/, "");
  const [rawPathPart = "", rawQueryPart = ""] = rawHash.split("?");
  let path = rawPathPart.trim();
  if (!path || path === "/") {
    path = "/home";
  } else {
    if (!path.startsWith("/")) {
      path = `/${path}`;
    }
    if (path.length > 1 && path.endsWith("/")) {
      path = path.slice(0, -1);
    }
  }

  const query = {};
  if (rawQueryPart) {
    const params = new URLSearchParams(rawQueryPart);
    for (const [k, v] of params.entries()) {
      query[k] = v;
    }
  }

  return { path, query };
}

export function buildHash(path, query = {}) {
  const [rawBase, rawInlineQuery = ""] = String(path || "/home").split("?");
  const cleanPath = rawBase.startsWith("/") ? rawBase : `/${rawBase}`;
  const params = new URLSearchParams(rawInlineQuery);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `#${cleanPath}?${qs}` : `#${cleanPath}`;
}

export function matchRoute(path, routes = ROUTES) {
  return routes.find((r) => r.path === path) || null;
}

export const ALLOWED_NEXT_PATHS = new Set(
  ROUTES.filter((r) => r.path !== "/login" && r.path !== "/offline").map((r) => r.path)
);

export function sanitizeNextRoute(rawNext, fallback = "/home") {
  if (typeof rawNext !== "string") return fallback;
  let candidate = rawNext.trim();
  if (!candidate) return fallback;

  // Reject protocol URLs, protocol-relative URLs, backslashes, or control characters
  if (
    /[\s\u0000-\u001f]/.test(candidate) ||
    candidate.includes("://") ||
    candidate.includes("\\") ||
    candidate.startsWith("//")
  ) {
    return fallback;
  }

  if (candidate.startsWith("#")) {
    candidate = candidate.slice(1);
  }
  if (!candidate.startsWith("/") || candidate.startsWith("//")) {
    return fallback;
  }

  const qIdx = candidate.indexOf("?");
  const pathOnly = qIdx >= 0 ? candidate.slice(0, qIdx) : candidate;
  const extraQuery = qIdx >= 0 ? candidate.slice(qIdx + 1) : undefined;
  const normalized = pathOnly.length > 1 && pathOnly.endsWith("/") ? pathOnly.slice(0, -1) : pathOnly;
  if (!ALLOWED_NEXT_PATHS.has(normalized)) {
    return fallback;
  }
  if (extraQuery !== undefined) {
    const params = new URLSearchParams(extraQuery);
    const keys = Array.from(params.keys());
    const idVal = params.get("id");
    if (keys.length === 1 && keys[0] === "id" && /^[1-9]\d*$/.test(idVal || "")) {
      return `${normalized}?id=${idVal}`;
    }
    return fallback;
  }
  return normalized;
}

export function resolveGuard(route, authState, query = {}) {
  if (!route) return { allowed: true };
  if (route.requiresAuth && !authState?.token) {
    const rawId = typeof query?.id === "string" ? query.id.trim() : "";
    const targetNext = /^[1-9]\d*$/.test(rawId) ? `${route.path}?id=${rawId}` : route.path;
    return {
      allowed: false,
      redirect: buildHash("/login", { next: targetNext }),
    };
  }
  return { allowed: true };
}

export function createRouter({ outlet, store, onRouteChange }) {
  let currentModule = null;
  let currentAbort = null;
  let currentGsapCtx = null;
  let navSeq = 0;

  const navigate = (path, query = {}) => {
    const targetHash = path.startsWith("#") ? path : buildHash(path, query);
    if (window.location.hash === targetHash) {
      renderCurrent();
      return;
    }
    window.location.hash = targetHash;
  };

  const cleanupCurrent = async () => {
    const abortCtrl = currentAbort;
    currentAbort = null;
    if (abortCtrl) {
      abortCtrl.abort();
    }
    const mod = currentModule;
    currentModule = null;
    const gsapCtx = currentGsapCtx;
    currentGsapCtx = null;

    if (mod && typeof mod.stopActivity === "function") {
      mod.stopActivity();
    }
    if (outlet.children.length > 0) {
      await animateRouteOut(outlet);
    }
    if (mod && typeof mod.unmount === "function") {
      try {
        mod.unmount();
      } catch (err) {
        console.warn("Route unmount warning:", err);
      }
    }
    if (gsapCtx) {
      gsapCtx.revert();
    }
    clearEl(outlet);
  };

  const renderCurrent = async () => {
    const seq = ++navSeq;
    const { path, query } = parseHash(window.location.hash);
    const matched = matchRoute(path);
    const route = matched || NOT_FOUND_ROUTE;

    const guard = resolveGuard(route, store.getState().auth, query);
    if (!guard.allowed) {
      window.location.replace(guard.redirect);
      return;
    }

    store.setMobileNavOpen(false);
    await cleanupCurrent();
    if (seq !== navSeq) return;

    const pageMod = await route.load();
    if (seq !== navSeq) return;

    currentModule = pageMod;
    currentAbort = new AbortController();
    currentGsapCtx = createPageContext(outlet);

    document.title = `${route.title} · ${BRAND_NAME}`;
    if (typeof onRouteChange === "function") {
      onRouteChange({ route, path, query });
    }

    await pageMod.mount(outlet, {
      route,
      path,
      query,
      store,
      router: { navigate, buildHash },
      signal: currentAbort.signal,
      gsapCtx: currentGsapCtx,
    });

    if (seq === navSeq) {
      animateRouteIn(outlet, currentGsapCtx);
    }
  };

  const onHashChange = () => {
    renderCurrent();
  };

  return {
    start() {
      if (!window.location.hash || window.location.hash === "#") {
        window.location.replace(buildHash("/home"));
      }
      window.addEventListener("hashchange", onHashChange);
      renderCurrent();
    },
    destroy() {
      window.removeEventListener("hashchange", onHashChange);
      cleanupCurrent();
    },
    navigate,
    buildHash,
    getCurrentRoute() {
      const { path, query } = parseHash(window.location.hash);
      return { route: matchRoute(path) || NOT_FOUND_ROUTE, path, query };
    },
  };
}
