import { TOAST_DURATION_MS } from "./config.js";
import { sanitizeLocationPayload } from "./utils/location.js";

const AUTH_TOKEN_KEY = "sp_auth_token";
const AUTH_USER_KEY = "sp_auth_user";
const SIDEBAR_COLLAPSED_KEY = "sp_sidebar_collapsed";
const LOCATION_STORAGE_KEY = "sp_ephemeral_location";

function safeStorageGet(storage, key) {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorageSet(storage, key, val) {
  try {
    if (!storage) return;
    if (val == null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, val);
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function readInitialAuth() {
  if (typeof window === "undefined") {
    return { token: null, user: null };
  }
  const token = safeStorageGet(window.sessionStorage, AUTH_TOKEN_KEY);
  const userRaw = safeStorageGet(window.sessionStorage, AUTH_USER_KEY);
  if (!token || !userRaw) {
    return { token: null, user: null };
  }
  try {
    const user = JSON.parse(userRaw);
    if (user && typeof user === "object" && user.email) {
      return { token, user };
    }
  } catch {
    // Corrupt session payload
  }
  return { token: null, user: null };
}

function readInitialSidebarCollapsed() {
  if (typeof window === "undefined") return false;
  return safeStorageGet(window.localStorage, SIDEBAR_COLLAPSED_KEY) === "1";
}

function readInitialLocation() {
  if (typeof window === "undefined") return null;
  const raw = safeStorageGet(window.sessionStorage, LOCATION_STORAGE_KEY);
  if (!raw) return null;
  try {
    return sanitizeLocationPayload(JSON.parse(raw));
  } catch {
    return null;
  }
}

let toastSeq = 0;

export function createStore() {
  let state = {
    auth: readInitialAuth(),
    location: readInitialLocation(),
    backend: {
      status: "checking",
      lastCheckedAt: null,
    },
    toasts: [],
    searchWindow: null,
    publicConfig: null,
    pendingOfferIntent: null,
    offersAnnouncement: "",
    ui: {
      sidebarCollapsed: readInitialSidebarCollapsed(),
      mobileNavOpen: false,
    },
    offersBadge: {
      unseenEvents: 0,
      awaitingAction: 0,
    },
  };

  const listeners = new Set();

  const notify = () => {
    for (const fn of listeners) {
      fn(state);
    }
  };

  return {
    getState() {
      return state;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    setAuth({ token, user }) {
      state = {
        ...state,
        auth: {
          token: token || null,
          user: user || null,
        },
      };
      if (typeof window !== "undefined") {
        safeStorageSet(window.sessionStorage, AUTH_TOKEN_KEY, state.auth.token);
        safeStorageSet(
          window.sessionStorage,
          AUTH_USER_KEY,
          state.auth.user ? JSON.stringify(state.auth.user) : null
        );
      }
      notify();
    },

    clearAuth() {
      state = {
        ...state,
        auth: { token: null, user: null },
        location: null,
        searchWindow: null,
        pendingOfferIntent: null,
        offersAnnouncement: "",
        offersBadge: {
          unseenEvents: 0,
          awaitingAction: 0,
        },
      };
      if (typeof window !== "undefined") {
        safeStorageSet(window.sessionStorage, AUTH_TOKEN_KEY, null);
        safeStorageSet(window.sessionStorage, AUTH_USER_KEY, null);
        safeStorageSet(window.sessionStorage, LOCATION_STORAGE_KEY, null);
      }
      notify();
    },

    setSearchWindow(win) {
      if (!win || typeof win !== "object") return null;
      const next = {
        mode: win.mode === "window" ? "window" : "now",
        date: typeof win.date === "string" ? win.date : "",
        time: typeof win.time === "string" ? win.time : "",
        durationMin: Number.isFinite(Number(win.durationMin)) ? Number(win.durationMin) : 120,
        startIso: typeof win.startIso === "string" ? win.startIso : "",
        endIso: typeof win.endIso === "string" ? win.endIso : "",
        vehicleType: win.vehicleType === "BIKE" ? "BIKE" : "CAR",
      };
      state = {
        ...state,
        searchWindow: next,
      };
      notify();
      return next;
    },

    clearSearchWindow() {
      if (state.searchWindow === null) return;
      state = {
        ...state,
        searchWindow: null,
      };
      notify();
    },

    setLocation(loc) {
      const cleaned = sanitizeLocationPayload(loc);
      if (!cleaned) return null;
      state = {
        ...state,
        location: cleaned,
      };
      if (typeof window !== "undefined") {
        safeStorageSet(window.sessionStorage, LOCATION_STORAGE_KEY, JSON.stringify(cleaned));
      }
      notify();
      return cleaned;
    },

    clearLocation() {
      const had = state.location !== null;
      state = {
        ...state,
        location: null,
      };
      if (typeof window !== "undefined") {
        safeStorageSet(window.sessionStorage, LOCATION_STORAGE_KEY, null);
      }
      if (had) notify();
    },

    setBackendStatus(status) {
      if (state.backend.status === status && status !== "online") return;
      state = {
        ...state,
        backend: {
          status,
          lastCheckedAt: new Date().toISOString(),
        },
      };
      notify();
    },

    pushToast({ title = "", message = "", tone = "info", durationMs } = {}) {
      toastSeq += 1;
      const resolvedDuration =
        typeof durationMs === "number"
          ? durationMs
          : TOAST_DURATION_MS[tone] ?? TOAST_DURATION_MS.info;
      const item = {
        id: `toast-${toastSeq}`,
        title,
        message,
        tone,
        durationMs: resolvedDuration,
      };
      state = {
        ...state,
        toasts: [...state.toasts.slice(-2), item],
      };
      notify();
      return item.id;
    },

    dismissToast(id) {
      const next = state.toasts.filter((t) => t.id !== id);
      if (next.length === state.toasts.length) return;
      state = {
        ...state,
        toasts: next,
      };
      notify();
    },

    toggleSidebarCollapsed() {
      const next = !state.ui.sidebarCollapsed;
      state = {
        ...state,
        ui: { ...state.ui, sidebarCollapsed: next },
      };
      if (typeof window !== "undefined") {
        safeStorageSet(window.localStorage, SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
      }
      notify();
    },

    setMobileNavOpen(open) {
      const next = Boolean(open);
      if (state.ui.mobileNavOpen === next) return;
      state = {
        ...state,
        ui: { ...state.ui, mobileNavOpen: next },
      };
      notify();
    },

    setOffersBadge({ unseenEvents, awaitingAction } = {}) {
      const prev = state.offersBadge;
      const nextUnseen = Number.isFinite(Number(unseenEvents)) ? Math.max(0, Number(unseenEvents)) : prev.unseenEvents;
      const nextAwait = Number.isFinite(Number(awaitingAction))
        ? Math.max(0, Number(awaitingAction))
        : prev.awaitingAction;
      if (nextUnseen === prev.unseenEvents && nextAwait === prev.awaitingAction) return;
      state = {
        ...state,
        offersBadge: {
          unseenEvents: nextUnseen,
          awaitingAction: nextAwait,
        },
      };
      notify();
    },

    setPublicConfig(cfg) {
      if (!cfg || typeof cfg !== "object") return;
      state = {
        ...state,
        publicConfig: cfg,
      };
      notify();
    },

    setPendingOfferIntent(intent) {
      state = {
        ...state,
        pendingOfferIntent: intent && typeof intent === "object" ? { ...intent } : null,
      };
      notify();
    },

    clearPendingOfferIntent() {
      if (state.pendingOfferIntent === null) return;
      state = {
        ...state,
        pendingOfferIntent: null,
      };
      notify();
    },

    setOffersAnnouncement(text) {
      const next = String(text || "").trim();
      if (state.offersAnnouncement === next) return;
      state = {
        ...state,
        offersAnnouncement: next,
      };
      notify();
    },
  };
}

export const store = createStore();
