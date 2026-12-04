import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";

export function mount(container, ctx) {
  setSafeHtml(
    container,
    html`<section class="sp-status-page sp-card" data-animate-section>
      <div class="sp-status-page__code">404</div>
      <h1>Route Not Found</h1>
      <p class="u-muted" style="margin-top: 8px;">
        No page matches <code class="u-mono">${ctx.path}</code>.
      </p>
      <div class="u-cluster" style="justify-content: center; margin-top: 20px;">
        <a href="#/home" class="sp-btn sp-btn--primary">Return Home</a>
      </div>
    </section>`
  );
}

export function unmount() {}
