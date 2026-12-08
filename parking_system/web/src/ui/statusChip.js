import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

const KNOWN_STATUSES = new Set([
  "vacant",
  "occupied",
  "reserved",
  "maintenance",
  "active",
  "completed",
  "cancelled",
  "expired",
  "granted",
  "denied",
  "paid",
  "pending",
  "failed",
  "approved",
  "rejected",
  "paused",
  "unavailable",
  "negotiable",
  "car",
  "bike",
  "both",
  "info",
]);

const CHIP_ICON = {
  vacant: "check",
  completed: "check",
  granted: "check",
  paid: "check",
  active: "check",
  approved: "check",
  occupied: "car",
  car: "car",
  both: "car",
  reserved: "clock",
  pending: "clock",
  expired: "clock",
  unavailable: "clock",
  paused: "pause",
  maintenance: "wrench",
  denied: "x",
  failed: "x",
  cancelled: "x",
  rejected: "x",
  unavailable: "x",
  negotiable: "tag",
};

export function renderStatusChip(status) {
  const text = String(status || "INFO").trim().toUpperCase();
  const suffix = text.toLowerCase();
  const mod = KNOWN_STATUSES.has(suffix) ? suffix : "info";
  const iconName = CHIP_ICON[suffix] || "shield";
  return html`<span class="sp-chip sp-chip--${mod}">
    <span class="sp-chip__icon">${iconSvg(iconName, { size: 12 })}</span>
    <span>${text}</span>
  </span>`;
}
