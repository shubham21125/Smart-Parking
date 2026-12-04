import { gsap, ScrollTrigger, SplitText, isReducedMotion, withMotion } from "./setup.js";

export function playHomeHero(container, ctx) {
  const logoEl = container.querySelector("[data-hero-logo]");
  const headlineEl = container.querySelector("[data-hero-headline]");
  const subEl = container.querySelector("[data-hero-sub]");
  const ctaEls = container.querySelectorAll("[data-hero-cta]");
  const statEls = container.querySelectorAll("[data-hero-stat]");

  let split = null;
  let mm = null;

  mm = withMotion(({ reduce }) => {
    if (headlineEl && SplitText) {
      split = new SplitText(headlineEl, {
        type: "words,chars",
        wordsClass: "sp-hero__word",
        charsClass: "sp-hero__char",
      });
    }

    if (reduce) {
      gsap.set([logoEl, headlineEl, subEl, ctaEls, statEls], { clearProps: "all", opacity: 1 });
      return () => split?.revert();
    }

    ctx.add(() => {
      const tl = gsap.timeline({ defaults: { ease: "power3.out" } });

      if (logoEl) {
        tl.from(logoEl, { opacity: 0, scale: 0.85, y: 10, duration: 0.36, clearProps: "transform,opacity" });
      }

      const targets = split?.chars?.length ? split.chars : headlineEl;
      if (targets) {
        tl.from(
          targets,
          {
            opacity: 0,
            y: 16,
            duration: 0.42,
            stagger: split?.chars?.length ? 0.015 : 0,
            clearProps: "transform,opacity",
          },
          "-=0.2"
        );
      }

      if (headlineEl) {
        gsap.to(headlineEl.querySelectorAll(".sp-hero__char"), {
          backgroundPosition: "120% 50%",
          duration: 6,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        });
        gsap.to(headlineEl, {
          backgroundPosition: "120% 50%",
          duration: 6,
          repeat: -1,
          yoyo: true,
          ease: "sine.inOut",
        });
      }

      if (subEl) {
        tl.from(subEl, { opacity: 0, y: 12, duration: 0.34, clearProps: "transform,opacity" }, "-=0.25");
      }

      if (ctaEls.length) {
        tl.from(
          ctaEls,
          { opacity: 0, y: 10, duration: 0.3, stagger: 0.08, clearProps: "transform,opacity" },
          "-=0.2"
        );
      }

      if (statEls.length) {
        tl.from(
          statEls,
          { opacity: 0, y: 14, duration: 0.36, stagger: 0.07, clearProps: "transform,opacity" },
          "-=0.18"
        );
      }
    });

    return () => {
      split?.revert();
      split = null;
    };
  }, container);

  return () => {
    split?.revert();
    mm?.revert();
  };
}

export function tweenStatNumbers(el, targetVal, { suffix = "", fromZero = true, ctx = null } = {}) {
  if (!el) return;
  const end = Number(targetVal);
  if (!Number.isFinite(end)) {
    el.textContent = "—";
    return;
  }

  const prev = Number(el.dataset.numVal);
  const start = fromZero && Number.isNaN(prev) ? 0 : Number.isFinite(prev) ? prev : 0;
  el.dataset.numVal = String(end);

  if (isReducedMotion() || start === end) {
    el.textContent = `${Math.round(end)}${suffix}`;
    return;
  }

  const run = () => {
    const counter = { val: start };
    gsap.to(counter, {
      val: end,
      duration: 0.55,
      ease: "power2.out",
      onUpdate: () => {
        el.textContent = `${Math.round(counter.val)}${suffix}`;
      },
      onComplete: () => {
        el.textContent = `${Math.round(end)}${suffix}`;
      },
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateFeatureCards(container, ctx) {
  const cards = Array.from(container.querySelectorAll("[data-feature-card]"));
  if (!cards.length) return () => {};

  const cleanups = [];
  const mm = withMotion(({ reduce }) => {
    if (reduce) {
      gsap.set(cards, { opacity: 1, y: 0, clearProps: "transform" });
      return;
    }

    ctx.add(() => {
      gsap.from(cards, {
        opacity: 0,
        y: 18,
        duration: 0.42,
        stagger: 0.07,
        ease: "power2.out",
        clearProps: "transform,opacity",
        scrollTrigger: {
          trigger: container.querySelector("[data-feature-grid]") || cards[0],
          start: "top 88%",
          once: true,
        },
      });
      ScrollTrigger.refresh();
    });

    const canHover = typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    if (canHover) {
      cards.forEach((card) => {
        const onMove = (e) => {
          const rect = card.getBoundingClientRect();
          const rx = ((e.clientY - rect.top) / rect.height - 0.5) * -6;
          const ry = ((e.clientX - rect.left) / rect.width - 0.5) * 6;
          gsap.to(card, {
            rotateX: rx,
            rotateY: ry,
            transformPerspective: 700,
            duration: 0.2,
            ease: "power2.out",
          });
        };
        const onLeave = () => {
          gsap.to(card, {
            rotateX: 0,
            rotateY: 0,
            duration: 0.32,
            ease: "power3.out",
            clearProps: "transform",
          });
        };
        card.addEventListener("pointermove", onMove);
        card.addEventListener("pointerleave", onLeave);
        cleanups.push(() => {
          card.removeEventListener("pointermove", onMove);
          card.removeEventListener("pointerleave", onLeave);
        });
      });
    }
  }, container);

  return () => {
    cleanups.forEach((fn) => fn());
    mm?.revert();
  };
}

export function animateHowItWorks(container, ctx) {
  const strip = container.querySelector("[data-how-strip]");
  const line = container.querySelector("[data-how-line]");
  const steps = container.querySelectorAll("[data-how-step]");
  if (!strip) return () => {};

  const mm = withMotion(({ reduce }) => {
    if (line) {
      const length = typeof line.getTotalLength === "function" ? line.getTotalLength() : 1000;
      line.style.strokeDasharray = String(length);
      line.style.strokeDashoffset = reduce ? "0" : String(length);

      if (!reduce) {
        ctx.add(() => {
          gsap.to(line, {
            strokeDashoffset: 0,
            duration: 0.85,
            ease: "power2.out",
            scrollTrigger: {
              trigger: strip,
              start: "top 88%",
              once: true,
            },
          });
        });
      }
    }

    if (!reduce && steps.length) {
      ctx.add(() => {
        gsap.from(steps, {
          opacity: 0,
          y: 16,
          duration: 0.4,
          stagger: 0.09,
          ease: "power2.out",
          clearProps: "transform,opacity",
          scrollTrigger: {
            trigger: strip,
            start: "top 88%",
            once: true,
          },
        });
      });
    } else {
      gsap.set(steps, { opacity: 1, y: 0 });
    }
  }, container);

  return () => mm?.revert();
}
