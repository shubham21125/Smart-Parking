import { gsap, isReducedMotion } from "./setup.js";
import { formatRs } from "../utils/money.js";

export function formatKpiValueString(val, { money = false, suffix = "", decimals = 0 } = {}) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "—";
  if (money) return formatRs(Math.round(num));
  const fixed = decimals > 0 ? Number(num.toFixed(decimals)) : Math.round(num);
  return `${fixed}${suffix}`;
}

export function animateAdminKpis(kpiContainerEl, ctx) {
  if (!kpiContainerEl) return;
  const cards = Array.from(kpiContainerEl.querySelectorAll(".sp-kpi"));
  const reduced = isReducedMotion();

  const applyFinalValues = () => {
    cards.forEach((card) => {
      const valEl = card.querySelector("[data-kpi-value]");
      if (!valEl || valEl.dataset.kpiTarget == null) return;
      valEl.textContent = formatKpiValueString(valEl.dataset.kpiTarget, {
        money: valEl.dataset.kpiMoney === "true",
        suffix: valEl.dataset.kpiSuffix || "",
        decimals: Number(valEl.dataset.kpiDecimals || "0"),
      });
    });
  };

  if (reduced) {
    gsap.set(cards, { opacity: 1, y: 0 });
    applyFinalValues();
    return;
  }

  const run = () => {
    gsap.fromTo(
      cards,
      { opacity: 0, y: 12 },
      {
        opacity: 1,
        y: 0,
        duration: 0.34,
        stagger: 0.025,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );

    cards.forEach((card) => {
      const valEl = card.querySelector("[data-kpi-value]");
      if (!valEl || valEl.dataset.kpiTarget == null) return;
      const target = Number(valEl.dataset.kpiTarget);
      if (!Number.isFinite(target)) return;
      const money = valEl.dataset.kpiMoney === "true";
      const suffix = valEl.dataset.kpiSuffix || "";
      const decimals = Number(valEl.dataset.kpiDecimals || "0");

      const state = { v: 0 };
      gsap.to(state, {
        v: target,
        duration: 0.45,
        ease: "power2.out",
        onUpdate: () => {
          valEl.textContent = formatKpiValueString(state.v, { money, suffix, decimals });
        },
        onComplete: () => {
          valEl.textContent = formatKpiValueString(target, { money, suffix, decimals });
        },
      });
    });
  };

  if (ctx) ctx.add(run);
  else run();
}

export function animateTableFirstRows(tableMountEl, ctx, maxRows = 16) {
  if (!tableMountEl || isReducedMotion()) return;
  const rows = Array.from(tableMountEl.querySelectorAll("tbody tr")).slice(0, maxRows);
  if (rows.length === 0) return;

  const run = () => {
    gsap.fromTo(
      rows,
      { opacity: 0, y: 6 },
      {
        opacity: 1,
        y: 0,
        duration: 0.24,
        stagger: 0.015,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateMaintenanceCardSettle(cardEl, ctx) {
  if (!cardEl || isReducedMotion()) return;
  const run = () => {
    gsap.fromTo(
      cardEl,
      { scale: 0.97 },
      { scale: 1, duration: 0.26, ease: "back.out(2)", clearProps: "transform" }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
