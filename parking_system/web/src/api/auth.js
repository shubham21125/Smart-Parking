import { apiFetch } from "./client.js";

export function registerUser({ name, email, password }, signal) {
  return apiFetch("/auth/register", {
    method: "POST",
    body: { name, email, password },
    signal,
  });
}

export function loginUser({ email, password }, signal) {
  return apiFetch("/auth/login", {
    method: "POST",
    body: { email, password },
    signal,
  });
}

export function getMe(signal) {
  return apiFetch("/auth/me", { signal });
}
