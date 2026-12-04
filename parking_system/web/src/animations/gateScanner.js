import { gsap, isReducedMotion, withMotion } from "./setup.js";

export function initScannerViewportMotion(viewportEl) {
  if (!viewportEl) return () => {};
  const scanline = viewportEl.querySelector("[data-scanner-scanline]");
  const brackets = Array.from(viewportEl.querySelectorAll(".sp-scanner__bracket"));
  let paused = false;
  let normalTl = null;

  const mm = withMotion(({ reduce }) => {
    normalTl = null;
    if (reduce) {
      if (scanline) gsap.set(scanline, { opacity: 0, yPercent: 0 });
      if (brackets.length) gsap.set(brackets, { opacity: 0.9, scale: 1 });
      return;
    }

    const tl = gsap.timeline({ paused });
    if (brackets.length) {
      tl.fromTo(
        brackets,
        { opacity: 0.65, scale: 0.96 },
        {
          opacity: 1,
          scale: 1.04,
          duration: 1.4,
          stagger: 0.08,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        },
        0
      );
    }
    if (scanline) {
      tl.fromTo(
        scanline,
        { yPercent: 0, opacity: 0.85 },
        {
          yPercent: 780,
          opacity: 0.45,
          duration: 2.2,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        },
        0
      );
    }
    normalTl = tl;
  }, viewportEl);

  return {
    setActive(active) {
      paused = !active;
      if (normalTl) {
        if (active) normalTl.play();
        else normalTl.pause();
      }
      if (scanline && isReducedMotion()) {
        gsap.set(scanline, { opacity: 0 });
      }
    },
    destroy() {
      mm?.revert();
      normalTl = null;
    },
  };
}

export function animateBarrierOutcome(barrierEl, resultState, ctx) {
  if (!barrierEl) return Promise.resolve();

  const arm = barrierEl.querySelector(".sp-barrier__arm");
  const ring = barrierEl.querySelector(".sp-barrier__ring");
  const detail = barrierEl.querySelector("[data-barrier-details]");
  const st = String(resultState || "IDLE").toUpperCase();
  const reduced = isReducedMotion();

  return new Promise((resolve) => {
    if (reduced) {
      if (arm) {
        gsap.set(arm, { rotation: st === "GRANTED" ? -72 : 0, svgOrigin: "26 52" });
      }
      if (ring) {
        gsap.set(ring, {
          opacity: st === "IDLE" || st === "VERIFYING" ? 0 : 0.45,
          scale: st === "IDLE" || st === "VERIFYING" ? 0.8 : 1.35,
          svgOrigin: "95 46",
        });
      }
      if (detail) {
        gsap.set(detail, { opacity: 1, y: 0 });
      }
      gsap.set(barrierEl, { x: 0 });
      resolve();
      return;
    }

    const run = () => {
      if (st === "GRANTED") {
        const tl = gsap.timeline({ onComplete: resolve });
        if (arm) {
          tl.fromTo(
            arm,
            { rotation: 0, svgOrigin: "26 52" },
            { rotation: -72, duration: 0.72, ease: "elastic.out(1, 0.55)" },
            0
          );
        }
        if (ring) {
          tl.fromTo(
            ring,
            { opacity: 0.92, scale: 0.55, svgOrigin: "95 46" },
            { opacity: 0, scale: 2.25, duration: 0.72, ease: "power2.out" },
            0.04
          );
        }
        if (detail) {
          tl.fromTo(
            detail,
            { opacity: 0, y: 10 },
            { opacity: 1, y: 0, duration: 0.34, ease: "power2.out", clearProps: "transform,opacity" },
            0.12
          );
        }
        if (!arm && !ring && !detail) {
          resolve();
        }
        return;
      }

      if (st === "DENIED") {
        const tl = gsap.timeline({ onComplete: resolve });
        if (arm) {
          tl.set(arm, { rotation: 0, svgOrigin: "26 52" }, 0);
        }
        tl.to(
          barrierEl,
          {
            keyframes: [
              { x: -10, duration: 0.06 },
              { x: 10, duration: 0.06 },
              { x: -7, duration: 0.06 },
              { x: 7, duration: 0.06 },
              { x: -3, duration: 0.05 },
              { x: 0, duration: 0.06 },
            ],
            ease: "power2.inOut",
            clearProps: "x",
          },
          0
        );
        if (ring) {
          tl.fromTo(
            ring,
            { opacity: 0.95, scale: 0.65, svgOrigin: "95 46" },
            { opacity: 0, scale: 1.9, duration: 0.52, ease: "power2.out" },
            0
          );
        }
        if (detail) {
          tl.fromTo(
            detail,
            { opacity: 0, y: 6 },
            { opacity: 1, y: 0, duration: 0.28, ease: "power2.out", clearProps: "transform,opacity" },
            0.06
          );
        }
        return;
      }

      // Reset to IDLE / VERIFYING
      if (arm) {
        gsap.to(arm, {
          rotation: 0,
          duration: 0.25,
          ease: "power2.out",
          svgOrigin: "26 52",
          onComplete: resolve,
        });
      } else {
        resolve();
      }
    };

    if (ctx) ctx.add(run);
    else run();
  });
}

export function animateTimelineNewItems(itemEls, ctx) {
  if (!itemEls || itemEls.length === 0) return;
  if (isReducedMotion()) {
    gsap.set(itemEls, { opacity: 1, x: 0 });
    return;
  }
  const run = () => {
    gsap.fromTo(
      itemEls,
      { opacity: 0, x: -14 },
      {
        opacity: 1,
        x: 0,
        duration: 0.3,
        stagger: 0.04,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
