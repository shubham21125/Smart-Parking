import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { iconSvg } from "./icons.js";

const STATUS_CLASS = {
  VACANT: "sp-slot--vacant",
  OCCUPIED: "sp-slot--occupied",
  RESERVED: "sp-slot--reserved",
  MAINTENANCE: "sp-slot--maintenance",
};

const ALL_STATUS_CLASSES = Object.values(STATUS_CLASS);

function statusGlyphHtml(st) {
  if (st === "VACANT") {
    return html`<span class="sp-slot__icon">${iconSvg("check", { size: 15 })}</span>`;
  }
  if (st === "OCCUPIED") {
    return html`<span class="sp-slot__icon">${iconSvg("car", { size: 16 })}</span>`;
  }
  if (st === "RESERVED") {
    return html`<span class="sp-slot__icon">${iconSvg("clock", { size: 15 })}</span>`;
  }
  if (st === "MAINTENANCE") {
    return html`<span class="sp-slot__icon">${iconSvg("wrench", { size: 15 })}</span>`;
  }
  return "";
}

export function renderSlotCard({
  id,
  label,
  status = "MAINTENANCE",
  sublabel = "",
  interactive = false,
  selected = false,
  disabled = false,
} = {}) {
  const st = String(status || "MAINTENANCE").toUpperCase();
  const stateClass = STATUS_CLASS[st] || "sp-slot--maintenance";
  const classes = [
    "sp-slot",
    stateClass,
    interactive ? "sp-slot--interactive" : "",
    selected ? "sp-slot--selected" : "",
    disabled ? "sp-slot--disabled" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const tag = interactive ? "button" : "div";
  const disabledAttr = interactive && disabled ? " disabled" : "";
  const extra = interactive
    ? raw(
        ` type="button"${disabledAttr} data-slot-id="${Number(id)}" data-flip-id="slot-${Number(id)}" aria-pressed="${selected ? "true" : "false"}"`
      )
    : raw(` data-slot-id="${Number(id)}" data-flip-id="slot-${Number(id)}"`);

  return html`<${raw(tag)} class="${classes}" data-slot-status="${st}"${extra}>
    <span class="sp-slot__glow" data-slot-glow aria-hidden="true"></span>
    <span class="sp-slot__ring" data-slot-ring aria-hidden="true"></span>
    <span class="sp-slot__glyph-slot" data-slot-glyph>${statusGlyphHtml(st)}</span>
    <span class="sp-slot__label">${label}</span>
    <span class="sp-slot__status" data-slot-status-text>${st}</span>
    <span class="sp-slot__sub" data-slot-sub>${sublabel}</span>
  </${raw(tag)}>`;
}

export function updateSlotCardInPlace(cardEl, { status, sublabel = "" }) {
  if (!cardEl) return;
  const st = String(status || "MAINTENANCE").toUpperCase();
  const nextClass = STATUS_CLASS[st] || "sp-slot--maintenance";

  ALL_STATUS_CLASSES.forEach((cls) => cardEl.classList.remove(cls));
  cardEl.classList.add(nextClass);
  cardEl.dataset.slotStatus = st;

  const glyphEl = cardEl.querySelector("[data-slot-glyph]");
  if (glyphEl) {
    setSafeHtml(glyphEl, statusGlyphHtml(st));
  }
  const statusEl = cardEl.querySelector("[data-slot-status-text]");
  if (statusEl) {
    statusEl.textContent = st;
  }
  const subEl = cardEl.querySelector("[data-slot-sub]");
  if (subEl) {
    subEl.textContent = sublabel;
  }
}
