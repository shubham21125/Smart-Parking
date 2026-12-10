import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

/**
 * Status badge classes and Lucide icon mapping (Emerald Slate):
 * - VACANT / COMPLETED / GRANTED / PAID / APPROVED -> green check ("vacant"/"approved")
 * - OCCUPIED -> red car; DENIED / REJECTED / FAILED -> red x
 * - RESERVED / PENDING -> amber clock
 * - ONLINE -> teal wifi; ACTIVE / INFO / BOTH -> teal shield/info; NEGOTIABLE -> teal tag
 * - OFFLINE -> slate wifi-off; PAUSED -> slate pause; MAINTENANCE -> slate wrench with hazard stripes
 * - CANCELLED / EXPIRED / UNAVAILABLE -> slate clock/x/ban
 */
const KNOWN_STATUSES = new Set([
  "vacant",
  "occupied",
  "reserved",
  "maintenance",
  "online",
  "offline",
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
  "open",
  "accepted",
  "withdrawn",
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
  accepted: "check",
  online: "online",
  offline: "offline",
  occupied: "car",
  car: "car",
  bike: "bike",
  both: "car",
  reserved: "clock",
  pending: "clock",
  open: "clock",
  expired: "timerOff",
  withdrawn: "undo",
  unavailable: "ban",
  paused: "pause",
  maintenance: "wrench",
  denied: "x",
  failed: "x",
  cancelled: "x",
  rejected: "x",
  negotiable: "tag",
};

export function renderStatusChip(status) {
  const text = String(status || "INFO").trim().toUpperCase();
  const suffix = text.toLowerCase();
  const mod = KNOWN_STATUSES.has(suffix) ? suffix : "info";
  const iconName = CHIP_ICON[suffix] || "info";
  return html`<span class="sp-chip sp-chip--${mod}">
    <span class="sp-chip__icon">${iconSvg(iconName, { size: 16 })}</span>
    <span>${text}</span>
  </span>`;
}
