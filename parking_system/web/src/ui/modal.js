import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { iconSvg } from "./icons.js";

export function openModal({ title = "", body = "", footer = "", onClose } = {}) {
  const prevFocus = document.activeElement;
  const backdrop = document.createElement("div");
  backdrop.className = "sp-modal-backdrop";

  const dialog = document.createElement("div");
  dialog.className = "sp-modal";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "sp-modal-title");
  dialog.tabIndex = -1;

  setSafeHtml(
    dialog,
    html`<header class="sp-modal__head">
        <h2 class="sp-modal__title" id="sp-modal-title">${title}</h2>
        <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" data-modal-close aria-label="Close modal">
          ${iconSvg("close", { size: 18 })}
        </button>
      </header>
      <div class="sp-modal__body">${body}</div>
      ${footer ? html`<footer class="sp-modal__footer">${footer}</footer>` : ""}`
  );

  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const close = () => {
    document.removeEventListener("keydown", onKeyDown);
    backdrop.remove();
    if (prevFocus && typeof prevFocus.focus === "function") {
      prevFocus.focus();
    }
    if (typeof onClose === "function") onClose();
  };

  const getFocusable = () =>
    Array.from(
      dialog.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "Tab") {
      const focusables = getFocusable();
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !dialog.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  document.addEventListener("keydown", onKeyDown);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  dialog.querySelectorAll("[data-modal-close]").forEach((btn) => {
    btn.addEventListener("click", close);
  });

  const initialFocusables = getFocusable();
  if (initialFocusables.length > 0) {
    initialFocusables[0].focus();
  } else {
    dialog.focus();
  }

  return { element: dialog, close };
}
