import { html } from "../utils/escape.js";

export function renderTabs({ id = "tabs", tabs = [], activeId = "" } = {}) {
  const current = activeId || tabs[0]?.id || "";
  return html`<div class="sp-tabs" data-tabs-id="${id}">
    <div class="sp-tabs__list" role="tablist">
      ${tabs.map((tab) => {
        const active = tab.id === current;
        return html`<button
          type="button"
          class="sp-tabs__tab ${active ? "sp-tabs__tab--active" : ""}"
          role="tab"
          aria-selected="${active ? "true" : "false"}"
          tabindex="${active ? "0" : "-1"}"
          data-tab-id="${tab.id}"
        >
          ${tab.label}
        </button>`;
      })}
    </div>
  </div>`;
}

export function bindTabs(root, onSelect) {
  const buttons = Array.from(root.querySelectorAll("[role='tab']"));
  const activate = (btn) => {
    const id = btn.getAttribute("data-tab-id");
    buttons.forEach((b) => {
      const match = b === btn;
      b.classList.toggle("sp-tabs__tab--active", match);
      b.setAttribute("aria-selected", match ? "true" : "false");
      b.setAttribute("tabindex", match ? "0" : "-1");
    });
    if (typeof onSelect === "function") onSelect(id);
  };

  buttons.forEach((btn, idx) => {
    btn.addEventListener("click", () => activate(btn));
    btn.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      const nextIdx =
        e.key === "ArrowRight"
          ? (idx + 1) % buttons.length
          : (idx - 1 + buttons.length) % buttons.length;
      buttons[nextIdx].focus();
      activate(buttons[nextIdx]);
    });
  });
}
