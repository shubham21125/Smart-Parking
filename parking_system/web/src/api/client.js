import { API_BASE } from "../config.js";
import { store } from "../store.js";
import { sanitizeNextRoute } from "../router.js";

const NON_SESSION_401_PREFIXES = [
  "/auth/login",
  "/auth/register",
  "/gate/entry",
  "/gate/exit",
  "/payments/pay",
];

export class ApiError extends Error {
  constructor({ status, detail, raw = null }) {
    super(detail || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.raw = raw;
  }
}

export function extractErrorDetail(body, status) {
  if (body && typeof body === "object") {
    const detail = body.detail;
    if (typeof detail === "string" && detail.trim()) {
      return detail;
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0];
      if (first && typeof first === "object" && typeof first.msg === "string") {
        const loc = Array.isArray(first.loc) ? first.loc.slice(1).join(".") : "";
        return loc ? `${loc}: ${first.msg}` : first.msg;
      }
    }
  }
  return `Request failed with HTTP ${status}.`;
}

function buildUrl(path, params) {
  const url = new URL(`${API_BASE}${path}`, window.location.origin);
  if (params) {
    for (const [key, val] of Object.entries(params)) {
      if (val !== undefined && val !== null && val !== "" && val !== "ALL") {
        url.searchParams.set(key, String(val));
      }
    }
  }
  return url.pathname + url.search;
}

function shouldClearSessionOn401(path) {
  return !NON_SESSION_401_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function handle401SessionExpiry(path) {
  if (!shouldClearSessionOn401(path)) return;
  const hadAuth = Boolean(store.getState().auth.token);
  store.clearAuth();
  if (hadAuth) {
    store.pushToast({
      title: "Session expired",
      message: "Please sign in again to continue.",
      tone: "warning",
    });
  }
  const currentHash = window.location.hash || "#/home";
  if (!currentHash.startsWith("#/login")) {
    const rawPath = currentHash.replace(/^#/, "").split("?")[0] || "/home";
    const nextPath = sanitizeNextRoute(rawPath, "/home");
    window.location.hash = `#/login?next=${encodeURIComponent(nextPath)}`;
  }
}

export async function apiFetch(path, { method = "GET", body, params, signal, headers = {} } = {}) {
  const token = store.getState().auth.token;
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  let payload;
  if (body !== undefined) {
    reqHeaders["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(buildUrl(path, params), {
      method,
      headers: reqHeaders,
      body: payload,
      signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    store.setBackendStatus("offline");
    throw new ApiError({
      status: 0,
      detail: "Cannot reach backend API. Ensure FastAPI is running on port 8000.",
      raw: err,
    });
  }

  store.setBackendStatus("online");

  let parsed = null;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    parsed = await res.json().catch(() => null);
  }

  if (res.ok) {
    return parsed;
  }

  if (res.status === 401) {
    handle401SessionExpiry(path);
  }

  throw new ApiError({
    status: res.status,
    detail: extractErrorDetail(parsed, res.status),
    raw: parsed,
  });
}

export async function apiFetchBlob(path, { params, signal, accept } = {}) {
  const token = store.getState().auth.token;
  const reqHeaders = {};
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  if (accept) {
    reqHeaders.Accept = accept;
  }

  let res;
  try {
    res = await fetch(buildUrl(path, params), {
      method: "GET",
      headers: reqHeaders,
      signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    store.setBackendStatus("offline");
    throw new ApiError({
      status: 0,
      detail: "Cannot reach backend API.",
      raw: err,
    });
  }

  store.setBackendStatus("online");

  if (!res.ok) {
    let parsed = null;
    if ((res.headers.get("content-type") || "").includes("application/json")) {
      parsed = await res.json().catch(() => null);
    }
    if (res.status === 401) {
      handle401SessionExpiry(path);
    }
    throw new ApiError({
      status: res.status,
      detail: extractErrorDetail(parsed, res.status),
      raw: parsed,
    });
  }

  const blob = await res.blob();
  const disp = res.headers.get("content-disposition") || "";
  const match = disp.match(/filename="?([^"]+)"?/i);
  return {
    blob,
    filename: match ? match[1] : null,
    contentType: res.headers.get("content-type") || "",
  };
}
