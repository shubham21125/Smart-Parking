import { html, raw } from "../utils/escape.js";
import { iconSvg } from "./icons.js";

export function renderStepper({ steps = [], current = 1, fillPct = null } = {}) {
  const total = Math.max(1, steps.length);
  const clamped = Math.min(total, Math.max(1, current));
  const computedPct = total === 1 ? 100 : Math.round(((clamped - 1) / (total - 1)) * 100);
  const pct = fillPct !== null ? fillPct : computedPct;

  return html`<div class="sp-stepper" aria-label="Booking progress">
    <div class="sp-stepper__track" aria-hidden="true">
      <div class="sp-stepper__fill" style="${raw(`width: ${pct}%`)}"></div>
    </div>
    <div class="sp-stepper__steps">
      ${steps.map((label, idx) => {
        const stepNum = idx + 1;
        const done = stepNum < clamped;
        const active = stepNum === clamped;
        const mod = done ? "sp-stepper__step--done" : active ? "sp-stepper__step--active" : "";
        return html`<div class="sp-stepper__step ${mod}" aria-current="${active ? "step" : "false"}">
          <span class="sp-stepper__num">
            ${done ? iconSvg("check", { size: 14 }) : stepNum}
          </span>
          <span class="sp-stepper__label">${label}</span>
        </div>`;
      })}
    </div>
  </div>`;
}
