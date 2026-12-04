import { html, raw } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

export function renderButton({
  label,
  variant = "secondary",
  size = "md",
  block = false,
  icon = "",
  type = "button",
  id = "",
  disabled = false,
  magnetic = false,
  dataAttrs = {},
} = {}) {
  const classes = [
    "sp-btn",
    `sp-btn--${variant}`,
    size === "sm" ? "sp-btn--sm" : "",
    block ? "sp-btn--block" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const extra = Object.entries(dataAttrs)
    .map(([k, v]) => `data-${k}="${String(v).replace(/"/g, "&quot;")}"`)
    .join(" ");
  const magAttr = magnetic ? " data-magnetic" : "";
  const idAttr = id ? ` id="${id}"` : "";
  const disAttr = disabled ? " disabled" : "";

  return html`<button type="${type}" class="${classes}"${raw(idAttr)}${raw(disAttr)}${raw(magAttr)} ${raw(extra)}>
    ${icon ? iconSvg(icon, { size: 16 }) : ""}
    <span>${label}</span>
  </button>`;
}
