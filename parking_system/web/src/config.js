export const BRAND_NAME = "SmartPark";
export const BRAND_TAGLINE = "SMART PARKING PLATFORM";
export const DISPLAY_TZ = "Asia/Kolkata";
export const API_BASE = "";
export const POLL_INTERVAL_MS = 2000;
export const HEALTH_POLL_MS = 15000;

export const TOAST_DURATION_MS = {
  info: 4200,
  success: 3000,
  warning: 5500,
  error: 8000,
};

export function getBrandLogoSvg(size = 36) {
  const s = Number(size) || 36;
  return `<svg class="sp-brand-logo" xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 40 40" fill="none" aria-hidden="true">
    <rect class="sp-brand-logo__tile" x="2" y="2" width="36" height="36" rx="10" />
    <path class="sp-brand-logo__glyph" d="M15 29V11h7.2c3.9 0 6.8 2.4 6.8 6.1 0 3.7-2.9 6.1-6.8 6.1H19.4V29H15zm4.4-9.6h2.5c1.7 0 2.7-.9 2.7-2.3s-1-2.3-2.7-2.3h-2.5v4.6z" />
  </svg>`;
}
