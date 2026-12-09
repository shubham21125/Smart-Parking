import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatLocalDateTime } from "../utils/time.js";
import { formatRs } from "../utils/money.js";
import {
  formatCardCvv,
  formatCardExpiry,
  formatCardNumber,
  stripCardNumber,
  validateCardPerField,
  validateUpiError,
} from "../utils/validators.js";
import { gateExit } from "../api/gate.js";
import { fetchReceiptPdfBlob, payBooking } from "../api/payments.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStepper } from "../ui/stepper.js";
import { renderTabs, bindTabs } from "../ui/tabs.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderAlertHead } from "../ui/alert.js";
import { mountQrScanner } from "../ui/qrScanner.js";
import { iconSvg } from "../ui/icons.js";
import { animateStepperProgress, animateStepPanelIn } from "../animations/bookSlot.js";
import {
  animateCheckmarkDraw,
  animateFeeBreakdownIn,
  animatePaymentMethodSwap,
  animateReceiptButtonPulse,
} from "../animations/exitPayment.js";

const STEP_LABELS = ["Scan Exit QR", "Fee Breakdown", "Payment", "Receipt & Exit"];

let mounted = false;
let scannerCtrl = null;
let activeCtrl = null;
let ctxRef = null;
const createdBlobUrls = new Set();

function stepPct(step) {
  return Math.round(((Math.max(1, Math.min(4, step)) - 1) / 3) * 100);
}

function extractTariffDisplay(lines = []) {
  const arr = Array.isArray(lines) ? lines : [];
  let firstRate = null;
  let addlRate = null;
  let capAmt = null;
  let isGraceOnly = false;
  let isLotBike = false;

  for (const rawLine of arr) {
    const line = String(rawLine || "");
    if (/Grace period/i.test(line)) isGraceOnly = true;
    const mFirst = line.match(/First hour(?:\s*\([^)]+\))?:\s*Rs\s+(\d+(?:\.\d+)?)/i);
    if (mFirst) firstRate = Number(mFirst[1]);
    const mAddl = line.match(/Additional\s+\d+\s+started hour\(s\)\s+@\s*Rs\s+(\d+(?:\.\d+)?)/i);
    if (mAddl) addlRate = Number(mAddl[1]);
    const mCap = line.match(/24h block\(s\)\s+@\s*Rs\s+(\d+(?:\.\d+)?)/i);
    if (mCap) capAmt = Number(mCap[1]);
    if (/Bike discount\s*\(0\.5x/i.test(line)) isLotBike = true;
  }

  if (firstRate != null && addlRate != null && firstRate === addlRate) {
    return `${formatRs(firstRate)}/h (Marketplace rate)`;
  }
  if (firstRate != null && addlRate != null) {
    return `Lot tariff (${formatRs(firstRate)} 1st hr, ${formatRs(addlRate)}/h addl${isLotBike ? ", Bike 0.5x" : ""})`;
  }
  if (firstRate != null) {
    return `${formatRs(firstRate)}/h${isLotBike ? " (Bike 0.5x)" : ""}`;
  }
  if (capAmt != null) {
    return `Daily cap ${formatRs(capAmt)}/24h`;
  }
  if (isGraceOnly) {
    return "Grace period (Rs 0)";
  }
  return "Calculated by server tariff";
}

function revokeAllBlobs() {
  createdBlobUrls.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore revoke failures
    }
  });
  createdBlobUrls.clear();
}

function friendlyExitError(err) {
  const status = err?.status || 0;
  const detail = err?.detail || "Exit check failed.";
  if (status === 401) {
    return { title: "Invalid or Expired QR Code", detail };
  }
  if (status === 403) {
    return { title: "Vehicle or QR Mismatch", detail };
  }
  if (status === 404) {
    return { title: "Booking Not Found", detail };
  }
  if (status === 409) {
    return { title: "Booking Is Not Active", detail };
  }
  if (status === 400 || status === 422) {
    return { title: "Validation Error", detail };
  }
  return { title: "Exit Verification Error", detail };
}

function destroyScanner() {
  if (scannerCtrl) {
    scannerCtrl.destroy();
    scannerCtrl = null;
  }
}

export function stopActivity() {
  destroyScanner();
  if (activeCtrl) {
    activeCtrl.abort();
    activeCtrl = null;
  }
}

export function unmount() {
  mounted = false;
  stopActivity();
  revokeAllBlobs();
  ctxRef = null;
}

