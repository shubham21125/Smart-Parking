import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

export function renderEmptyState({
  title = "Nothing here yet",
  message = "",
  icon = "clock",
  action = "",
  actionHtml = "",
  locked = false,
} = {}) {
  const cls = locked ? "sp-locked sp-locked--locked" : "sp-empty";
  const cta = action || actionHtml;
  return html`<div class="${cls}" data-animate-section>
    <div class="sp-empty__icon">${iconSvg(locked ? "lock" : icon, { size: 24 })}</div>
    <h2 class="sp-empty__title">${title}</h2>
    ${message ? html`<p class="sp-empty__msg">${message}</p>` : ""}
    ${cta ? html`<div class="u-cluster">${cta}</div>` : ""}
  </div>`;
}
