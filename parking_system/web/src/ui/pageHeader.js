import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

export function renderPageHeader({ title, subtitle = "", icon = "shield", actions = "" } = {}) {
  return html`<header class="sp-page-header" data-animate-section>
    <div class="sp-page-header__left">
      <div class="sp-page-header__icon">${iconSvg(icon, { size: 22 })}</div>
      <div>
        <h1 class="sp-page-header__title">${title}</h1>
        ${subtitle ? html`<p class="sp-page-header__sub">${subtitle}</p>` : ""}
      </div>
    </div>
    ${actions ? html`<div class="sp-page-header__actions">${actions}</div>` : ""}
  </header>`;
}
