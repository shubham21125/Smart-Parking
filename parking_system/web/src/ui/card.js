import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

export function renderCard({
  title = "",
  subtitle = "",
  icon = "",
  body = "",
  actions = "",
  raised = false,
  animateSection = true,
} = {}) {
  const cls = raised ? "sp-card sp-card--raised" : "sp-card";
  return html`<section class="${cls}" ${animateSection ? "data-animate-section" : ""}>
    ${title || actions
      ? html`<header class="sp-card__header">
          <div>
            ${title
              ? html`<div class="sp-card__title-wrap">
                  ${icon ? html`<span class="sp-card__icon">${iconSvg(icon, { size: 18 })}</span>` : ""}
                  <h2 class="sp-card__title">${title}</h2>
                </div>`
              : ""}
            ${subtitle ? html`<p class="sp-card__subtitle">${subtitle}</p>` : ""}
          </div>
          ${actions ? html`<div class="u-cluster">${actions}</div>` : ""}
        </header>`
      : ""}
    <div class="sp-card__body">${body}</div>
  </section>`;
}
