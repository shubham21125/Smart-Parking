import { gsap, Flip, isReducedMotion, withMotion } from "./setup.js";

export function tweenKpiValue(el, nextValue, { suffix = "", ctx = null } = {}) {
  if (!el) return;
  const target = Number(nextValue);
  if (!Number.isFinite(target)) {
    el.textContent = "—";
    return;
  }

  const hasPrev = el.dataset.kpiNum !== undefined;
  const prev = hasPrev ? Number(el.dataset.kpiNum) : 0;
  el.dataset.kpiNum = String(target);

  if (prev === target && hasPrev) {
    el.textContent = `${Math.round(target)}${suffix}`;
    return;
  }

  if (isReducedMotion()) {
    el.textContent = `${Math.round(target)}${suffix}`;
    return;
  }

  const run = () => {
    const state = { val: Number.isFinite(prev) ? prev : 0 };
    gsap.to(state, {
      val: target,
      duration: 0.45,
      ease: "power2.out",
      onUpdate: () => {
        el.textContent = `${Math.round(state.val)}${suffix}`;
      },
      onComplete: () => {
        el.textContent = `${Math.round(target)}${suffix}`;
      },
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateSlotStatusChange(cardEl, ctx) {
  if (!cardEl) return;
  const count = Number(cardEl.dataset.transitionCount || "0") + 1;
  cardEl.dataset.transitionCount = String(count);

  if (isReducedMotion()) {
    return;
  }

  const ring = cardEl.querySelector("[data-slot-ring]");
  const run = () => {
    gsap.fromTo(
      cardEl,
      { scale: 0.92 },
      { scale: 1, duration: 0.42, ease: "back.out(2.2)", clearProps: "transform" }
    );
    if (ring) {
      gsap.fromTo(
        ring,
        { opacity: 0.85, scale: 0.88 },
        { opacity: 0, scale: 1.25, duration: 0.55, ease: "power2.out", clearProps: "transform,opacity" }
      );
    }
  };

  if (ctx) {
    ctx.add(run);
  } else {
    run();
  }
}

export function createSlotIdleController(root) {
  const idleTweens = new Map();
  let reduced = isReducedMotion();
  let observer = null;

  const stopCardIdle = (cardEl) => {
    const t = idleTweens.get(cardEl);
    if (t) {
      t.kill();
      idleTweens.delete(cardEl);
    }
    const glowEl = cardEl.querySelector("[data-slot-glow]");
    if (glowEl) gsap.set(glowEl, { opacity: 0, clearProps: "opacity" });
  };

  const syncCardIdle = (cardEl, status) => {
    stopCardIdle(cardEl);
    if (reduced) return;
    if (status !== "VACANT" && status !== "RESERVED") return;

    const glowEl = cardEl.querySelector("[data-slot-glow]");
    if (!glowEl) return;

    const isVacant = status === "VACANT";
    const tween = gsap.fromTo(
      glowEl,
      { opacity: isVacant ? 0.12 : 0.16 },
      {
        opacity: isVacant ? 0.48 : 0.62,
        duration: isVacant ? 2.2 : 1.7,
        repeat: -1,
        yoyo: true,
        ease: "sine.inOut",
        paused: false,
      }
    );
    idleTweens.set(cardEl, tween);
    observer?.observe(cardEl);
  };

  if (typeof IntersectionObserver !== "undefined") {
    observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          const tween = idleTweens.get(entry.target);
          if (!tween) return;
          if (entry.isIntersecting) {
            if (!reduced) tween.play();
          } else {
            tween.pause();
          }
        });
      },
      { threshold: 0.05 }
    );
  }

  const mm = withMotion(({ reduce }) => {
    reduced = reduce;
    root.querySelectorAll("[data-slot-id]").forEach((cardEl) => {
      syncCardIdle(cardEl, cardEl.dataset.slotStatus);
    });
  }, root);

  return {
    syncCardIdle,
    stopCardIdle,
    destroy() {
      observer?.disconnect();
      observer = null;
      idleTweens.forEach((t) => t.kill());
      idleTweens.clear();
      mm?.revert();
    },
  };
}

export function initCameraOverlayAnimations(camPanelEl) {
  if (!camPanelEl) return () => {};
  const scanline = camPanelEl.querySelector("[data-cam-scanline]");
  const liveDot = document.querySelector("[data-live-dot]");

  const mm = withMotion(({ reduce }) => {
    if (reduce) {
      if (scanline) gsap.set(scanline, { opacity: 0, yPercent: 0 });
      if (liveDot) gsap.set(liveDot, { scale: 1, opacity: 1 });
      return;
    }
    if (scanline) {
      gsap.fromTo(
        scanline,
        { yPercent: -100, opacity: 0 },
        {
          yPercent: 480,
          opacity: 0.85,
          duration: 3.4,
          repeat: -1,
          ease: "none",
        }
      );
    }
    if (liveDot) {
      gsap.fromTo(
        liveDot,
        { scale: 1, opacity: 1 },
        {
          scale: 1.32,
          opacity: 0.45,
          duration: 0.9,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        }
      );
    }
  }, camPanelEl);

  return () => mm?.revert();
}

export function crossfadeCameraLayers(incomingImg, outgoingImg, { isFirst = false } = {}) {
  return new Promise((resolve) => {
    if (!incomingImg) {
      resolve();
      return;
    }

    gsap.killTweensOf(incomingImg);
    if (outgoingImg) gsap.killTweensOf(outgoingImg);

    // Keep outgoing opaque beneath incoming while incoming fades 0 -> 1 so combined opacity >= 1.0 always
    if (outgoingImg && !isFirst) {
      outgoingImg.style.zIndex = "1";
      gsap.set(outgoingImg, { opacity: 1 });
    }
    incomingImg.style.zIndex = "2";

    if (isReducedMotion()) {
      gsap.set(incomingImg, { opacity: 1 });
      if (outgoingImg && outgoingImg !== incomingImg) {
        outgoingImg.style.zIndex = "1";
        gsap.set(outgoingImg, { opacity: 0 });
      }
      resolve();
      return;
    }

    gsap.fromTo(
      incomingImg,
      { opacity: 0 },
      {
        opacity: 1,
        duration: isFirst ? 0.24 : 0.22,
        ease: "power1.out",
        onComplete: () => {
          if (outgoingImg && outgoingImg !== incomingImg) {
            outgoingImg.style.zIndex = "1";
            gsap.set(outgoingImg, { opacity: 0 });
          }
          resolve();
        },
      }
    );
  });
}

export function animateGridFlip(gridContainer, mutateDom) {
  if (!gridContainer || isReducedMotion() || !Flip) {
    mutateDom();
    return;
  }
  const items = gridContainer.querySelectorAll("[data-slot-id]");
  const state = Flip.getState(items);
  mutateDom();
  Flip.from(state, {
    duration: 0.38,
    ease: "power2.out",
    stagger: 0.015,
    absolute: false,
    simple: true,
    prune: true,
  });
}
