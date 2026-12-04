import { gsap, isReducedMotion } from "./setup.js";

export function animateStepperProgress(fillEl, pct, ctx) {
  if (!fillEl) return;
  const targetWidth = `${Math.max(0, Math.min(100, Number(pct) || 0))}%`;
  if (isReducedMotion()) {
    gsap.set(fillEl, { width: targetWidth });
    return;
  }
  const run = () => {
    gsap.to(fillEl, {
      width: targetWidth,
      duration: 0.35,
      ease: "power2.out",
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateStepPanelIn(panelEl, direction = 1, ctx) {
  if (!panelEl) return;
  if (isReducedMotion()) {
    gsap.set(panelEl, { opacity: 1, x: 0 });
    return;
  }
  const offset = direction >= 0 ? 22 : -22;
  const run = () => {
    gsap.fromTo(
      panelEl,
      { opacity: 0, x: offset },
      { opacity: 1, x: 0, duration: 0.28, ease: "power2.out", clearProps: "transform,opacity" }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateSlotLift(cardEl, ctx) {
  if (!cardEl || isReducedMotion()) return;
  const run = () => {
    gsap.fromTo(
      cardEl,
      { scale: 0.96, y: 0 },
      { scale: 1, y: -3, duration: 0.3, ease: "back.out(2.2)", clearProps: "transform" }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateCheckmarkDraw(svgEl, ctx) {
  if (!svgEl) return;
  const paths = Array.from(svgEl.querySelectorAll("[data-check-stroke]"));
  if (!paths.length) return;

  if (isReducedMotion()) {
    paths.forEach((p) => {
      const len = typeof p.getTotalLength === "function" ? p.getTotalLength() : 140;
      p.style.strokeDasharray = String(len);
      p.style.strokeDashoffset = "0";
    });
    return;
  }

  const run = () => {
    const tl = gsap.timeline();
    paths.forEach((p, idx) => {
      const len = typeof p.getTotalLength === "function" ? p.getTotalLength() : 140;
      p.style.strokeDasharray = String(len);
      p.style.strokeDashoffset = String(len);
      tl.to(
        p,
        {
          strokeDashoffset: 0,
          duration: idx === 0 ? 0.65 : 0.48,
          ease: "power2.out",
        },
        idx === 0 ? 0 : "-=0.05"
      );
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateQrTicketPass(ticketEl, ctx) {
  if (!ticketEl) return () => {};
  const laserEl = ticketEl.querySelector("[data-ticket-laser]");
  const reduced = isReducedMotion();

  if (reduced) {
    gsap.set(ticketEl, { opacity: 1, scale: 1, clipPath: "none" });
    if (laserEl) {
      gsap.set(laserEl, { opacity: 0.35, y: 120 });
    }
    return () => {};
  }

  let holoCleanup = () => {};
  const run = () => {
    gsap.fromTo(
      ticketEl,
      { opacity: 0, scale: 0.96, clipPath: "inset(0 0 100% 0)" },
      {
        opacity: 1,
        scale: 1,
        clipPath: "inset(0 0 0% 0)",
        duration: 0.48,
        ease: "power3.out",
        clearProps: "clipPath,transform,opacity",
      }
    );
    if (laserEl) {
      const stage = laserEl.closest("[data-qr-stage]");
      const travel = Math.max(160, (stage?.clientHeight || 272) - 20);
      gsap.fromTo(
        laserEl,
        { y: 0, opacity: 0.9 },
        {
          y: travel,
          duration: 1.7,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        }
      );
    }
  };
  if (ctx) ctx.add(run);
  else run();

  if (typeof window !== "undefined" && window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) {
    const onMove = (e) => {
      const rect = ticketEl.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const rx = (e.clientX - rect.left) / rect.width;
      const ry = (e.clientY - rect.top) / rect.height;
      ticketEl.style.setProperty("--holo-x", `${Math.round(rx * 100)}%`);
      ticketEl.style.setProperty("--holo-y", `${Math.round(ry * 100)}%`);
      const rotY = (rx - 0.5) * 4;
      const rotX = (0.5 - ry) * 3;
      gsap.to(ticketEl, {
        rotateX: rotX,
        rotateY: rotY,
        transformPerspective: 900,
        duration: 0.24,
        ease: "power2.out",
      });
    };
    const onLeave = () => {
      gsap.to(ticketEl, {
        rotateX: 0,
        rotateY: 0,
        duration: 0.35,
        ease: "power3.out",
        clearProps: "transform",
      });
    };
    ticketEl.addEventListener("pointermove", onMove);
    ticketEl.addEventListener("pointerleave", onLeave);
    holoCleanup = () => {
      ticketEl.removeEventListener("pointermove", onMove);
      ticketEl.removeEventListener("pointerleave", onLeave);
    };
  }

  return () => {
    holoCleanup();
    gsap.killTweensOf(ticketEl);
    if (laserEl) gsap.killTweensOf(laserEl);
  };
}