export function mount(container, ctx) {
  mounted = true;
  ctxRef = ctx;

  // Ephemeral state (sensitive card values are never persisted to storage or logs)
  const state = {
    step: 1,
    prevStep: 1,
    qrToken: "",
    scanAlert: null, // { title, detail }
    scannerLocked: false,
    exitData: null, // GateExitOut
    payMethod: "MOCK_UPI",
    upiId: "",
    payAlert: null,
    payFieldErrors: {},
    submittingPay: false,
    paymentData: null, // PaymentOut when paid
    downloadingPdf: false,
    shouldFocusHeading: false,
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-exit-shell">
      ${renderPageHeader({
        title: "Exit & Payment",
        subtitle: "Scan your parking pass at exit to inspect fees, complete demo checkout, and download your PDF receipt.",
        icon: "card",
      })}

      <section class="sp-card" id="exit-wizard-card" data-animate-section></section>
    </div>`
  );

  const wizardCardEl = container.querySelector("#exit-wizard-card");

  const transitionToStep = (nextStep, { focusHeading = true } = {}) => {
    state.prevStep = state.step;
    state.step = nextStep;
    state.shouldFocusHeading = focusHeading;
    renderCurrentStep();
  };

  const resetToScan = () => {
    revokeAllBlobs();
    destroyScanner();
    if (activeCtrl) {
      activeCtrl.abort();
      activeCtrl = null;
    }
    state.step = 1;
    state.prevStep = 4;
    state.qrToken = "";
    state.scanAlert = null;
    state.scannerLocked = false;
    state.exitData = null;
    state.upiId = "";
    state.payAlert = null;
    state.payFieldErrors = {};
    state.submittingPay = false;
    state.paymentData = null;
    state.downloadingPdf = false;
    state.shouldFocusHeading = true;
    renderCurrentStep();
  };

  const renderStep1 = () => html`
    <div class="sp-exit-grid">
      <div class="sp-exit-col">
        <div class="sp-book-step-head">
          <h2 tabindex="-1" data-exit-heading>Step 1: Scan Exit QR Pass</h2>
        </div>
        <p class="u-muted" style="font-size: 0.9rem;">
          Present your active reservation QR via live camera or image upload. Fees are computed by the server in ${DISPLAY_TZ}.
        </p>
        <div id="exit-scanner-mount"></div>
      </div>
      <div class="sp-exit-col">
        <div id="exit-scan-status-area">
          ${state.scanAlert
            ? html`<div class="sp-alert sp-alert--error" role="alert" id="exit-scan-error-alert">
                ${renderAlertHead("error", state.scanAlert.title)}
                <div class="sp-alert__detail">${state.scanAlert.detail}</div>
                <div style="margin-top: 12px;">
                  <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="exit-retry-scan-btn">
                    ${iconSvg("refresh", { size: 15 })}
                    <span>Scan next QR</span>
                  </button>
                </div>
              </div>`
            : html`<div class="sp-card sp-surface-2" style="box-shadow: none; background: var(--surface-2);">
                <div class="sp-card__body u-stack">
                  <div style="font-weight: 700;">How Exit Billing Works</div>
                  <p class="u-muted" style="font-size: 0.88rem; line-height: 1.5;">
                    1. Scan an <strong class="u-mono">ACTIVE</strong> booking pass.<br />
                    2. Exits within the grace window incur <strong>Rs 0</strong> and skip payment automatically.<br />
                    3. Paid exits show itemized API lines before mock UPI / Card settlement and PDF receipt download.
                  </p>
                  ${state.scannerLocked
                    ? html`<div class="u-mono" style="font-size: 0.82rem; color: var(--brand);">Verifying QR token with backend...</div>`
                    : ""}
                </div>
              </div>`}
        </div>
      </div>
    </div>
  `;

  const renderStep2 = () => {
    const ex = state.exitData;
    if (!ex) return "";
    const bd = ex.breakdown || {};
    const lines = Array.isArray(bd.lines) ? bd.lines : [];

    return html`
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-exit-heading>Step 2: Parking Fee Breakdown</h2>
        ${renderStatusChip(ex.vehicle_type)}
      </div>

      <div class="sp-summary-list" style="margin-bottom: 16px;">
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Booking / Slot</span>
          <span class="sp-summary-item__value u-mono">#${ex.booking_id} · Slot ${ex.slot_label}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Vehicle Plate</span>
          <span class="sp-summary-item__value u-mono">${ex.vehicle_number}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Entry Time</span>
          <span class="sp-summary-item__value u-mono">${formatLocalDateTime(ex.entry_time, DISPLAY_TZ, true)}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Exit Evaluated At</span>
          <span class="sp-summary-item__value u-mono">${formatLocalDateTime(ex.exit_time, DISPLAY_TZ, true)}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Booked End</span>
          <span class="sp-summary-item__value u-mono">${formatLocalDateTime(ex.booked_end, DISPLAY_TZ, true)}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Stay Duration</span>
          <span class="sp-summary-item__value u-mono">${bd.duration_minutes} minutes</span>
        </div>
        <div class="sp-summary-item sp-book-full">
          <span class="sp-summary-item__label">Applied Tariff Rate</span>
          <span class="sp-summary-item__value u-mono" id="exit-rate-summary">${extractTariffDisplay(lines)}</span>
        </div>
      </div>

      <div class="sp-fee-card">
        <div>
          <div style="font-weight: 700; margin-bottom: 8px;">Itemized Server Breakdown</div>
          <ul class="sp-fee-list" id="exit-fee-lines">
            ${lines.map((line) => html`<li class="sp-fee-list__item">${line}</li>`)}
          </ul>
        </div>

        <div class="sp-fee-totals">
          <div class="sp-summary-item" style="padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-ctrl);">
            <span class="sp-summary-item__label">Base Fee</span>
            <span class="sp-summary-item__value u-mono" id="exit-base-fee">${formatRs(bd.base_fee)}</span>
          </div>
          <div class="sp-summary-item" style="padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-ctrl);">
            <span class="sp-summary-item__label">Overstay Fee</span>
            <span class="sp-summary-item__value u-mono" id="exit-overstay-fee">${formatRs(bd.overstay_fee)}</span>
          </div>
        </div>

        <div class="sp-fee-card__total-row">
          <span class="sp-fee-card__total-label">Total Payable</span>
          <span class="sp-fee-card__total-amount" id="exit-total-amount">${formatRs(bd.total)}</span>
        </div>
      </div>

      <div class="sp-exit-actions">
        <button type="button" class="sp-btn" id="exit-scan-another-btn">
          ${iconSvg("refresh", { size: 15 })}
          <span>Scan another</span>
        </button>
        <button type="button" class="sp-btn sp-btn--primary" id="exit-to-payment-btn">
          ${iconSvg("card", { size: 16 })}
          <span>Proceed to Payment (${formatRs(bd.total)})</span>
        </button>
      </div>
    `;
  };

  const renderPaymentMethodBody = () => {
    const fe = state.payFieldErrors || {};
    if (state.payMethod === "MOCK_UPI") {
      return html`
        <div class="sp-field">
          <label class="sp-field__label" for="exit-upi-input">UPI ID</label>
          <input
            type="text"
            class="sp-input ${fe.upi ? "sp-input--error" : ""}"
            id="exit-upi-input"
            name="upi_id"
            autocomplete="off"
            spellcheck="false"
            placeholder="driver@upi"
            value="${state.upiId}"
            aria-describedby="${fe.upi ? "exit-upi-error" : "exit-upi-hint"}"
          />
          <span class="sp-field__hint" id="exit-upi-hint">Format: name@bank (e.g. driver.01@okaxis).</span>
          ${fe.upi ? html`<span class="sp-field__error" id="exit-upi-error" role="alert">${fe.upi}</span>` : ""}
        </div>
      `;
    }

    return html`
      <div class="sp-field">
        <label class="sp-field__label" for="exit-card-number">Card Number (16 digits)</label>
        <input
          type="text"
          class="sp-input u-mono ${fe.cardNumber ? "sp-input--error" : ""}"
          id="exit-card-number"
          inputmode="numeric"
          autocomplete="off"
          maxlength="19"
          placeholder="4111 2222 3333 4444"
          aria-describedby="${fe.cardNumber ? "exit-card-number-error" : "exit-card-hint"}"
        />
        <span class="sp-field__hint" id="exit-card-hint">Demo input only — never saved to browser storage or logs.</span>
        ${fe.cardNumber
          ? html`<span class="sp-field__error" id="exit-card-number-error" role="alert">${fe.cardNumber}</span>`
          : ""}
      </div>

      <div class="sp-pay-card-row">
        <div class="sp-field">
          <label class="sp-field__label" for="exit-card-expiry">Expiry (MM/YY)</label>
          <input
            type="text"
            class="sp-input u-mono ${fe.cardExpiry ? "sp-input--error" : ""}"
            id="exit-card-expiry"
            inputmode="numeric"
            autocomplete="off"
            maxlength="5"
            placeholder="12/28"
            aria-describedby="${fe.cardExpiry ? "exit-card-expiry-error" : ""}"
          />
          ${fe.cardExpiry
            ? html`<span class="sp-field__error" id="exit-card-expiry-error" role="alert">${fe.cardExpiry}</span>`
            : ""}
        </div>

        <div class="sp-field">
          <label class="sp-field__label" for="exit-card-cvv">CVV (3–4 digits)</label>
          <input
            type="password"
            class="sp-input u-mono ${fe.cardCvv ? "sp-input--error" : ""}"
            id="exit-card-cvv"
            inputmode="numeric"
            autocomplete="off"
            maxlength="4"
            placeholder="123"
            aria-describedby="${fe.cardCvv ? "exit-card-cvv-error" : ""}"
          />
          ${fe.cardCvv
            ? html`<span class="sp-field__error" id="exit-card-cvv-error" role="alert">${fe.cardCvv}</span>`
            : ""}
        </div>
      </div>
    `;
  };

  const renderStep3 = () => {
    const ex = state.exitData;
    if (!ex) return "";
    const bd = ex.breakdown || {};

    return html`
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-exit-heading>Step 3: Settlement</h2>
        <span class="sp-demo-badge">
          ${iconSvg("shield", { size: 14 })}
          <span>Demo payment, no real charge</span>
        </span>
      </div>

      <div class="sp-pay-due-bar" style="margin-bottom: 16px;">
        <div>
          <span class="u-muted" style="font-size: 0.82rem;">Booking </span>
          <strong class="u-mono">#${ex.booking_id}</strong>
          <span class="u-muted" style="font-size: 0.82rem;"> · Slot </span>
          <strong class="u-mono">${ex.slot_label}</strong>
          <span class="u-muted" style="font-size: 0.82rem;"> · </span>
          <strong class="u-mono">${ex.vehicle_number}</strong>
        </div>
        <div class="u-mono" style="font-size: 1.08rem; font-weight: 700; color: var(--brand);">
          Total: ${formatRs(bd.total)}
        </div>
      </div>

      ${state.payAlert
        ? html`<div class="sp-alert sp-alert--error" role="alert" id="exit-pay-alert" style="margin-bottom: 16px;">
            ${renderAlertHead("error", state.payAlert.title)}
            <div class="sp-alert__detail">${state.payAlert.detail}</div>
          </div>`
        : ""}

      <form id="exit-pay-form" novalidate>
        ${renderTabs({
          id: "exit-pay-method-tabs",
          activeId: state.payMethod,
          tabs: [
            { id: "MOCK_UPI", label: "UPI (Mock)" },
            { id: "MOCK_CARD", label: "Card (Mock)" },
          ],
        })}

        <div class="sp-pay-panel" id="exit-pay-method-panel">
          ${renderPaymentMethodBody()}
        </div>

        <div class="sp-exit-actions" style="margin-top: 20px;">
          <button type="button" class="sp-btn" id="exit-back-breakdown-btn" ${state.submittingPay ? "disabled" : ""}>
            ${iconSvg("chevronLeft", { size: 15 })}
            <span>Back to Breakdown</span>
          </button>
          <button
            type="submit"
            class="sp-btn sp-btn--primary"
            id="exit-pay-submit-btn"
            ${state.submittingPay ? "disabled" : ""}
          >
            ${iconSvg(state.payMethod === "MOCK_UPI" ? "upi" : "card", { size: 16 })}
            <span>${state.submittingPay ? "Processing..." : `Pay ${formatRs(bd.total)}`}</span>
          </button>
        </div>
      </form>
    `;
  };

  const renderStep4 = () => {
    const ex = state.exitData;
    const pay = state.paymentData;
    if (!ex) return "";
    const isZeroFee = Boolean(ex.completed && !ex.payment_required && !pay);
    const receiptUrl = pay?.receipt_url || ex.receipt_url || `/bookings/${ex.booking_id}/receipt.pdf`;
    const totalShown = pay ? pay.amount : ex.breakdown?.total ?? 0;

    return html`
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-exit-heading>Step 4: Exit Completed & Receipt</h2>
        ${renderStatusChip("COMPLETED")}
      </div>

      <div class="sp-success-banner" role="status">
        <svg class="sp-success-banner__check" id="exit-success-check" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle data-check-stroke cx="12" cy="12" r="10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          <path data-check-stroke d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <div>
          <div class="sp-success-banner__title">
            ${isZeroFee ? "Exit Granted · Zero-Fee Grace Period" : `Payment Successful · ${formatRs(totalShown)}`}
          </div>
          <div class="sp-success-banner__sub">
            Booking <strong class="u-mono">#${ex.booking_id}</strong> (${ex.slot_label} · <span class="u-mono">${ex.vehicle_number}</span>) is now marked <strong class="u-mono">COMPLETED</strong>.
          </div>
        </div>
      </div>

      ${isZeroFee
        ? html`<div class="sp-zero-fee-card" id="exit-zero-fee-card" style="margin-bottom: 16px;">
            <div class="sp-zero-fee-card__title">No charge, within the grace period</div>
            <div class="sp-zero-fee-card__sub">
              Payment was skipped because the total parking charge is Rs 0 (${ex.breakdown?.duration_minutes ?? 0} min stay). You can still download your official PDF receipt below.
            </div>
          </div>`
        : ""}

      <div class="sp-summary-list" style="margin-bottom: 16px;">
        ${pay
          ? html`<div class="sp-summary-item">
              <span class="sp-summary-item__label">Payment Reference</span>
              <span class="sp-summary-item__value u-mono" id="exit-payment-ref">PAY-${pay.payment_id}</span>
            </div>`
          : ""}
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Amount</span>
          <span class="sp-summary-item__value u-mono">${formatRs(totalShown)}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Payment Method</span>
          <span class="sp-summary-item__value u-mono">${pay ? pay.method : "WAIVED (GRACE PERIOD)"}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">${pay ? "Paid At" : "Exit Completed At"}</span>
          <span class="sp-summary-item__value u-mono">${formatLocalDateTime(pay ? pay.paid_at : ex.exit_time, DISPLAY_TZ, true)}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Fee Split</span>
          <span class="sp-summary-item__value u-mono">
            Base ${formatRs(pay ? pay.base_fee : ex.breakdown?.base_fee)} · Overstay ${formatRs(pay ? pay.overstay_fee : ex.breakdown?.overstay_fee)}
          </span>
        </div>
        ${pay && Number(pay.commission_pct_snapshot || 0) > 0
          ? html`<div class="sp-summary-item sp-book-full">
              <span class="sp-summary-item__label">Marketplace Split</span>
              <span class="sp-summary-item__value u-mono">
                Platform Fee (${pay.commission_pct_snapshot}%): ${formatRs(pay.platform_fee)} · Owner Earning: ${formatRs(pay.owner_earning)}
              </span>
            </div>`
          : ""}
      </div>

      <div class="sp-exit-actions">
        <button type="button" class="sp-btn" id="exit-scan-another-btn">
          ${iconSvg("refresh", { size: 15 })}
          <span>Scan another</span>
        </button>
        <button
          type="button"
          class="sp-btn sp-btn--primary"
          id="exit-download-pdf-btn"
          data-receipt-url="${receiptUrl}"
          data-booking-id="${ex.booking_id}"
          ${state.downloadingPdf ? "disabled" : ""}
        >
          ${iconSvg("download", { size: 16 })}
          <span>${state.downloadingPdf ? "Preparing PDF..." : "Download Receipt (PDF)"}</span>
        </button>
      </div>
    `;
  };

  const handleExitQrDecoded = async (qrToken) => {
    if (!mounted) return;
    state.scannerLocked = true;
    state.scanAlert = null;

    if (activeCtrl) activeCtrl.abort();
    activeCtrl = new AbortController();
    const ctrl = activeCtrl;

    try {
      const res = await gateExit(qrToken, ctrl.signal);
      if (!mounted || ctrl.signal.aborted) return;

      state.qrToken = qrToken;
      state.exitData = res;
      state.scannerLocked = false;

      // Stop webcam while showing fee breakdown / payment / receipt
      destroyScanner();

      if (res.completed && !res.payment_required) {
        ctxRef.store.pushToast({
          title: "No Charge · Exit Completed",
          message: `Booking #${res.booking_id} completed within the grace period.`,
          tone: "success",
        });
        transitionToStep(4);
      } else {
        ctxRef.store.pushToast({
          title: `Exit Fee Computed · ${formatRs(res.breakdown?.total)}`,
          message: `Booking #${res.booking_id} (${res.slot_label}) ready for settlement.`,
          tone: "info",
        });
        transitionToStep(2);
      }
    } catch (err) {
      if (err?.name === "AbortError" || !mounted) return;
      state.scannerLocked = false;
      state.scanAlert = friendlyExitError(err);
      ctxRef.store.pushToast({
        title: state.scanAlert.title,
        message: state.scanAlert.detail,
        tone: "error",
      });
      renderCurrentStep({ skipScannerRemount: true });
    } finally {
      if (activeCtrl === ctrl) {
        activeCtrl = null;
      }
    }
  };

  const bindStep1Events = ({ skipScannerRemount = false } = {}) => {
    const scannerMount = wizardCardEl.querySelector("#exit-scanner-mount");
    if (scannerMount && (!scannerCtrl || !skipScannerRemount)) {
      if (!scannerCtrl) {
        scannerCtrl = mountQrScanner(scannerMount, {
          id: "exit-scanner",
          initialTab: "camera",
          autoStart: true,
          onDecode: handleExitQrDecoded,
        });
      }
    }

    wizardCardEl.querySelector("#exit-retry-scan-btn")?.addEventListener("click", () => {
      state.scanAlert = null;
      renderStep1StatusOnly();
      scannerCtrl?.unlock();
    });
  };

  const renderStep1StatusOnly = () => {
    const area = wizardCardEl.querySelector("#exit-scan-status-area");
    if (!area) return;
    if (!state.scanAlert) {
      setSafeHtml(
        area,
        html`<div class="sp-card sp-surface-2" style="box-shadow: none; background: var(--surface-2);">
          <div class="sp-card__body u-stack">
            <div style="font-weight: 700;">Ready for Next Exit QR</div>
            <p class="u-muted" style="font-size: 0.88rem;">
              Present an <strong class="u-mono">ACTIVE</strong> booking QR pass on camera or upload its PNG/JPG.
            </p>
          </div>
        </div>`
      );
      return;
    }
    setSafeHtml(
      area,
      html`<div class="sp-alert sp-alert--error" role="alert" id="exit-scan-error-alert">
        ${renderAlertHead("error", state.scanAlert.title)}
        <div class="sp-alert__detail">${state.scanAlert.detail}</div>
        <div style="margin-top: 12px;">
          <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="exit-retry-scan-btn">
            ${iconSvg("refresh", { size: 15 })}
            <span>Scan next QR</span>
          </button>
        </div>
      </div>`
    );
    area.querySelector("#exit-retry-scan-btn")?.addEventListener("click", () => {
      state.scanAlert = null;
      renderStep1StatusOnly();
      scannerCtrl?.unlock();
    });
  };

  const clearFieldErrorUi = (fieldKey, inputEl, errId) => {
    if (state.payFieldErrors?.[fieldKey]) {
      delete state.payFieldErrors[fieldKey];
      inputEl?.classList.remove("sp-input--error");
      wizardCardEl.querySelector(`#${errId}`)?.remove();
    }
  };

  const bindCardMaskingInputs = (rootEl) => {
    const upiInput = rootEl.querySelector("#exit-upi-input");
    const cardInput = rootEl.querySelector("#exit-card-number");
    const expiryInput = rootEl.querySelector("#exit-card-expiry");
    const cvvInput = rootEl.querySelector("#exit-card-cvv");

    if (upiInput) {
      upiInput.addEventListener("input", () => {
        clearFieldErrorUi("upi", upiInput, "exit-upi-error");
      });
    }

    if (cardInput) {
      cardInput.addEventListener("input", () => {
        clearFieldErrorUi("cardNumber", cardInput, "exit-card-number-error");
        const prevPos = cardInput.selectionStart ?? cardInput.value.length;
        const digitsBefore = cardInput.value.slice(0, prevPos).replace(/\D/g, "").length;
        const formatted = formatCardNumber(cardInput.value);
        cardInput.value = formatted;

        // Place caret after the same number of typed digits
        let seenDigits = 0;
        let nextPos = formatted.length;
        for (let i = 0; i < formatted.length; i += 1) {
          if (/\d/.test(formatted[i])) seenDigits += 1;
          if (seenDigits >= digitsBefore) {
            nextPos = i + (digitsBefore > 0 ? 1 : 0);
            break;
          }
        }
        try {
          cardInput.setSelectionRange(nextPos, nextPos);
        } catch {
          // ignore on unsupported inputs
        }
      });
    }

    if (expiryInput) {
      expiryInput.addEventListener("input", () => {
        clearFieldErrorUi("cardExpiry", expiryInput, "exit-card-expiry-error");
        expiryInput.value = formatCardExpiry(expiryInput.value);
      });
    }

    if (cvvInput) {
      cvvInput.addEventListener("input", () => {
        clearFieldErrorUi("cardCvv", cvvInput, "exit-card-cvv-error");
        cvvInput.value = formatCardCvv(cvvInput.value);
      });
    }
  };

  const bindStep3Events = () => {
    const tabsEl = wizardCardEl.querySelector('[data-tabs-id="exit-pay-method-tabs"]');
    const methodPanelEl = wizardCardEl.querySelector("#exit-pay-method-panel");
    const submitBtn = wizardCardEl.querySelector("#exit-pay-submit-btn");

    const syncSubmitBtnLabel = () => {
      const iconWrap = submitBtn?.querySelector("svg");
      const span = submitBtn?.querySelector("span");
      if (span) {
        span.textContent = state.submittingPay
          ? "Processing..."
          : `Pay ${formatRs(state.exitData?.breakdown?.total)}`;
      }
      if (iconWrap) {
        // Keep clean icon semantics consistent on switch
        setSafeHtml(
          submitBtn,
          html`${iconSvg(state.payMethod === "MOCK_UPI" ? "upi" : "card", { size: 16 })}
            <span>${state.submittingPay ? "Processing..." : `Pay ${formatRs(state.exitData?.breakdown?.total)}`}</span>`
        );
      }
    };

    bindTabs(tabsEl, (nextMethod) => {
      if (nextMethod === state.payMethod) return;
      const dir = nextMethod === "MOCK_CARD" ? 1 : -1;
      state.payMethod = nextMethod;
      state.payFieldErrors = {};
      state.payAlert = null;
      // Clear any previous card input values from DOM on switch
      wizardCardEl.querySelectorAll("#exit-card-number, #exit-card-expiry, #exit-card-cvv").forEach((el) => {
        el.value = "";
      });
      setSafeHtml(methodPanelEl, renderPaymentMethodBody());
      animatePaymentMethodSwap(methodPanelEl, dir, ctxRef?.gsapCtx);
      bindCardMaskingInputs(methodPanelEl);
      wizardCardEl.querySelector("#exit-pay-alert")?.remove();
      syncSubmitBtnLabel();
    });

    bindCardMaskingInputs(methodPanelEl);

    wizardCardEl.querySelector("#exit-back-breakdown-btn")?.addEventListener("click", () => {
      state.payFieldErrors = {};
      state.payAlert = null;
      wizardCardEl.querySelectorAll("#exit-card-number, #exit-card-expiry, #exit-card-cvv").forEach((el) => {
        el.value = "";
      });
      transitionToStep(2);
    });

    wizardCardEl.querySelector("#exit-pay-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.submittingPay || !state.exitData) return;

      const paySubmitEl = wizardCardEl.querySelector("#exit-pay-submit-btn");
      const lockPayButtonsSync = () => {
        if (paySubmitEl) paySubmitEl.disabled = true;
        const backBtnEl = wizardCardEl.querySelector("#exit-back-breakdown-btn");
        if (backBtnEl) backBtnEl.disabled = true;
      };

      state.payAlert = null;

      if (state.payMethod === "MOCK_UPI") {
        const upiEl = wizardCardEl.querySelector("#exit-upi-input");
        const upiVal = (upiEl?.value || "").trim();
        state.upiId = upiVal;
        const upiErr = validateUpiError(upiVal);
        if (upiErr) {
          state.payFieldErrors = { upi: upiErr };
          setSafeHtml(methodPanelEl, renderPaymentMethodBody());
          bindCardMaskingInputs(methodPanelEl);
          wizardCardEl.querySelector("#exit-upi-input")?.focus();
          return;
        }
        state.payFieldErrors = {};

        state.submittingPay = true;
        lockPayButtonsSync();
        renderCurrentStep();
        if (activeCtrl) activeCtrl.abort();
        activeCtrl = new AbortController();
        const ctrl = activeCtrl;

        try {
          const payRes = await payBooking(
            {
              booking_id: state.exitData.booking_id,
              method: "MOCK_UPI",
              qr_token: state.qrToken,
              upi_id: upiVal,
            },
            ctrl.signal
          );
          if (!mounted || ctrl.signal.aborted) return;
          state.submittingPay = false;
          state.paymentData = payRes;
          ctxRef.store.pushToast({
            title: "Payment Confirmed",
            message: `${formatRs(payRes.amount)} settled via ${payRes.method}.`,
            tone: "success",
          });
          transitionToStep(4);
        } catch (err) {
          if (err?.name === "AbortError" || !mounted) return;
          state.submittingPay = false;
          state.payAlert = {
            title: err?.status ? `Payment Failed (HTTP ${err.status})` : "Payment Error",
            detail: err?.detail || "Could not process payment.",
          };
          ctxRef.store.pushToast({
            title: "Payment Rejected",
            message: state.payAlert.detail,
            tone: "error",
          });
          renderCurrentStep();
        } finally {
          if (activeCtrl === ctrl) activeCtrl = null;
        }
        return;
      }

      // MOCK_CARD path — read ephemally from DOM, validate strictly before request, wipe immediately!
      const numEl = wizardCardEl.querySelector("#exit-card-number");
      const expEl = wizardCardEl.querySelector("#exit-card-expiry");
      const cvvEl = wizardCardEl.querySelector("#exit-card-cvv");

      let cardNumVal = numEl?.value || "";
      let cardExpVal = expEl?.value || "";
      let cardCvvVal = cvvEl?.value || "";

      const errors = validateCardPerField({
        cardNumber: cardNumVal,
        cardExpiry: cardExpVal,
        cardCvv: cardCvvVal,
      });

      if (Object.keys(errors).length > 0) {
        // Clear ephemals when showing errors? Wait: keep masked errors visible cleanly, NEVER persist to storage/logs!
        const preservedNum = cardNumVal;
        const preservedExp = cardExpVal;
        const preservedCvv = cardCvvVal;
        state.payFieldErrors = errors;
        setSafeHtml(methodPanelEl, renderPaymentMethodBody());
        bindCardMaskingInputs(methodPanelEl);

        // Restore in DOM only so user can fix their typo, without ever saving in state/storage
        const n2 = wizardCardEl.querySelector("#exit-card-number");
        const e2 = wizardCardEl.querySelector("#exit-card-expiry");
        const c2 = wizardCardEl.querySelector("#exit-card-cvv");
        if (n2) n2.value = preservedNum;
        if (e2) e2.value = preservedExp;
        if (c2) c2.value = preservedCvv;

        if (errors.cardNumber) n2?.focus();
        else if (errors.cardExpiry) e2?.focus();
        else if (errors.cardCvv) c2?.focus();
        return;
      }

      const rawDigits = stripCardNumber(cardNumVal);
      const cleanExpiry = cardExpVal.trim();
      const cleanCvv = cardCvvVal.trim();

      // Wipe DOM & temporary variables immediately before submitting
      cardNumVal = "";
      cardExpVal = "";
      cardCvvVal = "";
      if (numEl) numEl.value = "";
      if (expEl) expEl.value = "";
      if (cvvEl) cvvEl.value = "";

      state.payFieldErrors = {};
      state.submittingPay = true;
      lockPayButtonsSync();
      renderCurrentStep();

      if (activeCtrl) activeCtrl.abort();
      activeCtrl = new AbortController();
      const ctrl = activeCtrl;

      try {
        const payRes = await payBooking(
          {
            booking_id: state.exitData.booking_id,
            method: "MOCK_CARD",
            qr_token: state.qrToken,
            card_number: rawDigits,
            card_expiry: cleanExpiry,
            card_cvv: cleanCvv,
          },
          ctrl.signal
        );
        if (!mounted || ctrl.signal.aborted) return;
        state.submittingPay = false;
        state.paymentData = payRes;
        ctxRef.store.pushToast({
          title: "Card Payment Confirmed",
          message: `${formatRs(payRes.amount)} settled via ${payRes.method}.`,
          tone: "success",
        });
        transitionToStep(4);
      } catch (err) {
        if (err?.name === "AbortError" || !mounted) return;
        state.submittingPay = false;
        state.payAlert = {
          title: err?.status ? `Payment Failed (HTTP ${err.status})` : "Payment Error",
          detail: err?.detail || "Could not process payment.",
        };
        ctxRef.store.pushToast({
          title: "Payment Rejected",
          message: state.payAlert.detail,
          tone: "error",
        });
        renderCurrentStep();
      } finally {
        if (activeCtrl === ctrl) activeCtrl = null;
      }
    });
  };

  const bindStep4Events = () => {
    wizardCardEl.querySelector("#exit-scan-another-btn")?.addEventListener("click", resetToScan);

    const dlBtn = wizardCardEl.querySelector("#exit-download-pdf-btn");
    dlBtn?.addEventListener("click", async () => {
      if (state.downloadingPdf) return;
      const receiptUrl = dlBtn.getAttribute("data-receipt-url");
      const bookingId = dlBtn.getAttribute("data-booking-id");
      if (!receiptUrl) return;

      state.downloadingPdf = true;
      dlBtn.disabled = true;
      const labelSpan = dlBtn.querySelector("span:last-child");
      if (labelSpan) labelSpan.textContent = "Preparing PDF...";

      try {
        const { blob } = await fetchReceiptPdfBlob(receiptUrl, ctxRef.signal);
        if (!mounted || ctxRef.signal.aborted) return;

        revokeAllBlobs();
        const blobUrl = URL.createObjectURL(blob);
        createdBlobUrls.add(blobUrl);

        const a = document.createElement("a");
        a.href = blobUrl;
        a.download = `receipt-booking-${bookingId}.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();

        ctxRef.store.pushToast({
          title: "Receipt Downloaded",
          message: `Saved receipt-booking-${bookingId}.pdf.`,
          tone: "success",
        });
      } catch (err) {
        if (err?.name === "AbortError" || !mounted) return;
        ctxRef.store.pushToast({
          title: "PDF Download Failed",
          message: err?.detail || "Could not download receipt PDF.",
          tone: "error",
        });
      } finally {
        state.downloadingPdf = false;
        if (mounted && dlBtn.isConnected) {
          dlBtn.disabled = false;
          if (labelSpan) labelSpan.textContent = "Download Receipt (PDF)";
        }
      }
    });
  };

  const renderCurrentStep = ({ skipScannerRemount = false } = {}) => {
    if (!mounted || !wizardCardEl) return;

    if (skipScannerRemount && state.step === 1 && wizardCardEl.querySelector("#exit-scanner-mount")) {
      renderStep1StatusOnly();
      return;
    }

    const fromPct = stepPct(state.prevStep);
    const toPct = stepPct(state.step);

    let bodyHtml = "";
    if (state.step === 1) bodyHtml = renderStep1();
    else if (state.step === 2) bodyHtml = renderStep2();
    else if (state.step === 3) bodyHtml = renderStep3();
    else bodyHtml = renderStep4();

    setSafeHtml(
      wizardCardEl,
      html`<div class="sp-card__body">
        <div id="exit-stepper-wrap">
          ${renderStepper({
            steps: STEP_LABELS,
            current: state.step,
            fillPct: fromPct,
          })}
        </div>
        <div id="exit-step-panel">${bodyHtml}</div>
      </div>`
    );

    const fillEl = wizardCardEl.querySelector(".sp-stepper__fill");
    const panelEl = wizardCardEl.querySelector("#exit-step-panel");
    const dir = state.step >= state.prevStep ? 1 : -1;
    animateStepperProgress(fillEl, toPct, ctxRef?.gsapCtx);
    if (state.step !== state.prevStep) {
      animateStepPanelIn(panelEl, dir, ctxRef?.gsapCtx);
      state.prevStep = state.step;
    }

    if (state.step === 1) {
      bindStep1Events({ skipScannerRemount: false });
    } else if (state.step === 2) {
      const feeListEl = wizardCardEl.querySelector("#exit-fee-lines");
      const totalEl = wizardCardEl.querySelector("#exit-total-amount");
      animateFeeBreakdownIn(feeListEl, totalEl, state.exitData?.breakdown?.total, ctxRef?.gsapCtx);
      wizardCardEl.querySelector("#exit-scan-another-btn")?.addEventListener("click", resetToScan);
      wizardCardEl.querySelector("#exit-to-payment-btn")?.addEventListener("click", () => {
        transitionToStep(3);
      });
    } else if (state.step === 3) {
      bindStep3Events();
    } else {
      const checkSvg = wizardCardEl.querySelector("#exit-success-check");
      const dlBtn = wizardCardEl.querySelector("#exit-download-pdf-btn");
      animateCheckmarkDraw(checkSvg, ctxRef?.gsapCtx);
      animateReceiptButtonPulse(dlBtn, ctxRef?.gsapCtx);
      bindStep4Events();
    }

    if (state.shouldFocusHeading) {
      state.shouldFocusHeading = false;
      wizardCardEl.querySelector("[data-exit-heading]")?.focus();
    }
  };

  renderCurrentStep();

  ctx.signal.addEventListener(
    "abort",
    () => {
      stopActivity();
      revokeAllBlobs();
    },
    { once: true }
  );
}
