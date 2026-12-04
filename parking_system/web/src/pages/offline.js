import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { renderButton } from "../ui/button.js";

export function mount(container, ctx) {
  setSafeHtml(
    container,
    html`<section class="sp-status-page sp-card" data-animate-section>
      <div class="sp-status-page__code">OFFLINE</div>
      <h1>Backend Unreachable</h1>
      <p class="u-muted" style="margin-top: 8px;">
        Unable to reach the FastAPI service. Confirm uvicorn is running and retry.
      </p>
      <div class="u-cluster" style="justify-content: center; margin-top: 20px;">
        ${renderButton({ label: "Retry Home", variant: "primary", icon: "refresh", id: "retry-home-btn" })}
      </div>
    </section>`
  );

  container.querySelector("#retry-home-btn")?.addEventListener("click", () => {
    ctx.router.navigate("/home");
  });
}

export function unmount() {}
