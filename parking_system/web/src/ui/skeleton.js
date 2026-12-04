import { html, raw } from "../utils/escape.js";

export function renderSkeleton({ variant = "card", height = 96, label = "Loading content" } = {}) {
  const cls = variant === "line" ? "sp-skeleton sp-skeleton--line" : "sp-skeleton sp-skeleton--card";
  const styleAttr = height ? raw(` style="height:${Number(height)}px"`) : "";
  return html`<div class="${cls}"${styleAttr} role="status" aria-label="${label}"></div>`;
}
