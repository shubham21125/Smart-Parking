import { html } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

/**
 * Semantic tone metadata shared by inline alerts and floating toasts.
 * Pairs a mandatory visible prefix word with a shape-distinct icon so state
 * remains unambiguous in grayscale.
 */
export const ALERT_TONE_META = Object.freeze({
  success: Object.freeze({ prefix: "Success:", icon: "check" }),
  info: Object.freeze({ prefix: "Info:", icon: "info" }),
  warning: Object.freeze({ prefix: "Warning:", icon: "alert" }),
  error: Object.freeze({ prefix: "Error:", icon: "x" }),
});

/**
 * Resolve normalized alert/toast tone metadata.
 * @param {string} [tone]
 * @returns {{ prefix: string, icon: string }}
 */
export function getAlertToneMeta(tone) {
  const key = String(tone || "info").toLowerCase();
  return ALERT_TONE_META[key] || ALERT_TONE_META.info;
}

/**
 * Render an accessible alert header row with icon, mandatory visible prefix word,
 * and optional alert title.
 * @param {string} [tone]
 * @param {string | ReturnType<typeof html>} [title]
 * @returns {ReturnType<typeof html>}
 */
export function renderAlertHead(tone, title = "") {
  const meta = getAlertToneMeta(tone);
  return html`<div class="sp-alert__head">
    <span class="sp-alert__icon" aria-hidden="true">${iconSvg(meta.icon, { size: 16 })}</span>
    <span class="sp-alert__prefix">${meta.prefix}</span>
    ${title ? html`<span class="sp-alert__title">${title}</span>` : ""}
  </div>`;
}
