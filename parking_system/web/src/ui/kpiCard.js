import { html, raw } from "../utils/escape.js";

const VALID_TONES = new Set([
  "brand",
  "indigo",
  "vacant",
  "occupied",
  "reserved",
  "maintenance",
  "info",
]);

export function renderKpiCard({ label, value, delta = "", tone = "info", id = "" } = {}) {
  const safeTone = VALID_TONES.has(tone) ? tone : "info";
  const idAttr = id ? raw(` id="${id}"`) : "";
  return html`<article class="sp-kpi sp-kpi--${safeTone}"${idAttr} data-animate-section>
    <div class="sp-kpi__label">${label}</div>
    <div class="sp-kpi__value" data-kpi-value>${value}</div>
    ${delta ? html`<div class="sp-kpi__delta">${delta}</div>` : ""}
  </article>`;
}
