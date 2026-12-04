import { RawHtml } from "./escape.js";

export function qs(selector, root = document) {
  return root.querySelector(selector);
}

export function qsa(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

export function setSafeHtml(container, content) {
  if (!container) return;
  if (content instanceof RawHtml) {
    container.innerHTML = content.value;
  } else {
    container.textContent = content == null ? "" : String(content);
  }
}

export function clearEl(el) {
  if (el) {
    el.replaceChildren();
  }
}

export function on(target, eventName, handler, options) {
  target.addEventListener(eventName, handler, options);
  return () => target.removeEventListener(eventName, handler, options);
}

export function debounce(fn, delayMs = 200) {
  let timer = null;
  return (...args) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, delayMs);
  };
}
