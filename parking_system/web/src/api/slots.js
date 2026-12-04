import { apiFetch } from "./client.js";

export function getSlots(signal) {
  return apiFetch("/slots", { signal });
}
