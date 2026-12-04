import { apiFetch } from "./client.js";

export function getPublicConfig(signal) {
  return apiFetch("/config/public", { signal });
}
