import { apiFetch } from "./client.js";

export function gateEntry(qrToken, signal) {
  return apiFetch("/gate/entry", {
    method: "POST",
    body: { qr_token: qrToken },
    signal,
  });
}

export function gateExit(qrToken, signal) {
  return apiFetch("/gate/exit", {
    method: "POST",
    body: { qr_token: qrToken },
    signal,
  });
}

export function getGateLogs(limit = 50, signal) {
  return apiFetch("/gate/logs", {
    params: { limit },
    signal,
  });
}
