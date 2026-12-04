import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderEmptyState } from "../ui/emptyState.js";

export function mount(container) {
  setSafeHtml(
    container,
    html`<div class="u-stack">
      ${renderPageHeader({
        title: "Offers & Negotiations",
        subtitle: "Driver price offers, host counter-offers, and backup fallback suggestions (Layer N4).",
        icon: "tag",
      })}
      <section class="sp-card">
        <div class="sp-card__body">
          ${renderEmptyState({
            icon: "tag",
            title: "Negotiations & Offers Launch in N4",
            message:
              "Live offer rounds, countdown timers, and automatic fallback search when negotiations fail arrive in Layer N4.",
            actionHtml: html`<a href="#/host" class="sp-btn sp-btn--primary">Open Host Dashboard</a>`,
          })}
        </div>
      </section>
    </div>`
  );
}
