import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { Flip } from "gsap/Flip";
import { SplitText } from "gsap/SplitText";

gsap.registerPlugin(ScrollTrigger, Flip, SplitText);

export { gsap, ScrollTrigger, Flip, SplitText };
export const HAS_SPLIT_TEXT = Boolean(SplitText);

if (typeof window !== "undefined") {
  window.__SP_GSAP_METRICS__ = () => {
    const children = gsap.globalTimeline.getChildren(true, true, false);
    const activeList = children.filter((t) => typeof t.isActive === "function" && t.isActive());
    const looping = children.filter((t) => typeof t.repeat === "function" && t.repeat() === -1).length;
    return {
      tweens: children.length,
      activeTweens: activeList.length,
      loopingTweens: looping,
      activeTargets: activeList.flatMap((t) =>
        (t.targets?.() || []).map((el) => el?.className || el?.id || el?.tagName || typeof el)
      ),
      scrollTriggers: ScrollTrigger.getAll().length,
    };
  };
}

export function isReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function withMotion(setupFn, scope) {
  const mm = gsap.matchMedia(scope);
  mm.add(
    {
      reduce: "(prefers-reduced-motion: reduce)",
      normal: "(prefers-reduced-motion: no-preference)",
    },
    (context) => setupFn(context.conditions)
  );
  return mm;
}
