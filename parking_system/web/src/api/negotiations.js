import { apiFetch } from "./client.js";

export function getNegotiationSummary(signal) {
  return apiFetch("/negotiations/summary", { signal });
}

export function listNegotiations({ role, status } = {}, signal) {
  return apiFetch("/negotiations", {
    params: { role, status },
    signal,
  });
}

export function startNegotiation(payload, signal) {
  return apiFetch("/negotiations", {
    method: "POST",
    body: payload,
    signal,
  });
}

export function getNegotiationDetail(id, signal) {
  return apiFetch(`/negotiations/${id}`, { signal });
}

export function actOnNegotiation(id, payload, signal) {
  return apiFetch(`/negotiations/${id}/action`, {
    method: "POST",
    body: payload,
    signal,
  });
}

export function markNegotiationSeen(id, signal) {
  return apiFetch(`/negotiations/${id}/seen`, {
    method: "POST",
    signal,
  });
}
