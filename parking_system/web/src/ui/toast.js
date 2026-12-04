import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { iconSvg } from "./icons.js";
import { animateToastIn, animateToastOut } from "../animations/toast.js";

export function mountToastRegion(regionEl, store) {
  const rendered = new Map();

  const dismiss = async (id) => {
    const entry = rendered.get(id);
    if (!entry || entry.closing) return;
    entry.closing = true;
    clearTimeout(entry.timer);
    await animateToastOut(entry.el);
    entry.el.remove();
    rendered.delete(id);
    store.dismissToast(id);
  };

  const sync = (state) => {
    const activeIds = new Set(state.toasts.map((t) => t.id));

    for (const [id] of rendered.entries()) {
      if (!activeIds.has(id)) {
        dismiss(id);
      }
    }

    for (const toast of state.toasts) {
      if (rendered.has(toast.id)) continue;
      const el = document.createElement("div");
      el.className = `sp-toast sp-toast--${toast.tone || "info"}`;
      el.setAttribute("role", toast.tone === "error" ? "alert" : "status");
      setSafeHtml(
        el,
        html`<div class="sp-toast__body">
            ${toast.title ? html`<div class="sp-toast__title">${toast.title}</div>` : ""}
            <div class="sp-toast__msg">${toast.message}</div>
          </div>
          <button type="button" class="sp-toast__close" aria-label="Dismiss notification">
            ${iconSvg("close", { size: 16 })}
          </button>
          <div class="sp-toast__progress" aria-hidden="true"></div>`
      );

      el.querySelector(".sp-toast__close").addEventListener("click", () => dismiss(toast.id));
      regionEl.appendChild(el);

      const progressEl = el.querySelector(".sp-toast__progress");
      animateToastIn(el, progressEl, toast.durationMs);

      const timer = setTimeout(() => dismiss(toast.id), toast.durationMs);
      rendered.set(toast.id, { el, timer, closing: false });
    }
  };

  sync(store.getState());
  return store.subscribe(sync);
}
